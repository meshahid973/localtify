import { hasUnownedRendererJournal } from "../../shared/storage/recoveryJournal";
import type { Settings } from "../../features/settings/settings.types";
import { computerName, setPairedComputerPlatform } from "../../app/platform";
import { cleanSmartRules } from "../../features/playlists/smartPlaylist";
import { LocaltifyNative } from "./native";
import { fileKey, phoneLibrary, type RemoteSong } from "./library";
import { fromMacOrKept, markMacReachable } from "./macFeatures";
import { EDITABLE_SONG_FIELDS, phonePlaylistChanges, phoneSongChanges, type SyncPlaylist, type SyncSongFields } from "./syncMerge";
import { boundedBatch, changesBody, fitsWireLimit, eventVersion, rebasePlaylists, rebaseSongEdits, remapPlaylists, type SyncBatch } from "./syncExchange";

export const SYNC_PORT = 47836;
const STALE_PLAY_MS = 6 * 60 * 60 * 1000;

export type SyncProgress = {
  phase: "idle" | "connecting" | "merging" | "downloading" | "cleaning" | "done" | "error";
  message: string;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
};

type Snapshot = { protocol: number; libraryId?: string; songRedirects?: Array<[string,string]>; platform?: string; serverTime: number; features?: Partial<Settings>; songs: RemoteSong[]; playlists: SyncPlaylist[]; smartPlaylists?: number; listeningCounts?: Array<[string, number, number]> | null };

const listeners = new Set<(progress: SyncProgress) => void>();
let progress: SyncProgress = { phase: "idle", message: "", done: 0, total: 0, bytesDone: 0, bytesTotal: 0 };
let running: Promise<void> | null = null;
let changingPairing = false;
let onLibraryChanged: () => void = () => {};
let onFeaturesChanged: () => void = () => {};

function report(next: Partial<SyncProgress>) {
  if ((Object.keys(next) as Array<keyof SyncProgress>).every(key => Object.is(progress[key], next[key]))) return;
  progress = { ...progress, ...next };
  for (const listener of listeners) listener(progress);
}

export const getSyncProgress = () => progress;
export function onSyncProgress(listener: (next: SyncProgress) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function setLibraryChangedHandler(handler: () => void) {
  onLibraryChanged = handler;
}
export function setFeaturesChangedHandler(handler: () => void) {
  onFeaturesChanged = handler;
}

/** The Mac decides which of its features (lyrics, analysis, discover) are on; the phone offers the same. */
function adoptMacFeatures(features: Partial<Settings> = {}) {
  const changed = JSON.stringify(phoneLibrary.macFeatures) !== JSON.stringify(features);
  phoneLibrary.macFeatures = features;
  return changed;
}

/** "192.168.1.20" or "192.168.1.20:47836" or a full URL → base URL of the Mac's sync server. */
export function normalizeMacAddress(input: string) {
  const text = input.trim().replace(/\/+$/, "");
  if (!text) return "";
  const withScheme = /^https?:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const url = new URL(withScheme);
    if (!url.port) url.port = String(SYNC_PORT);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "";
  }
}

class PlaylistSyncConflict extends Error {}
class DifferentLibrary extends Error {}

