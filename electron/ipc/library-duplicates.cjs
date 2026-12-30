"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { withTrashReservation } = require("../runtime/library-file-guard.cjs");
const { Worker } = require("node:worker_threads");
const { randomUUID } = require("node:crypto");
const { fileStamp, reviewKey, directRecordingMatch, validateMerges } = require("../library-duplicates.cjs");
const { readNormalizedVector } = require("../analysis/similarity.cjs");
const { MODEL, ANALYZER_VERSION } = require("../analysis/model.cjs");

const fileKey = file => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);

/** Never trash a file that a kept song still references, or delete the same path twice. */
function removableFiles(songs, removedIds) {
  const removed = new Set(removedIds);
  const retained = new Set(songs.filter((song) => !removed.has(song.id) && song.filePath).map((song) => fileKey(song.filePath)));
  const seen = new Set();
  const files = [];
  let skippedShared = 0;
  for (const song of songs) {
    if (!removed.has(song.id) || !song.filePath) continue;
    const candidate = fileKey(song.filePath);
    if (retained.has(candidate) || seen.has(candidate)) { skippedShared++; continue; }
    seen.add(candidate);
    files.push(song.filePath);
  }
  return { files, skippedShared };
}

// A retained symlink or junction can change targets without changing a song row.
async function hasRetainedAlias(paths, candidate, candidateStat) {
  let canonical;
  async function sharesFile(name) {
    let stat;
    try { stat = await fs.promises.stat(name, { bigint: true }); }
    catch (error) { return error.code !== "ENOENT" && error.code !== "ENOTDIR"; }
    if (candidateStat.ino && stat.ino) return candidateStat.dev === stat.dev && candidateStat.ino === stat.ino;
    canonical ??= fs.promises.realpath(candidate).then(fileKey);
    const [target, source] = await Promise.all([fs.promises.realpath(name), canonical]);
    return fileKey(target) === source;
  }
  for (let i = 0; i < paths.length; i += 32) {
    if ((await Promise.all(paths.slice(i, i + 32).map(sharesFile))).some(Boolean)) return true;
  }
  return false;
}

function runScan(data) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "../library-duplicates-worker.cjs"), { workerData: data });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Duplicate scan stopped")));
  });
}

