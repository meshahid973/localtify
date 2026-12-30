const { legacyPairingBinding } = require("../db/phone-sync.cjs");
const { normalizePlayEvent } = require("../db/play-events.cjs");
const { requireSmartRules } = require("../playlist-rules.cjs");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createLiveHub, LIVE_VERSION } = require("./live.cjs");

const PROTOCOL = 2;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Mac features a paired phone may use while it is on the home network; the phone keeps the answers for offline use. */
const PHONE_FEATURES = new Set([
  "lyrics:get", "lyrics:search", "lyrics:select-match", "lyrics:set-offset", "lyrics:clear-selection",
  "analysis:daily-mixes", "analysis:similar-songs", "analysis:prompt-sound", "analysis:cancel-recommendation", "discover:get", "discover:artist-bio",
  // Read-only: the phone shows which accounts the Mac sends its plays to.
  "listening:summary", "listening:calendar-summary", "scrobble:status"
]);
/** Mac settings that switch those features on; the phone follows them so it offers what the Mac can answer. */
const FEATURE_SETTINGS = ["lyricsEnabled", "lyricsOnlineLookup", "experimentalMusicAnalysis", "discoverEnabled", "songRadio", "listeningHistoryEnabled", "notForMeSongs", "notForMeArtists"];
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PAIRING_ATTEMPTS = 5;
const SONG_FIELDS = ["id", "title", "artist", "album", "genre", "liked", "playCount", "duration", "durationMs", "dateAdded", "lastPlayed", "volumeGain", "customVolume", "coverSource", "sourceType"];
const TEXT_FIELDS = ["title", "artist", "album", "genre"];
const NUMBER_FIELDS = ["volumeGain", "customVolume"];

const sha256 = (text) => crypto.createHash("sha256").update(String(text)).digest("hex");

/** Home-network peers only: the server never answers the wider internet, even if a port is forwarded. */
function isPrivateAddress(address = "") {
  const ip = String(address).replace(/^::ffff:/, "");
  if (ip === "127.0.0.1" || ip === "::1") return true;
  if (/^10\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip)) return true;
  const match = /^172\.(\d+)\./.exec(ip);
  if (match && Number(match[1]) >= 16 && Number(match[1]) <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip);
}