async function call<T>(path: string, options: { method?: string; body?: unknown; token?: string; base?: string } = {}): Promise<T> {
  const base = options.base || phoneLibrary.pairing?.url;
  if (!base) throw new Error(`This phone is not paired with a ${computerName()} yet`);
  const token = options.token ?? phoneLibrary.pairing?.token;
  let response: { status: number; body: string };
  try {
    response = await LocaltifyNative.request({
      url: `${base}${path}`,
      method: options.method || "GET",
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(path === "/v1/snapshot" ? {"X-Localtify-Smart-Playlists":"1"} : {}), ...(path === "/v1/snapshot" || path === "/v1/changes" ? {"X-Localtify-Song-Redirects":"1"} : {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      timeoutMs: 60000
    });
  } catch (error) {
    if ((error as {code?: string})?.code === "RESPONSE_TOO_LARGE") throw new Error("Desktop response is too large to sync safely. Your cached library and edits are unchanged.");
    throw new Error(`Could not reach your ${computerName()}. Check that both are on the same Wi-Fi and Phone sync is on in localtify there`);
  }
  let parsed: unknown = {};
  try { parsed = response.body ? JSON.parse(response.body) : {}; } catch { /* non-JSON error page */ }
  const code = (parsed as {code?: string})?.code;
  if (response.status === 409 && code === "DIFFERENT_LIBRARY") throw new DifferentLibrary("This is a different desktop library.");
  if ((response.status === 409 && code === "PLAYLIST_CONFLICT") || (response.status === 426 && code === "SMART_PLAYLIST_UPGRADE")) throw new PlaylistSyncConflict();
  if (response.status < 200 || response.status >= 300) throw new Error((parsed as { error?: string })?.error || `Your ${computerName()} answered with error ${response.status}`);
  return parsed as T;
}

export async function pairWithMac(address: string, code: string, confirmSwitch?: () => boolean) {
  if (running || changingPairing) throw new Error("Wait for the current sync or pairing before changing pairing");
  if (phoneLibrary.detachedPairing) throw new Error("Restore the saved pairing before pairing another computer; an unacknowledged batch is retained.");
  if (phoneLibrary.pendingSync) throw new Error(`Finish the pending sync with your paired ${computerName()} before changing pairing`);
  const base = normalizeMacAddress(address);
  if (!base) throw new Error(`Enter the ${computerName()}'s address, for example 192.168.1.20`);
  changingPairing = true;
  try {
    const hello = await call<{ app?: string; name?: string; platform?: string; supportsIdentityPairing?: boolean }>("/v1/hello", { base, token: "" });
    if (hello.app !== "localtify") throw new Error("That address is not running localtify");
    const needsUpdate = "Update the desktop app before pairing. Your phone library has been kept.";
    if (hello.supportsIdentityPairing !== true) throw new Error(needsUpdate);
    const owner = phoneLibrary.owner ?? phoneLibrary.pairing;
    const existing = owner || phoneLibrary.remoteSongs.length || phoneLibrary.pendingEvents.length || phoneLibrary.playlists.length || Object.keys(phoneLibrary.base.songs).length || phoneLibrary.base.playlists.length || hasUnownedRendererJournal();
    let destinationId: string | undefined, confirmedSwitch = false;
    if (existing) {
      // Prove the destination with its pairing code without revealing the previous library ID.
      const info = await call<{libraryId?: string}>("/v1/pair", {base, token: "", method: "POST", body: {code: code.trim(), inspectLibrary: true}});
      if (!info.libraryId) throw new Error(needsUpdate);
      destinationId = info.libraryId;
      if (destinationId !== owner?.libraryId) {
        if (!confirmSwitch?.()) throw new DifferentLibrary("This is a different desktop library.");
        confirmedSwitch = true;
      }
    }
    const result = await call<{token: string; name: string; libraryId?: string}>("/v1/pair", {base, token: "", method: "POST",
      body: {code: code.trim(), deviceName: phoneLibrary.paths.deviceName, expectedLibraryId: destinationId}});
    if (!result.libraryId) throw new Error(needsUpdate);
    if (destinationId && result.libraryId !== destinationId) throw new Error("The desktop library changed during pairing. Try again.");
    if (typeof result.token !== "string" || !result.token) throw new Error("The computer returned an invalid pairing token");
    const pairing = { url: base, token: result.token, name: result.name || hello.name || "computer", platform: hello.platform, libraryId: result.libraryId };
    const nextOwner = {name: pairing.name, libraryId: result.libraryId, rendererScope: confirmedSwitch ? `${result.libraryId}.${Date.now()}.${Math.random().toString(36).slice(2)}` : phoneLibrary.owner?.rendererScope};
    if (confirmedSwitch) {
      phoneLibrary.switchingLibrary = true;
      try {
        await phoneLibrary.flushWrites(true);
        await phoneLibrary.replaceLibrary(pairing, nextOwner);
      } catch (error) { phoneLibrary.switchingLibrary = false; throw error; }
      // The current renderer and player still belong to the old library. Reload before starting live or batch sync.
      return true;
    }
    const previous = phoneLibrary.pairing, previousOwner = phoneLibrary.owner;
    phoneLibrary.pairing = pairing;
    phoneLibrary.owner = nextOwner;
    try { await phoneLibrary.save(["pairing", "owner"]); }
    catch (error) { phoneLibrary.pairing = previous; phoneLibrary.owner = previousOwner; throw error; }
    setPairedComputerPlatform(hello.platform);
  } finally { changingPairing = false; }
}

export async function forgetMac(pausePending = false) {
  if (running || changingPairing) throw new Error("Wait for the current sync or pairing before unpairing");
  if (phoneLibrary.pendingSync && !pausePending) throw new Error("Finish the pending sync before unpairing so acknowledged edits are not sent twice");
  changingPairing = true;
  try {
    await phoneLibrary.flushWrites(true);
    const previous = phoneLibrary.pairing;
    const batch = phoneLibrary.pendingSync;
    const detached = phoneLibrary.detachedPairing;
    if (batch && !previous) throw new Error("Pending sync has no pairing");
    if (batch && previous) phoneLibrary.detachedPairing = {pairing: previous, batch};
    phoneLibrary.pairing = null;
    phoneLibrary.pendingSync = null;
    try { await phoneLibrary.save(["pairing", "pendingSync", "detachedPairing"]); }
    catch (error) {
      phoneLibrary.pairing = previous;
      phoneLibrary.pendingSync = batch;
      phoneLibrary.detachedPairing = detached;
      throw error;
    }
  } finally { changingPairing = false; }
}

export async function restorePausedPairing(address?: string) {
  if (running || changingPairing || phoneLibrary.pairing) throw new Error("Wait for the current pairing or sync");
  const saved = phoneLibrary.detachedPairing;
  if (!saved) throw new Error("No saved pairing");
  const url = address?.trim() ? normalizeMacAddress(address) : saved.pairing.url;
  if (!url) throw new Error("Enter a valid computer address");
  changingPairing = true;
  try {
    await phoneLibrary.flushWrites(true);
    // Verify the original credential before restoring its exact receipt sequence.
    const snapshot = await call<Snapshot>("/v1/snapshot", {base: url, token: saved.pairing.token});
    if (saved.pairing.libraryId && snapshot.libraryId !== saved.pairing.libraryId) throw new Error("Not the saved desktop library. Pending changes were kept.");
    phoneLibrary.pairing = {...saved.pairing, url};
    phoneLibrary.pendingSync = saved.batch;
    phoneLibrary.detachedPairing = null;
    try { await phoneLibrary.save(["pairing", "pendingSync", "detachedPairing"]); }
    catch (error) { phoneLibrary.pairing = null; phoneLibrary.pendingSync = null; phoneLibrary.detachedPairing = saved; throw error; }
    setPairedComputerPlatform(saved.pairing.platform);
  } finally { changingPairing = false; }
}

export async function archivePausedPairing() {
  if (running || changingPairing || phoneLibrary.pairing) throw new Error("Wait for the current pairing or sync");
  const saved = phoneLibrary.detachedPairing;
  if (!saved) throw new Error("No saved pairing");
  changingPairing = true;
  try {
    await phoneLibrary.flushWrites(true);
    const { token: _token, ...computer } = saved.pairing;
    const { pairingToken: _pairingToken, ...batch } = saved.batch;
    const previous = {
      recoveryArchives: phoneLibrary.recoveryArchives, detachedPairing: saved,
      base: phoneLibrary.base, pendingEvents: phoneLibrary.pendingEvents,
      likeClock: phoneLibrary.likeClock, clockOffset: phoneLibrary.clockOffset
    };
    // Keep the visible library intact, but do not replay uncertain old deltas under a new credential.
    phoneLibrary.recoveryArchives = [...previous.recoveryArchives, structuredClone({
      at: Date.now(), computer, batch, remoteSongs: phoneLibrary.remoteSongs,
      edits: phoneLibrary.edits, base: phoneLibrary.base,
      playlists: phoneLibrary.playlists, pendingEvents: phoneLibrary.pendingEvents
    })];
    phoneLibrary.base = {
      songs: Object.fromEntries(phoneLibrary.phoneSongFields().map(song => [song.id, baseFields(song)])),
      playlists: structuredClone(phoneLibrary.playlists)
    };
    phoneLibrary.pendingEvents = [];
    phoneLibrary.likeClock = {};
    phoneLibrary.clockOffset = 0;
    phoneLibrary.detachedPairing = null;
    try { await phoneLibrary.save(["recoveryArchives", "detachedPairing", "base", "pendingEvents", "likeClock", "clockOffset"]); }
    catch (error) {
      const laterEvents = phoneLibrary.pendingEvents;
      Object.assign(phoneLibrary, previous);
      for (const event of laterEvents) phoneLibrary.recordPlayEvent(event);
      throw error;
    }
  } finally { changingPairing = false; }
}

const baseFields = (song: SyncSongFields): SyncSongFields => {
  const fields: SyncSongFields = { id: song.id, playCount: song.playCount, lastPlayed: song.lastPlayed ?? null };
  for (const field of EDITABLE_SONG_FIELDS) if (song[field] !== undefined) (fields as Record<string, unknown>)[field] = song[field];
  return fields;
};

let featuresChanged = false;

/** Pairings made before the computer reported its platform pick it up here. */
function adoptComputerPlatform(platform: string | undefined) {
  if (!platform || !phoneLibrary.pairing || phoneLibrary.pairing.platform === platform) return;
  phoneLibrary.pairing = { ...phoneLibrary.pairing, platform };
  setPairedComputerPlatform(platform);
}

function requireCurrentProtocol(snapshot: Snapshot) {
  if (phoneLibrary.owner?.libraryId && snapshot.libraryId !== phoneLibrary.owner.libraryId) throw new Error("Desktop library identity changed. Unpair and choose the library again. Phone changes were kept.");
  if (snapshot.libraryId && !phoneLibrary.owner?.libraryId && phoneLibrary.pairing) {
    phoneLibrary.owner = {libraryId: snapshot.libraryId, name: phoneLibrary.pairing.name};
    phoneLibrary.pairing = {...phoneLibrary.pairing, libraryId: snapshot.libraryId};
  }
  if (snapshot.protocol !== 2) throw new Error(`Update and restart localtify on your ${computerName()} before syncing with this Android version`);
  if (!Array.isArray(snapshot.playlists) || snapshot.playlists.some(item => item.rules != null && !cleanSmartRules(item.rules))) throw new Error("Invalid playlist snapshot; local data kept");
  const pending = phoneLibrary.pendingSync;
  const hasSmart = [...phoneLibrary.playlists, ...phoneLibrary.base.playlists, ...(pending?.sentPlaylists ?? []), ...(pending?.playlists.put ?? [])].some(item => item.rules != null);
  if (snapshot.smartPlaylists !== 1 && hasSmart) throw new Error("Update the computer before syncing smart playlists. Local changes were kept.");
}

function snapshotRedirects(snapshot: Snapshot) {
  const ids = new Set(snapshot.songs.map(song => song.id));
  const redirects = new Map<string,string>();
  for (const row of snapshot.songRedirects ?? []) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || typeof row[1] !== "string" ||
      ids.has(row[0]) || !ids.has(row[1]) || redirects.has(row[0])) throw new Error("Invalid desktop song redirect; local edits were kept.");
    redirects.set(row[0], row[1]);
  }
  return redirects;
}