function registerDuplicateIpc(router, deps) {
  const { shell, getDatabasePath, getSongs, getSongsRevision, getAudioProfiles, mergeDuplicates, backupDatabase, clearFileInfoCache, listSongsShaped } = deps;
  const reviews = new WeakMap();
  let scanning;
  let merging = false;
  const stale = () => new Error("The reviewed files changed. Scan again.");

  router.handle("library:find-duplicates", async (event) => {
    if (merging) return { ok: false, message: "Library cleanup is busy. Please retry." };
    try {
      if (!scanning) {
        scanning = runScan({ databasePath: getDatabasePath() }).then((result) => ({ ...result, reviewId: randomUUID() }))
          .finally(() => { scanning = undefined; });
      }
      const { sets, reviewed, scannedPaths, unavailablePaths, scanned, analyzed, reviewId } = await scanning;
      reviews.set(event.sender, { reviewId, reviewed, sets, scannedPaths, unavailablePaths });
      return { ok: true, sets, scanned, analyzed, reviewId };
    } catch (error) {
      console.log("[localitfy duplicate scan error]", error?.message || error);
      return { ok: false, message: "Could not scan for duplicates. Please retry." };
    }
  });

  router.handle("library:merge-duplicates", async (event, payload = {}) => {
    if (merging || scanning) return { ok: false, message: "Library cleanup is busy. Please retry." };
    merging = true;
    try {
      const review = reviews.get(event.sender);
      if (!review || review.reviewId !== payload?.reviewId) throw stale();
      const merges = validateMerges(payload?.merges, review.sets);
      const ids = merges.flatMap(({ keepId, removeIds }) => [keepId, ...removeIds]);
      for (let i = 0; i < ids.length; i += 32) {
        await Promise.all(ids.slice(i, i + 32).map(async (id) => {
          const file = review.reviewed.get(id);
          const stat = await fs.promises.stat(file.path, { bigint: true }).catch(() => null);
          if (!stat || file.stamp !== fileStamp(stat)) throw stale();
        }));
      }

      const songs = getSongs();
      const byId = new Map(songs.map((song) => [song.id, song]));
      if (ids.some((id) => !byId.has(id) || reviewKey(byId.get(id)) !== review.reviewed.get(id).key)) throw stale();
      const vectors = new Map();
      for (const row of getAudioProfiles(MODEL.id, ANALYZER_VERSION, ids)) {
        const vector = readNormalizedVector(row.vector);
        if (vector) vectors.set(row.songId, vector);
      }
      for (const { keepId, removeIds } of merges) {
        for (const id of removeIds) {
          const match = directRecordingMatch(byId.get(keepId), byId.get(id), vectors);
          if (!match || (match.audio === null && review.reviewed.get(id).needsAudio)) throw stale();
        }
      }
      const removedIds = merges.flatMap((item) => item.removeIds);
      let { files: trashCandidates, skippedShared } = removableFiles(songs, removedIds);
      // Fail closed: no backup, no merge.
      backupDatabase("before-duplicate-merge");
      const removed = mergeDuplicates(merges);
      reviews.delete(event.sender);
      clearFileInfoCache();
      let trashed = 0; let trashFailed = 0;
      if (payload?.moveToTrash === true) {
        const expected = new Map();
        for (const { keepId, removeIds } of merges) for (const id of removeIds) {
          const file = review.reviewed.get(id);
          expected.set(file.path, { file, keep: review.reviewed.get(keepId) });
        }
        let retainedCache;
        function retainedPaths() {
          const revision = getSongsRevision?.();
          if (revision !== undefined && retainedCache?.revision === revision) return retainedCache;
          const names = new Set(getSongs().map(song => song.filePath).filter(Boolean));
          const paths = [...names];
          return retainedCache = { revision, names, paths, keys: new Set(paths.map(fileKey)),
            newPaths: paths.some(name => !review.scannedPaths.has(name)) };
        }
        for (const path of trashCandidates) {
          const { file, keep } = expected.get(path);
          if (file.shared) { skippedShared++; continue; }
          try {
            const [removedNow, keptNow] = await Promise.all([file.path, keep.path].map((name) => fs.promises.stat(name, { bigint: true })));
            if (fileStamp(removedNow) !== file.stamp || fileStamp(keptNow) !== keep.stamp) throw stale();
            const retained = retainedPaths();
            if (retained.newPaths || retained.keys.has(fileKey(path)) ||
                await hasRetainedAlias(retained.paths, path, removedNow)) { skippedShared++; continue; }
            const moved = await withTrashReservation(path, fileName => shell.trashItem(fileName), () => {
              const current = retainedPaths();
              if (current !== retained && current.paths.some(name => !retained.names.has(name))) return false;
              if (review.unavailablePaths.some(name => fs.existsSync(name))) return false;
              return fileStamp(fs.statSync(file.path,{bigint:true})) === file.stamp && fileStamp(fs.statSync(keep.path,{bigint:true})) === keep.stamp;
            });
            if (moved) trashed += 1; else skippedShared++;
          } catch { trashFailed += 1; }
        }
      }
      return { ok: true, removedCount: removed.length, trashed, trashFailed,
        skippedShared: payload?.moveToTrash === true ? skippedShared : 0, merges, songs: listSongsShaped() };
    } catch (error) {
      console.log("[localitfy duplicate merge error]", error?.message || error);
      return { ok: false, message: error?.message || "Could not merge duplicates. Nothing was changed." };
    } finally { merging = false; }
  });
}

module.exports = { registerDuplicateIpc, removableFiles };
