import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const main = fs.readFileSync(path.join(root, "electron", "main.cjs"), "utf8");

function numericConstant(name) {
  const match = main.match(new RegExp(`const\\s+${name}\\s*=\\s*(\\d+)`));
  return match ? Number(match[1]) : NaN;
}

test("bulk album scanning stays bounded and yields to Electron", () => {
  const depth = numericConstant("ALBUM_FOLDER_LIBRARY_SCAN_MAX_DEPTH");
  const scanYield = numericConstant("ALBUM_FOLDER_SCAN_YIELD_EVERY_TRACKS");
  const importYield = numericConstant("ALBUM_FOLDER_IMPORT_YIELD_EVERY_TRACKS");

  assert.ok(Number.isFinite(depth) && depth > 0 && depth <= 6, "album library recursion must stay bounded");
  assert.ok(Number.isFinite(scanYield) && scanYield > 0 && scanYield <= 16, "album scan must periodically yield to the event loop");
  assert.ok(Number.isFinite(importYield) && importYield > 0 && importYield <= 24, "album import must periodically yield to the event loop");
  assert.match(main, /await\s+yieldToMainLoop\(\)/, "album folder work no longer yields to Electron");
});

test("nested album scans prefer each album folder's own cover", () => {
  assert.match(main, /folderCoverPath\s*\|\|\s*albumEmbeddedCoverPath/, "folder cover is no longer preferred over embedded fallback");
  assert.match(main, /preferFolderCover:\s*Boolean\(folderCoverPath\)/, "folder-cover preference is not carried into metadata repair");
  assert.match(fs.readFileSync(path.join(root, "electron/runtime/library-import.cjs"), "utf8"), /preferFolderCover:\s*Boolean\(options.preferFolderCover\)/, "import must forward the explicit folder preference");
  assert.match(main, /sourcePath:\s*folderPath/, "album preview must retain the exact child folder source path");
});

test("folder imports prefer album metadata and fall back to the folder name", () => {
  assert.match(
    main,
    /const\s+albumTitle\s*=\s*cleanAlbumFolderText\(tagAlbumTitle,\s*folderTitle\)/,
    "the dominant embedded album tag must win when metadata is available"
  );
  assert.doesNotMatch(
    main,
    /cleanAlbumFolderText\(folderTitle\s*\|\|\s*tagAlbumTitle/,
    "a present folder name must not mask embedded album metadata"
  );
});

test("album filename parsing is pure and keeps original song and folder identity", () => {
  const require = createRequire(import.meta.url);
  const { cleanAlbumFolderText, parseAlbumTrackFileName, albumTrackNumberFromFileName } =
    require("../../electron/runtime/album-import-utils.cjs");
  assert.equal(cleanAlbumFolderText("  Album__Name "), "Album Name");
  const parsed = parseAlbumTrackFileName("/music/Artist - Song.mp3", "Folder__Album");
  assert.deepEqual(parsed, { title: "Song", artist: "Artist", album: "Folder Album" });
  assert.equal(albumTrackNumberFromFileName("/music/09 - Song.mp3"), 9);
  assert.equal(albumTrackNumberFromFileName("/music/Untitled.mp3", 2), 3);
});

test("MusicBrainz album downloads keep canonical recording identities", () => {
  const require = createRequire(import.meta.url);
  const { musicBrainzRecordingUrl } = require("../../electron/discover/track-identity.cjs");
  const { normalizeRequest } = require("../../electron/download-jobs.cjs");
  const id = "mb0123456789abcdef0123456789abcdef";
  const url = "https://musicbrainz.org/recording/01234567-89ab-cdef-0123-456789abcdef";
  assert.equal(musicBrainzRecordingUrl(id), url);
  assert.equal(normalizeRequest({ source:"spotify", url, folder:root, track:{ id } }).url, url);
  assert.throws(() => normalizeRequest({
    source:"spotify", url:"https://open.spotify.com/track/" + id, folder:root, track:{ id }
  }), /identity/);
});

test("existing album import guards metadata, cover and provenance after the final async read", async () => {
  const require = createRequire(import.meta.url);
  const { runInNewContext } = require("node:vm");
  const { guardMetadataRepairPatch } = require("../../electron/metadata-service.cjs");
  const { cleanAlbumFolderText } = require("../../electron/runtime/album-import-utils.cjs");
  const source = main.slice(main.indexOf("async function handleAlbumFolderImport("), main.indexOf("function analyzeVolumeGain("));
  const original = { id: "a", filePath: "/music/a.flac", title: "Old title", albumArtist: null, track: null, disc: null, year: null, duration: 0, durationMs: 0, coverSource: "none", coverPath: "" };
  const album = { id: "album", title: "An album", sourcePath: "/music", tracks: [{ filePath: original.filePath, title: "File title" }] };

  async function repair(update) {
    let current = { ...original };
    const writes = [];
    let releaseCover, signalRead;
    const coverPending = new Promise(resolve => { releaseCover = resolve; });
    const readingCover = new Promise(resolve => { signalRead = resolve; });
    const getSongs = () => current ? [{ ...current }] : [];
    const importAlbum = runInNewContext(`(${source.trim()})`, {
      pruneAlbumFolderScanCache() {}, albumFolderScanCache: new Map([["scan", { albums: [album] }]]),
      getSongs, getSong: id => current?.id === id ? { ...current } : null,
      patchSong: (id, patch) => { assert.equal(id, original.id); writes.push({ ...patch }); Object.assign(current, patch); },
      filePathKey: value => value, getPixelArtFiles: () => [], fileExists: () => true, isAudioFile: () => true,
      readLocalAudioMetadata: async () => ({ artist: "Artist", albumArtist: "File credit", year: "2001", disc: 1, track: 1, durationMs: 90000 }),
      pickStablePixelCoverForSong: () => "", resolveSongCover: () => { signalRead(); return coverPending; },
      guardMetadataRepairPatch, cleanAlbumFolderText, clearFileInfoCache() {}, listSongsShaped: getSongs,
      safeMediaUrl: () => "", crypto: require("node:crypto"), path
    });
    const pending = importAlbum({ sender: { send() {} } }, { scanId: "scan" });
    await readingCover;
    current = update(current);
    releaseCover({ coverPath: "embedded.jpg", coverSource: "embedded", coverUpdatedAt: "parsed" });
    const result = await pending;
    return { result, current, writes };
  }

  const edited = { title: "Manual title", albumArtist: "Manual credit", year: "2025", track: 5, disc: 4, coverPath: "custom.png", coverSource: "custom", duration: 3, durationMs: 3000, sourceTrackId: "linked-recording" };
  const { result, current, writes } = await repair(song => ({ ...song, ...edited }));
  assert.equal(result.repairedExistingCount, 1);
  assert.equal(result.repairedCoverCount, 0);
  assert.equal(result.repairedDurationCount, 0);
  assert.deepEqual(writes, [{ artist: "Artist", album: "An album", genre: "" }]);
  for (const [field, value] of Object.entries(edited)) assert.equal(current[field], value);

  const unchanged = await repair(song => song);
  assert.equal(unchanged.result.repairedDurationCount, 1);
  assert.equal(unchanged.result.repairedCoverCount, 1);
  assert.equal(unchanged.current.albumArtist, "File credit");
  assert.equal(unchanged.current.sourceProvider, "album-folder");
  for (const update of [song => ({ ...song, filePath: "/relinked/b.flac" }), () => null]) {
    const skipped = await repair(update);
    assert.deepEqual(skipped.writes, []);
    assert.equal(skipped.result.changedCount, 0);
    assert.equal(skipped.result.albums.length, 0);
  }
});