async function adoptSnapshot(after: Snapshot, sent: Pick<SyncBatch, "sentSongs" | "sentPlaylists" | "playEvents">, sequence?: number, activeVersions?: Set<string>) {
  const redirects = snapshotRedirects(after);
  const songs = rebaseSongEdits(sent.sentSongs, phoneLibrary.phoneSongFields(), after.songs, phoneLibrary.edits, redirects, phoneLibrary.likeClock);
  const playlists = rebasePlaylists(remapPlaylists(sent.sentPlaylists, redirects), remapPlaylists(phoneLibrary.playlists, redirects), after.playlists);
  for (const [from, to] of redirects) if (phoneLibrary.likeClock[from]) {
    phoneLibrary.likeClock[to] = Math.max(phoneLibrary.likeClock[from], phoneLibrary.likeClock[to] || 0);
    delete phoneLibrary.likeClock[from];
  }
  const versions = new Set(sent.playEvents.map(eventVersion));
  const laterEvents = phoneLibrary.pendingEvents.some((event) => !versions.has(eventVersion(event)) && !activeVersions?.has(eventVersion(event)));
  const removable = new Set(sent.playEvents.filter((event) => event.outcome !== "active" || event.updatedAt < Date.now() - STALE_PLAY_MS).map(eventVersion));
  phoneLibrary.pendingEvents = phoneLibrary.pendingEvents.filter((event) => !removable.has(eventVersion(event)));
  phoneLibrary.edits = songs.edits;
  phoneLibrary.remoteSongs = after.songs;
  phoneLibrary.playlists = playlists.playlists;
  phoneLibrary.listeningCounts = Array.isArray(after.listeningCounts) && after.listeningCounts.every(row => Array.isArray(row) && typeof row[0] === "string" && Number.isSafeInteger(row[1]) && row[1] >= 0 && Number.isSafeInteger(row[2]) && row[2] >= 0) ? after.listeningCounts : null;
  featuresChanged = adoptMacFeatures(after.features) || featuresChanged;
  phoneLibrary.base = { songs: Object.fromEntries(after.songs.map((song) => [song.id, baseFields(song)])), playlists: after.playlists };
  if (sequence !== undefined && phoneLibrary.pairing) phoneLibrary.pairing = { ...phoneLibrary.pairing, sequence };
  phoneLibrary.pendingSync = null;
  const revision = phoneLibrary.revision;
  // Baseline, acknowledgement, and remaining local edits commit together. A restart sees either the old outbox or all of this.
  await phoneLibrary.saveSyncCheckpoint();
  onLibraryChanged();
  return songs.changed || playlists.changed || laterEvents || revision !== phoneLibrary.revision;
}

