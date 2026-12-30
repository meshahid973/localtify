"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const Database = require("better-sqlite3");
const { listAudioProfiles } = require("./db/duplicate-merge.cjs");
const { MODEL, ANALYZER_VERSION } = require("./analysis/model.cjs");
const { readNormalizedVector } = require("./analysis/similarity.cjs");
const { findDuplicates, fileStamp, recordingKey, reviewKey } = require("./library-duplicates.cjs");

function scan(database) {
  const songs = database.prepare(`SELECT id,title,artist,album,filePath,playCount,liked,dateAdded,
    CASE WHEN duration > 0 THEN duration ELSE durationMs / 1000.0 END AS duration FROM songs`).all();
  const files = new Map();
  const sizes = new Map();
  const linkCounts = new Map();
  const keys = new Map();
  for (const song of songs) {
    try {
      const stat = fs.statSync(song.filePath, { bigint: true });
      const stamp = fileStamp(stat);
      if (!stamp) continue;
      const identity = stat.ino ? `${stat.dev}:${stat.ino}` : fs.realpathSync(song.filePath);
      linkCounts.set(identity, (linkCounts.get(identity) || 0) + 1);
      files.set(song.id, { path: song.filePath, stamp, key: reviewKey(song), identity });
      sizes.set(song.id, Number(stat.size));
      const key = recordingKey(song);
      if (key) {
        if (!keys.has(key)) keys.set(key, []);
        keys.get(key).push(song.id);
      }
    } catch { /* Unavailable files cannot be merged. */ }
  }
  const ids = [...keys.values()].filter((members) => members.length > 1).flat();
  const vectors = new Map();
  if (ids.length) {
    for (const row of listAudioProfiles(database, MODEL.id, ANALYZER_VERSION, ids)) {
      const vector = readNormalizedVector(row.vector);
      if (vector) vectors.set(row.songId, vector);
    }
  }
  const sets = findDuplicates(songs.filter((song) => files.has(song.id)), { vectors, fileSizes: sizes });
  const reviewed = new Map();
  for (const set of sets) for (const group of set.groups) for (const member of group.songs) {
    const file = files.get(member.id);
    reviewed.set(member.id, { path: file.path, stamp: file.stamp, key: file.key,
      shared: linkCounts.get(file.identity) > 1, needsAudio: group.confidence !== "metadata" });
  }
  return { sets, reviewed, scannedPaths: new Set(songs.map(song=>song.filePath)), unavailablePaths: songs.filter(song=>!files.has(song.id)).map(song=>song.filePath), scanned: files.size, analyzed: vectors.size };
}

const database = new Database(workerData.databasePath, { readonly: true, fileMustExist: true });
try { parentPort.postMessage(scan(database)); }
finally { database.close(); parentPort.close(); }