function fileInfo(filePath) {
  try {
    if (!filePath || !path.isAbsolute(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return { size: stat.size, mtimeMs: Math.round(stat.mtimeMs), ext: path.extname(filePath).slice(1).toLowerCase() };
  } catch {
    return null;
  }
}

function cleanText(value) {
  return typeof value === "string" && value.length <= 500 ? value : undefined;
}

/**
 * Validates one song's phone edits. playCountDelta adds plays made on the phone; it never lowers the Mac's count.
 * likedAt is when the like was tapped (Mac clock); phones from before the live connection leave it out.
 */
function cleanSongChange(change) {
  if (!change || typeof change !== "object") return null;
  const patch = {};
  if (typeof change.liked === "boolean") patch.liked = change.liked;
  for (const field of TEXT_FIELDS) {
    const text = cleanText(change[field]);
    if (text !== undefined) patch[field] = text;
  }
  for (const field of NUMBER_FIELDS) {
    if (Number.isFinite(change[field])) patch[field] = change[field];
  }
  const delta = Number.isSafeInteger(change.playCountDelta) && change.playCountDelta > 0 && change.playCountDelta <= 100000 ? change.playCountDelta : 0;
  const lastPlayed = typeof change.lastPlayed === "string" && !Number.isNaN(Date.parse(change.lastPlayed)) ? change.lastPlayed : null;
  const likedAt = Number.isSafeInteger(change.likedAt) && change.likedAt > 0 ? change.likedAt : 0;
  return { patch, delta, lastPlayed, likedAt };
}

function cleanPlaylist(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string" || !value.id || value.id.length > 200) return null;
  const songIds = Array.isArray(value.songIds) ? value.songIds.filter((id) => typeof id === "string" && id.length <= 200) : [];
  return {
    id: value.id,
    name: cleanText(value.name) || "playlist",
    songIds: [...new Set(songIds)],
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : Date.now(),
    ...(value.rules != null ? { rules: requireSmartRules(value.rules) } : {}),
    ...(typeof value.coverArtwork === "string" && value.coverArtwork.length <= 24576 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(value.coverArtwork) ? { coverArtwork: value.coverArtwork } : {})
  };
}

/**
 * Phone sync over the home network. The Mac stays the source of truth for files and metadata:
 * the phone pulls a snapshot, merges its own edits against the previous snapshot, then pushes them here.
 */
function createSyncServer({ repositories, coverPath, statePath, serverName = "computer", platform = process.platform, appVersion = "", onChanged = () => {}, callFeature = null, onPlayEvent = () => {}, onLiveEvent = () => {}, liveOptions = {}, now = Date.now }) {
  const durableLibraryId = repositories.sync.libraryIdentity?.();
  const legacyFingerprint = repositories.sync.legacyPairingFingerprint?.();
  let state = readState();
  const live = createLiveHub({ repositories, serverName, now, toComputer: onLiveEvent, ...liveOptions });
  let server = null;
  let pairing = null;

  function readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const libraryId = durableLibraryId || (typeof parsed.libraryId === "string" && parsed.libraryId ? parsed.libraryId : crypto.randomUUID());
      const changedLibrary = parsed.libraryId ? parsed.libraryId !== libraryId :
        Boolean(durableLibraryId && (!legacyFingerprint || legacyPairingBinding(parsed)?.fingerprint !== legacyFingerprint));
      return { libraryId, enabled: parsed.enabled === true, devices: !changedLibrary && Array.isArray(parsed.devices) ? parsed.devices : [] };
    } catch {
      return { libraryId: durableLibraryId || crypto.randomUUID(), enabled: false, devices: [] };
    }
  }

  function writeState() {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const temp = `${statePath}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temp, statePath);
  }

  if (durableLibraryId && state.devices.length) {
    try {
      writeState();
      if (legacyFingerprint) repositories.sync.clearLegacyPairingFingerprint?.();
    } catch { state.devices = []; }
  }

  function newPairingCode() {
    pairing = { code: String(crypto.randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt: now() + PAIRING_CODE_TTL_MS, attempts: 0 };
    return pairing;
  }

  function deviceForRequest(request) {
    const header = String(request.headers.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return null;
    const hash = sha256(token);
    return state.devices.find((device) => device.tokenHash.length === hash.length &&
      crypto.timingSafeEqual(Buffer.from(device.tokenHash), Buffer.from(hash))) || null;
  }

  function snapshot() {
    const songs = repositories.songs.list().flatMap((song) => {
      const file = fileInfo(song.filePath);
      // Phones treat a missing snapshot entry as deletion. Do not send a partial
      // library when a drive is disconnected or a source file cannot be read.
      if (!file) throw new Error("Desktop audio files are unavailable. Reconnect the drive or relink missing songs before syncing. Cached phone files are unchanged.");
      const shaped = {};
      for (const field of SONG_FIELDS) if (song[field] !== undefined) shaped[field] = song[field];
      return [{ ...shaped, file, cover: fileInfo(coverPath(song)) }];
    });
    const settings = repositories.settings?.get?.() || {};
    return {
      protocol: PROTOCOL, libraryId: state.libraryId, smartPlaylists: 1,
      // Phones that know the live connection use it; older ones ignore the field and keep syncing in batches.
      live: LIVE_VERSION,
      // So the phone can say "Mac" or "PC"; a pairing made before this was sent learns it at the next sync.
      platform,
      serverTime: now(),
      features: Object.fromEntries(FEATURE_SETTINGS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]])),
      songs,
      songRedirects: repositories.sync.listSongRedirects?.() ?? [],
      playlists: repositories.playlists.get(),
      listeningCounts: repositories.listening.counts?.() ?? null
    };
  }

  // Filesystem metadata is queried outside the Electron main-process synchronous path.
  // A bounded batch avoids tens of thousands of simultaneous stat operations.
  async function snapshotAsync(includeSmart = true) {
    const source = repositories.songs.list();
    const playlists = repositories.playlists.get().filter(item => includeSmart || !item.rules);
    const redirects = repositories.sync.listSongRedirects?.() ?? [];
    const listeningCounts = includeSmart ? repositories.listening.counts?.() ?? null : undefined;
    const songs = [];
    for (let offset = 0; offset < source.length; offset += 32) {
      const chunk = await Promise.all(source.slice(offset, offset + 32).map(async (song) => {
        const file = await fileInfoAsync(song.filePath);
        if (!file) throw new Error("Desktop audio files are unavailable. Reconnect the drive or relink missing songs before syncing. Cached phone files are unchanged.");
        const shaped = {};
        for (const field of SONG_FIELDS) if (song[field] !== undefined) shaped[field] = song[field];
        return { ...shaped, file, cover: await fileInfoAsync(coverPath(song)) };
      }));
      songs.push(...chunk);
    }
    const settings = repositories.settings?.get?.() || {};
    return {
      protocol: PROTOCOL, libraryId: state.libraryId, smartPlaylists: 1, live: LIVE_VERSION, platform, serverTime: now(),
      features: Object.fromEntries(FEATURE_SETTINGS.filter(key => settings[key] !== undefined).map(key => [key, settings[key]])),
      songs, playlists, listeningCounts, songRedirects: redirects
    };
  }

  async function fileInfoAsync(filePath) {
    try {
      if (!filePath || !path.isAbsolute(filePath)) return null;
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) return null;
      return { size: stat.size, mtimeMs: Math.round(stat.mtimeMs), ext: path.extname(filePath).slice(1).toLowerCase() };
    } catch {
      return null;
    }
  }

  // Emit bounded JSON chunks and honor stream backpressure instead of blocking
  // the main thread with one large JSON.stringify for a complete library.
  async function sendSnapshot(response, snapshotData) {
    const { songs, ...metadata } = snapshotData;
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    async function* chunks() {
      yield JSON.stringify(metadata).slice(0, -1) + ',"songs":[';
      for (let offset = 0; offset < songs.length; offset += 128) {
        if (offset) yield ",";
        yield JSON.stringify(songs.slice(offset, offset + 128)).slice(1, -1);
        await new Promise(resolve => setImmediate(resolve));
      }
      yield "]}";
    }
    await pipeline(Readable.from(chunks()), response);
  }

  function applyChanges(body) {
    // An old phone must never replace rules it cannot represent.
    const smartPuts = Array.isArray(body?.playlists?.put) ? body.playlists.put : [];
    const smartDeletes = Array.isArray(body?.playlists?.delete) ? body.playlists.delete : [];
    const touchedIds = new Set([...smartPuts.map(item => item?.id), ...smartDeletes]);
    if (touchedIds.size) {
      const touchesSmart = smartPuts.some(item => item?.rules != null) || repositories.playlists.get().some(item => item.rules && touchedIds.has(item.id));
      if (touchesSmart && (body.smartPlaylists !== 1 || !Array.isArray(body.playlistExpected))) {
        const error = new Error("Smart playlist changed; update Android before editing smart playlists");
        error.code = body.smartPlaylists === 1 ? "PLAYLIST_CONFLICT" : "SMART_PLAYLIST_UPGRADE";
        throw error;
      }
      const current = new Map(repositories.playlists.get().map(item => [item.id, item]));
      for (const item of smartPuts) {
        if (item?.rules != null) requireSmartRules(item.rules);
        else if (current.get(item?.id)?.rules) throw new Error("Cannot remove smart playlist rules through sync");
      }
    }
    // The receipt transaction checks the exact playlist baseline before changing any songs or events.
    if (body?.playlistExpected !== undefined) {
      if (!Array.isArray(body.playlistExpected)) throw new Error("Invalid playlist baseline");
      const current = new Map(repositories.playlists.get().map(item => [item.id, item]));
      const touched = new Set([...((body.playlists?.put || []).map(item => item.id)), ...(body.playlists?.delete || [])]);
      const canonical = item => item ? [item.id, item.name, item.songIds, item.createdAt, item.coverArtwork || "", item.rules == null ? null : requireSmartRules(item.rules)] : null;
      const expected = new Map(body.playlistExpected);
      if (expected.size !== touched.size || [...touched].some(id => !expected.has(id) || JSON.stringify(canonical(current.get(id))) !== JSON.stringify(canonical(expected.get(id))))) {
        const error = new Error("Playlist changed while syncing; rebase required");
        error.code = "PLAYLIST_CONFLICT";
        throw error;
      }
    }
    const result = { songs: 0, playlists: 0, playEvents: 0 };
    const finishedEvents = [];
    const likes = [];
    const resolved = new Map();
    const songId = id => {
      if (resolved.has(id)) return resolved.get(id);
      const actual = repositories.songs.get(id)?.id ?? repositories.sync.resolveSongRedirect?.(id);
      if (!actual) throw new Error("A song with pending changes is no longer on the desktop. Restore it or pause the pairing and archive the changes. No edits from this batch were applied.");
      resolved.set(id, actual);
      return actual;
    };
    const changes = body?.songs && typeof body.songs === "object" ? body.songs : {};
    const edits = Object.entries(changes).flatMap(([id, raw]) => {
      const change = cleanSongChange(raw);
      return change && (change.delta || change.lastPlayed || Object.keys(change.patch).length) ? [[songId(id), change]] : [];
    });
    const put = Array.isArray(body?.playlists?.put) ? body.playlists.put.map(cleanPlaylist).filter(Boolean) : [];
    for (const playlist of put) if (!playlist.rules) playlist.songIds = [...new Set(playlist.songIds.map(songId))];
    const pendingEvents = Array.isArray(body?.playEvents) ? body.playEvents.slice(0, 20000).map(raw => normalizePlayEvent(raw)).filter(Boolean) : [];
    const events = pendingEvents.map(event => ({...event,songId:songId(event.songId)}));
    for (const [id, change] of edits) {
      const song = repositories.songs.get(id);
      if (!song) throw new Error("Desktop library changed during sync. Please retry.");
      const { liked, ...patch } = change.patch;
      // A like that already arrived live, or was overtaken by a newer tap on another device, changes nothing.
      // Phones from before the live connection send no time: their edit wins, as it always did.
      const like = liked === undefined ? null : live.applyLike(id, liked, change.likedAt || undefined);
      if (like?.applied) likes.push(like);
      if (change.delta) patch.playCount = Math.max(0, Number(song.playCount || 0)) + change.delta;
      if (change.lastPlayed && (!song.lastPlayed || Date.parse(change.lastPlayed) > Date.parse(song.lastPlayed))) patch.lastPlayed = change.lastPlayed;
      if (Object.keys(patch).length ? repositories.songs.patch(id, patch) : like?.applied) result.songs += 1;
    }

    const removed = new Set(Array.isArray(body?.playlists?.delete) ? body.playlists.delete.filter((id) => typeof id === "string") : []);
    if (put.length || removed.size) {
      const byId = new Map(put.map((playlist) => [playlist.id, playlist]));
      const current = repositories.playlists.get();
      const next = current.filter((playlist) => !removed.has(playlist.id)).map((playlist) => byId.get(playlist.id) || playlist);
      const known = new Set(current.map((playlist) => playlist.id));
      next.unshift(...put.filter((playlist) => !known.has(playlist.id)));
      repositories.playlists.save(next);
      result.playlists = put.length + removed.size;
    }

    for (const event of events) {
      if (!repositories.listening.record(event)) continue;
      result.playEvents += 1;
      // Finished phone plays are scrobbled like the Mac's own; an unfinished one comes back once it ends.
      if (event.outcome !== "active") finishedEvents.push(event);
    }
    return { applied: result, finishedEvents, likes };
  }

  function send(response, status, body) {
    const text = JSON.stringify(body);
    response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
    response.end(text);
  }

  function sendFile(response, filePath) {
    const info = fileInfo(filePath);
    if (!info) return send(response, 404, { error: "not found" });
    response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": info.size, "Cache-Control": "no-store" });
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    stream.pipe(response);
  }

  function readJson(request) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      request.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("request too large"));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new Error("invalid JSON"));
        }
      });
      request.on("error", reject);
    });
  }

  async function handle(request, response) {
    if (!isPrivateAddress(request.socket.remoteAddress)) return send(response, 403, { error: "home network only" });
    const url = new URL(request.url || "/", "http://localhost");
    const route = url.pathname;

    if (request.method === "GET" && route === "/v1/hello") {
      return send(response, 200, { app: "localtify", protocol: PROTOCOL, live: LIVE_VERSION, supportsIdentityPairing: true, name: serverName, platform, version: appVersion, paired: Boolean(deviceForRequest(request)) });
    }
    if (request.method === "POST" && route === "/v1/pair") {
      const body = await readJson(request);
      if (!pairing || pairing.expiresAt < now()) return send(response, 403, { error: "Open Phone sync in the Mac app's Settings to get a pairing code" });
      if (pairing.attempts >= MAX_PAIRING_ATTEMPTS) return send(response, 429, { error: "Too many wrong codes. Get a new code on the Mac" });
      if (String(body?.code || "") !== pairing.code) {
        pairing.attempts += 1;
        return send(response, 403, { error: "Wrong pairing code" });
      }
      if (body.inspectLibrary === true) return send(response, 200, {libraryId: state.libraryId});
      if (body.expectedLibraryId && body.expectedLibraryId !== state.libraryId) return send(response, 409, {code: "DIFFERENT_LIBRARY", error: "Different desktop library"});
      pairing = null;
      const token = crypto.randomBytes(32).toString("base64url");
      const device = {
        id: crypto.randomUUID(),
        name: cleanText(body?.deviceName)?.slice(0, 80) || "Phone",
        tokenHash: sha256(token),
        pairedAt: now(),
        lastSyncAt: 0
      };
      state.devices.push(device);
      writeState();
      if (legacyFingerprint) repositories.sync.clearLegacyPairingFingerprint?.();
      onChanged({ devices: true });
      return send(response, 200, { token, libraryId: state.libraryId, deviceId: device.id, name: serverName, platform });
    }

    const device = deviceForRequest(request);
    if (!device) return send(response, 401, { error: "This phone is not paired with this Mac" });

    const redirectsAware = request.headers["x-localtify-song-redirects"] === "1";
    const needsRedirectUpgrade = () => !redirectsAware && repositories.sync.listSongRedirects?.().length;
    const requireRedirectUpgrade = () => send(response, 426, {code:"SONG_REDIRECT_UPGRADE",error:"Update the Android app before syncing merged songs. Pending edits were kept."});
    if (request.method === "GET" && route === "/v1/snapshot") {
      if (needsRedirectUpgrade()) return requireRedirectUpgrade();
      const data = await snapshotAsync(request.headers["x-localtify-smart-playlists"] === "1");
      device.lastSyncAt = now();
      writeState();
      onChanged({ devices: true });
      return sendSnapshot(response, data);
    }
    if (request.method === "POST" && route === "/v1/changes") {
      const body = await readJson(request);
      if (needsRedirectUpgrade()) return requireRedirectUpgrade();
      const receipt = repositories.sync.applyBatch(device.id, body.sequence, sha256(JSON.stringify(body)), () => applyChanges(body));
      // UI refreshes and scrobbling must not escape a rolled-back database transaction or run again on replay.
      if (!receipt.replayed) {
        onChanged(receipt.result.applied);
        for (const event of receipt.result.finishedEvents) onPlayEvent(event);
        for (const like of receipt.result.likes || []) live.announceLike(like, device.id);
      }
      return send(response, 200, { ok: true, sequence: body.sequence, applied: receipt.result.applied });
    }
    if (request.method === "GET" && route === "/v1/live") return live.open(device, request, response);
    if (request.method === "POST" && route === "/v1/live") return send(response, 200, live.receive(device.id, await readJson(request)));
    const featureMatch = /^\/v1\/call\/([a-z:-]+)$/.exec(route);
    if (request.method === "POST" && featureMatch && PHONE_FEATURES.has(featureMatch[1]) && callFeature) {
      const body = await readJson(request);
      return send(response, 200, { result: (await callFeature(featureMatch[1], body?.payload, device.id)) ?? null });
    }
    const fileMatch = /^\/v1\/(audio|cover)\/([^/]+)$/.exec(route);
    if (request.method === "GET" && fileMatch) {
      const song = repositories.songs.get(decodeURIComponent(fileMatch[2]));
      if (!song) return send(response, 404, { error: "not found" });
      return sendFile(response, fileMatch[1] === "audio" ? song.filePath : coverPath(song));
    }
    return send(response, 404, { error: "not found" });
  }

  function start(port) {
    if (server) return Promise.resolve(server.address().port);
    return new Promise((resolve, reject) => {
      const next = http.createServer((request, response) => {
        handle(request, response).catch((error) => {
          if (!response.headersSent) send(response, error?.code === "PLAYLIST_CONFLICT" ? 409 : error?.code === "SMART_PLAYLIST_UPGRADE" ? 426 : 400, { error: error?.message || "bad request", ...(["PLAYLIST_CONFLICT","SMART_PLAYLIST_UPGRADE"].includes(error?.code) ? {code: error.code} : {}) });
          else response.destroy();
        });
      });
      next.once("error", reject);
      next.listen(port, () => {
        next.off("error", reject);
        server = next;
        resolve(next.address().port);
      });
    });
  }

  function stop() {
    pairing = null;
    live.closeAll();
    if (!server) return Promise.resolve();
    const closing = server;
    server = null;
    return new Promise((resolve) => {
      closing.close(() => resolve());
      closing.closeAllConnections?.();
    });
  }

  return {
    start,
    stop,
    snapshot,
    snapshotAsync,
    applyChanges,
    newPairingCode,
    get pairing() { return pairing && pairing.expiresAt > now() ? { code: pairing.code, expiresAt: pairing.expiresAt } : null; },
    get running() { return Boolean(server); },
    get port() { return server ? server.address().port : 0; },
    get enabled() { return state.enabled; },
    setEnabled(enabled) { state.enabled = enabled === true; writeState(); },
    get devices() { return state.devices.map(({ id, name, pairedAt, lastSyncAt }) => ({ id, name, pairedAt, lastSyncAt })); },
    forgetDevice(id) { live.disconnect(id); state.devices = state.devices.filter((device) => device.id !== id); writeState(); },
    live
  };
}

module.exports = { createSyncServer, isPrivateAddress, cleanSongChange, cleanPlaylist, PROTOCOL, LIVE_VERSION, PHONE_FEATURES };