async function exchangeEdits() {
  const acknowledgedActive = new Set<string>();
  for (let retry = 0, round = 0; retry < 3 && round < 128; round += 1) {
    report({ phase: "connecting", message: `Connecting to ${phoneLibrary.pairing?.name || `your ${computerName()}`}…` });
    const before = await call<Snapshot>("/v1/snapshot");
    requireCurrentProtocol(before);
    adoptComputerPlatform(before.platform);
    let batch = phoneLibrary.pendingSync;
    if (!batch) {
      const sentSongs = phoneLibrary.phoneSongFields().map(baseFields);
      const redirects = snapshotRedirects(before);
      const basePlaylists = remapPlaylists(phoneLibrary.base.playlists, redirects);
      const sentPlaylists = structuredClone(remapPlaylists(phoneLibrary.playlists, redirects));
      const songs = phoneSongChanges(new Map(Object.entries(phoneLibrary.base.songs)), sentSongs);
      // When each like was tapped, so a newer change on the Mac isn't undone by an older one from here.
      for (const [id, change] of Object.entries(songs)) if (change.liked !== undefined && phoneLibrary.likeClock[id]) change.likedAt = phoneLibrary.likeClock[id];
      const playlists = phonePlaylistChanges(basePlaylists, before.playlists, sentPlaylists);
      const byId = new Map(before.playlists.map(item => [item.id, item]));
      const playlistExpected: [string, SyncPlaylist | null][] = [...new Set([...playlists.put.map(item => item.id), ...playlists.delete])].map(id => [id, byId.get(id) ?? null]);
      // Copy exact event versions, including active plays. Never acknowledge a later version that was not sent.
      const playEvents = structuredClone(phoneLibrary.pendingEvents.filter(event => !acknowledgedActive.has(eventVersion(event))).slice(0, 20001));
      if (!Object.keys(songs).length && !playlists.put.length && !playlists.delete.length && !playEvents.length) {
        if (await adoptSnapshot(before, { sentSongs, sentPlaylists, playEvents }, undefined, acknowledgedActive)) { retry++; continue; }
        return;
      }
      batch = boundedBatch({ sequence: (phoneLibrary.pairing?.sequence || 0) + 1, pairingToken: phoneLibrary.pairing?.token || "", songs, playlists, playEvents, sentSongs, sentPlaylists, playlistExpected, ...(before.smartPlaylists === 1 ? {smartPlaylists: 1 as const} : {}) }, {...phoneLibrary.base, playlists: basePlaylists});
      phoneLibrary.pendingSync = batch;
    }
    if (batch.pairingToken !== phoneLibrary.pairing?.token) throw new Error("This pending sync belongs to another pairing");
    // Also persist on retry, in case the previous attempt failed before its outbox reached disk.
    await phoneLibrary.save(["pendingSync", "edits", "playlists", "pendingEvents", "remoteSongs", "base"]);
    report({ phase: "merging", message: "Merging changes…" });
    const {sequence} = batch;
    const body = changesBody(batch);
    if (!fitsWireLimit(body)) throw new Error("This pending sync was saved by an older app and exceeds the desktop request limit. Pause the pairing and archive its pending changes for recovery.");
    let receipt: {sequence: number};
    try {
      receipt = await call<{ sequence: number }>("/v1/changes", { method: "POST", body });
    } catch (error) {
      // Only this explicit rejection proves that the receipt and all edits were rolled back.
      // A network failure must replay the original immutable batch.
      if (!(error instanceof PlaylistSyncConflict)) throw error;
      phoneLibrary.pendingSync = null;
      try { await phoneLibrary.save(["pendingSync"]); }
      catch (failure) { phoneLibrary.pendingSync = batch; throw failure; }
      retry++; continue;
    }
    if (receipt.sequence !== sequence) throw new Error(`Your ${computerName()} did not acknowledge this sync batch. Update and restart localtify there`);
    const after = await call<Snapshot>("/v1/snapshot");
    requireCurrentProtocol(after);
    for (const event of batch.playEvents) if (event.outcome === "active") acknowledgedActive.add(eventVersion(event));
    if (!await adoptSnapshot(after, batch, sequence, acknowledgedActive)) return;
    if (!batch.continuation) retry++;
  }
  throw new Error("More changes are waiting. Sync again to continue");
}

