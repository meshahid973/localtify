import type { PlayEvent } from "../../features/player/listeningHistory";
import type { Song } from "../../features/library/song.types";
import { EDITABLE_SONG_FIELDS, phonePlaylistChanges, phoneSongChanges, type SongChange, type SyncPlaylist, type SyncSongFields } from "./syncMerge";

/** Persisted before sending. Retries keep the same sequence, payload, and phone-side merge baseline. */
export type SyncBatch = {
  sequence: number;
  smartPlaylists?: 1;
  continuation?: boolean;
  pairingToken: string;
  songs: Record<string, SongChange>;
  playlists: ReturnType<typeof phonePlaylistChanges>;
  playEvents: PlayEvent[];
  sentSongs: SyncSongFields[];
  sentPlaylists: SyncPlaylist[];
  playlistExpected?: [string, SyncPlaylist | null][];
};

export const eventVersion = (event: PlayEvent) => JSON.stringify([
  event.id, event.sessionId, event.songId, event.startedAt, event.updatedAt, event.endedAt,
  event.msListened, event.outcome, event.contextType, event.contextId
]);

/** Reapply only edits made AFTER this batch was captured, on top of the Mac's acknowledged result. */
export function remapPlaylists(items: SyncPlaylist[], redirects: Map<string, string>): SyncPlaylist[] {
  if (!redirects.size) return items;
  return items.map(item => item.songIds.some(id => redirects.has(id)) ?
    {...item, songIds: [...new Set(item.songIds.map(id => redirects.get(id) ?? id))]} : item);
}

export function rebaseSongEdits(sent: SyncSongFields[], current: SyncSongFields[], received: SyncSongFields[], edits: Record<string, Partial<Song>>, redirects = new Map<string,string>(), clocks: Record<string,number> = {}) {
  const later = phoneSongChanges(new Map(sent.map((song) => [song.id, song])), current);
  const receivedIds = new Set(received.map(s => s.id));
  const mapped = new Map<string, SongChange>(), winningLike = new Map<string,number>();
  for (const [original, patch] of Object.entries(later)) {
    const id = redirects.get(original) ?? original;
    if (!receivedIds.has(id)) throw new Error("A desktop song with newer phone edits was removed. The pending changes were kept for recovery.");
    const before = mapped.get(id) ?? {};
    const next: SongChange = {...before, ...patch};
    if (before.playCountDelta || patch.playCountDelta) next.playCountDelta = (before.playCountDelta ?? 0) + (patch.playCountDelta ?? 0);
    if (before.lastPlayed && (!patch.lastPlayed || Date.parse(before.lastPlayed) > Date.parse(patch.lastPlayed))) next.lastPlayed = before.lastPlayed;
    if (patch.liked !== undefined) {
      const timestamp = clocks[original] ?? 0;
      if ((winningLike.get(id) ?? -1) > timestamp) next.liked = before.liked;
      else winningLike.set(id, timestamp);
    }
    mapped.set(id, next);
  }
  const synced = new Set<string>([...EDITABLE_SONG_FIELDS, "playCount", "lastPlayed"]);
  const next: Record<string, Partial<Song>> = {};
  const localEdits = new Map<string,Record<string,unknown>>();
  for (const [id, fields] of Object.entries(edits)) {
    const resolved = redirects.get(id) ?? id;
    if (!receivedIds.has(resolved)) continue;
    const local = Object.fromEntries(Object.entries(fields).filter(([key]) => !synced.has(key)));
    localEdits.set(resolved, {...localEdits.get(resolved), ...local});
  }
  for (const song of received) {
    const local = localEdits.get(song.id) ?? {};
    const { playCountDelta, ...patch } = mapped.get(song.id) || {};
    if (playCountDelta) local.playCount = Number(song.playCount || 0) + playCountDelta;
    Object.assign(local, patch);
    if (Object.keys(local).length) next[song.id] = local;
  }
  return { edits: next, changed: mapped.size > 0 };
}

export { rebasePlaylists } from "../../features/playlists/playlistMerge";

const byteLimit = 8 * 1024 * 1024;
const utf8 = new TextEncoder();
const bytes = (value: unknown) => utf8.encode(JSON.stringify(value)).byteLength;
export function changesBody(batch: SyncBatch) {
  const {sequence, songs, playlists, playEvents} = batch;
  return { sequence, songs, playlists, playEvents, ...(batch.smartPlaylists === 1 ? {smartPlaylists: 1} : {}),
    ...(batch.playlistExpected !== undefined ? {playlistExpected: batch.playlistExpected} : {}) };
}

/** Bound the actual JSON on the wire, including both sides of each playlist precondition.
 * An unsent edit keeps its OLD phone baseline so receipt rebasing cannot discard it. */
export function boundedBatch(full: SyncBatch, base: {songs: Record<string, SyncSongFields>; playlists: SyncPlaylist[]}) {
  const batch: SyncBatch = {...full, songs: {}, playlists: {put: [], delete: []}, playEvents: [], playlistExpected: []};
  let used = bytes(changesBody(batch)), selected = 0;
  const fits = (size: number) => {
    if (used + size >= byteLimit) return false;
    used += size; selected++; return true;
  };
  const deferredSongs = new Set<string>(), deferredPlaylists = new Set<string>();
  for (const [id, change] of Object.entries(full.songs)) {
    if (fits(bytes({[id]: change}) - 1)) batch.songs[id] = change; else deferredSongs.add(id);
  }
  const expected = new Map(full.playlistExpected);
  const includePlaylist = (id: string, value: SyncPlaylist | string) => {
    const expectation: [string, SyncPlaylist | null] = [id, expected.get(id) ?? null];
    if (fits(bytes(value) + bytes(expectation) + 2)) {
      batch.playlistExpected!.push(expectation);
      if (typeof value === "string") batch.playlists.delete.push(value); else batch.playlists.put.push(value);
    } else deferredPlaylists.add(id);
  };
  for (const value of full.playlists.put) includePlaylist(value.id, value);
  for (const id of full.playlists.delete) includePlaylist(id, id);
  for (const event of full.playEvents) {
    if (batch.playEvents.length >= 20000 || !fits(bytes(event) + 1)) break;
    batch.playEvents.push(event);
  }
  batch.continuation = !!(deferredSongs.size || deferredPlaylists.size || batch.playEvents.length < full.playEvents.length);
  if (!selected) throw new Error("A single edit exceeds the sync size limit. Shorten the affected playlist or remove its cover on the desktop and phone, then sync again. No changes were discarded.");
  if (deferredSongs.size) batch.sentSongs = full.sentSongs.map(song => deferredSongs.has(song.id) ? base.songs[song.id] : song);
  if (deferredPlaylists.size) batch.sentPlaylists = [...full.sentPlaylists.filter(p => !deferredPlaylists.has(p.id)), ...base.playlists.filter(p => deferredPlaylists.has(p.id))];
  return batch;
}

export function fitsWireLimit(body: ReturnType<typeof changesBody>) { return bytes(body) <= byteLimit; }