const PARALLEL_DOWNLOADS = 4;

async function syncFiles() {
  const songs = phoneLibrary.remoteSongs;
  // Covers follow the Mac's: a new or changed cover is copied, one the Mac no longer has is removed.
  const wanted = songs.filter((song) => phoneLibrary.files[song.id]?.audio !== fileKey(song.file) ||
    (song.cover ? phoneLibrary.files[song.id]?.cover !== fileKey(song.cover) : Boolean(phoneLibrary.files[song.id]?.coverExt)));
  if (!wanted.length) {
    report({ done: 0, total: 0, bytesDone: 0, bytesTotal: 0 });
    return 0;
  }
  const bytesTotal = wanted.reduce((sum, song) => sum + (phoneLibrary.files[song.id]?.audio === fileKey(song.file) ? 0 : song.file.size) + (song.cover && phoneLibrary.files[song.id]?.cover !== fileKey(song.cover) ? song.cover.size : 0), 0);
  let bytesDone = 0;
  let done = 0;
  const inFlight = new Map<string, number>();
  const expectedBytes = new Map<string, number>();
  const headers = { Authorization: `Bearer ${phoneLibrary.pairing?.token || ""}` };
  const base = phoneLibrary.pairing?.url || "";
  let lastByteReport = -Infinity;
  let lastLibraryNotice = performance.now();
  let lastTrackReport = -Infinity;
  const totalReceived = () => {
    let partial = 0;
    for (const received of inFlight.values()) partial += received;
    return Math.min(bytesTotal, bytesDone + partial);
  };
  const progressListener = await LocaltifyNative.addListener("downloadProgress", ({ id, received }) => {
    if (!inFlight.has(id)) return;
    if (!Number.isFinite(received)) return;
    inFlight.set(id, Math.max(inFlight.get(id) || 0, Math.min(expectedBytes.get(id) ?? 0, received)));
    const now = performance.now();
    if (now - lastByteReport >= 200) {
      lastByteReport = now;
      report({ bytesDone: totalReceived() });
    }
  });

  const copySong = async (song: RemoteSong) => {
    const local = { ...phoneLibrary.files[song.id] };
    if (local.audio !== fileKey(song.file)) {
      expectedBytes.set(song.id, song.file.size);
      inFlight.set(song.id, 0);
      try {
        await LocaltifyNative.downloadFile({ id: song.id, url: `${base}/v1/audio/${encodeURIComponent(song.id)}`, path: phoneLibrary.audioPath(song.id, song.file.ext), expectedBytes: song.file.size, headers });
      } finally {
        inFlight.delete(song.id);
        expectedBytes.delete(song.id);
      }
      const oldAudioExt = local.audioExt;
      Object.assign(local, { audio: fileKey(song.file), audioExt: song.file.ext });
      bytesDone += song.file.size;
      if (oldAudioExt && oldAudioExt !== song.file.ext) local.retired = [...new Set([...(local.retired ?? []), phoneLibrary.audioPath(song.id, oldAudioExt)])];
      await phoneLibrary.saveFile(song.id, { ...local });
    }
    if (song.cover && local.cover !== fileKey(song.cover)) {
      const coverId = `${song.id}:cover`;
      expectedBytes.set(coverId, song.cover.size);
      inFlight.set(coverId, 0);
      try { await LocaltifyNative.downloadFile({ id: coverId, url: `${base}/v1/cover/${encodeURIComponent(song.id)}`, path: phoneLibrary.coverPath(song.id, song.cover.ext), expectedBytes: song.cover.size, headers }); }
      finally { inFlight.delete(coverId); expectedBytes.delete(coverId); }
      bytesDone += song.cover.size;
      const oldCoverExt = local.coverExt;
      Object.assign(local, { cover: fileKey(song.cover), coverExt: song.cover.ext });
      if (oldCoverExt && oldCoverExt !== song.cover.ext) local.retired = [...new Set([...(local.retired ?? []), phoneLibrary.coverPath(song.id, oldCoverExt)])];
      await phoneLibrary.saveFile(song.id, local);
    } else if (!song.cover && local.coverExt) {
      local.retired = [...new Set([...(local.retired ?? []), phoneLibrary.coverPath(song.id, local.coverExt)])];
      delete local.cover;
      delete local.coverExt;
      await phoneLibrary.saveFile(song.id, local);
    }
    done += 1;
    lastByteReport = performance.now();
    if (done === wanted.length || lastByteReport - lastTrackReport >= 200) {
      lastTrackReport = lastByteReport;
      report({ phase: "downloading", message: `Copied ${song.title || "song"}`, done, total: wanted.length, bytesDone: totalReceived() });
    }
    if (done === wanted.length || lastByteReport - lastLibraryNotice >= 1000) {
      lastLibraryNotice = lastByteReport;
      onLibraryChanged();
    }
  };

  report({ phase: "downloading", message: "Copying songs…", done: 0, total: wanted.length, bytesDone: 0, bytesTotal });
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (next < wanted.length && !failed) {
      const song = wanted[next];
      next += 1;
      try {
        await copySong(song);
      } catch (error) {
        failed ??= error;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL_DOWNLOADS, wanted.length) }, worker));
    if (failed) {
      // Keep what the other workers finished, then report the first failure.
      onLibraryChanged();
      throw failed;
    }
  } finally {
    await progressListener.remove();
  }
  return wanted.length;
}

/** Songs removed on the Mac are removed from the phone too, along with their files. */
async function removeDeletedSongs() {
  const keep = new Set(phoneLibrary.remoteSongs.map((song) => song.id));
  let removed = 0;
  for (const [id, local] of Object.entries(phoneLibrary.files)) {
    const active = [local.audioExt && phoneLibrary.audioPath(id, local.audioExt), local.coverExt && phoneLibrary.coverPath(id, local.coverExt)].filter((p): p is string => !!p);
    const wanted = keep.has(id);
    const retired = new Set(local.retired ?? []);
    if (wanted && !retired.size) continue;
    if (wanted) for (const path of active) retired.delete(path); // A formerly retired extension may be active again.
    else for (const path of active) retired.add(path);
    report({ phase: "cleaning", message: "Cleaning old phone files…" });
    for (const path of retired) {
      const result = await LocaltifyNative.deleteFile({path});
      if (!result.deleted) throw new Error("Could not remove an old phone file. Sync again to retry cleanup.");
    }
    if (wanted) {
      const {retired: _retired, ...entry} = local;
      await phoneLibrary.saveFile(id, entry);
    } else { await phoneLibrary.saveFile(id, null); removed++; }
  }
  return removed;
}

export function syncNow() {
  // Automatic foreground/reconnect sync must not use a pairing being replaced.
  if (changingPairing || phoneLibrary.switchingLibrary) return Promise.resolve();
  running ??= (async () => {
    await LocaltifyNative.setSyncActive({ active: true }).catch(() => undefined);
    try {
      featuresChanged = false;
      await phoneLibrary.flushWrites(true);
      await exchangeEdits();
      markMacReachable();
      // Today's mixes are made on the Mac; keep a copy so they are there away from home too.
      await fromMacOrKept("analysis:daily-mixes", {}, "mac:daily-mixes", null).catch(() => undefined);
      const copied = await syncFiles();
      const removed = await removeDeletedSongs();
      const parts = [`${phoneLibrary.remoteSongs.length} songs`];
      if (copied) parts.push(`${copied} copied`);
      if (removed) parts.push(`${removed} removed`);
      phoneLibrary.lastSync = { at: Date.now(), ok: true, message: `Synced · ${parts.join(" · ")}` };
      report({ phase: "done", message: phoneLibrary.lastSync.message, done: 0, total: 0 });
      onLibraryChanged();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sync failed";
      phoneLibrary.lastSync = { at: Date.now(), ok: false, message };
      report({ phase: "error", message });
    } finally {
      await phoneLibrary.save(["lastSync"]).catch(() => undefined);
      await LocaltifyNative.setSyncActive({ active: false }).catch(() => undefined);
      running = null;
    }
    if (featuresChanged) onFeaturesChanged();
  })();
  return running;
}

export const isSyncing = () => Boolean(running);
