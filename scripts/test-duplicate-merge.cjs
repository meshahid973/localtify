const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
// SQLite is built against Electron. Keep the fixture in a subprocess so its DB closes before cleanup on Windows.
if (!process.argv.includes("--fixture")) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-duplicates-"));
  try {
    const result = spawnSync(process.execPath, [__filename, "--fixture", root], { encoding: "utf8", env: process.env });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    process.stdout.write(result.stdout);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
} else {
  const root = process.argv.at(-1);
  const db = require("../electron/db.cjs");
  const Database = require("better-sqlite3");
  const databasePath = path.join(root, "library.sqlite");
  db.initDatabase(databasePath);
  const inspect = new Database(databasePath);
  const add = (id, extra = {}) => db.insertSongs([{ id, filePath: path.join(root, `${id}.mp3`), title: "Song", artist: "A", ...extra }]);
  add("keep", { playCount: 3, lastPlayed: "2026-10-01T00:00:00.000Z" });
  add("copy", { liked: true, playCount: 4, lastPlayed: "2026-10-20T00:00:00.000Z" });
  add("copy-2", { playCount: 1 });
  add("other");
  db.savePlaylists([
    { id: "both", name: "Both", songIds: ["other", "copy", "keep"], createdAt: 1 },
    { id: "only-copy", name: "Only copy", songIds: ["copy-2", "other"], createdAt: 2 }]);
  const event = inspect.prepare(`INSERT INTO play_events (id, sessionId, songId, startedAt, updatedAt, endedAt, msListened, outcome)
    VALUES (?, 's', ?, 1, 2, 2, 1, 'ended')`);
  event.run("e1", "copy"); event.run("e2", "copy-2"); event.run("e3", "keep");
  inspect.prepare("INSERT INTO lyrics_selections (songId, lrclibId, lyricsResult, offsetMs) VALUES ('copy', 7, NULL, 250)").run();

  db.writeLikeClock("copy",125); db.writeLikeClock("keep",100);
  assert.deepEqual(db.mergeDuplicateSongs([{ keepId: "keep", removeIds: ["copy", "copy-2"] }]), ["copy", "copy-2"]);
  const kept = inspect.prepare("SELECT liked, playCount, lastPlayed FROM songs WHERE id = 'keep'").get();
  assert.deepEqual(kept, { liked: 1, playCount: 8, lastPlayed: "2026-10-20T00:00:00.000Z" });
  assert.deepEqual(inspect.prepare("SELECT id FROM songs ORDER BY id").all().map((row) => row.id), ["keep", "other"]);
  const playlists = Object.fromEntries(db.getPlaylists().map((item) => [item.id, item.songIds]));
  assert.deepEqual(playlists.both, ["other", "keep"], "a playlist holding both copies keeps one entry");
  assert.deepEqual(playlists["only-copy"], ["keep", "other"], "the kept song takes the removed copy's place");
  assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM play_events WHERE songId = 'keep'").get().n, 3, "history moves instead of cascading away");
  assert.equal(inspect.prepare("SELECT offsetMs FROM lyrics_selections WHERE songId = 'keep'").get().offsetMs, 250);
  assert.equal(db.resolveSongRedirect("copy"),"keep");
  assert.equal(db.readLikeClock("keep"),125);
  assert.equal(db.resolveSongRedirect("copy-2"),"keep");
  assert.throws(() => db.mergeDuplicateSongs([{ keepId: "keep", removeIds: ["other"] }, { keepId: "keep", removeIds: ["gone"] }]), /no longer in the library/);
  assert.ok(inspect.prepare("SELECT 1 FROM songs WHERE id = 'other'").get(), "a failed merge changes nothing");
  assert.equal(db.resolveSongRedirect("other"),null,"redirect creation is rolled back with the merge");
  async function reviewAndMerge() {
    const { registerDuplicateIpc } = require("../electron/ipc/library-duplicates.cjs");
    const handlers = new Map(); const trashed = [];
    const backups = [];
    let duringTrash = () => {}, afterMerge = () => {};
    registerDuplicateIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
      shell: { trashItem: async (file) => { await duringTrash(file); trashed.push(file); } }, getDatabasePath: () => databasePath, getSongs: db.getSongs,
      getAudioProfiles: db.getAudioProfiles, mergeDuplicates: merges => {const result=db.mergeDuplicateSongs(merges); afterMerge(); return result;},
      backupDatabase: (reason) => backups.push(db.backupDatabase(reason)), clearFileInfoCache() {}, listSongsShaped: db.getSongs
    });
    const event = { sender: {} };
    const scan = () => handlers.get("library:find-duplicates")(event);
    const merge = (reviewId, keepId, removeId) => handlers.get("library:merge-duplicates")(event,
      { reviewId, merges: [{ keepId, removeIds: [removeId] }], moveToTrash: true });
    for (const [id, duration] of [["short", 100], ["middle", 103], ["long", 106]]) {
      add(id, { title: "Duplicate review fixture", duration });
      fs.writeFileSync(path.join(root, id + ".mp3"), "synthetic fixture bytes");
    }
    const [first, coalesced] = await Promise.all([scan(), scan()]);
    assert.ok(first.ok, first.message);
    assert.equal(first.reviewId, coalesced.reviewId);
    assert.equal((await merge(first.reviewId, "short", "long")).ok, false);
    const second = await scan();
    assert.equal((await merge(first.reviewId, "short", "middle")).ok, false, "an obsolete review is rejected");
    fs.appendFileSync(path.join(root, "middle.mp3"), "replacement");
    assert.equal((await merge(second.reviewId, "short", "middle")).ok, false, "a changed file is not trashed");
    const third = await scan();
    inspect.prepare("UPDATE songs SET duration = 190 WHERE id = 'middle'").run();
    assert.equal((await merge(third.reviewId, "short", "middle")).ok, false, "changed library evidence is rechecked");
    assert.equal(backups.length, 0); assert.deepEqual(trashed, []);
    inspect.prepare("UPDATE songs SET duration = 103 WHERE id = 'middle'").run();
    const current = await scan();
    duringTrash = file => {
      assert.throws(() => db.insertSongs([{id:"in-flight",title:"New import",filePath:file}]),/cleanup is moving/);
      assert.throws(() => db.relinkSongPaths([{id:"other",oldPath:path.join(root,"other.mp3"),newPath:file}]),/cleanup is moving/);
    };
    const applied = await merge(current.reviewId, "short", "middle");
    assert.ok(applied.ok, applied.message);
    assert.equal(applied.removedCount, 1);
    assert.deepEqual(trashed, [path.join(root, "middle.mp3")]);
    assert.equal(backups.length, 1);
    assert.ok(fs.existsSync(backups[0]));
    assert.ok(inspect.prepare("SELECT 1 FROM songs WHERE id = 'long'").get());

    for (const id of ["new-keep","new-remove"]) {
      fs.writeFileSync(path.join(root,id+".mp3"),"synthetic fixture bytes");
      add(id,{title:"Reimport race fixture",duration:100});
    }
    const reimportReview = await scan();
    afterMerge = () => db.insertSongs([{id:"fresh-import",filePath:path.join(root,"new-remove.mp3"),title:"Fresh import"}]);
    const reimported = await merge(reimportReview.reviewId,"new-keep","new-remove");
    assert.equal(reimported.ok,true);
    assert.equal(reimported.trashed,0,"a newly referenced file stays on disk");
    assert.equal(reimported.skippedShared,1);
    assert.ok(db.getSong("fresh-import"));
    assert.deepEqual(trashed,[path.join(root,"middle.mp3")]);

    // Retarget a retained folder alias between review and cleanup without changing any database row.
    afterMerge = () => {};
    const originalDir = path.join(root, "original-dir"), candidateDir = path.join(root, "candidate-dir");
    const aliasDir = path.join(root, "switchable-alias");
    fs.mkdirSync(originalDir); fs.mkdirSync(candidateDir);
    for (const dir of [originalDir, candidateDir]) fs.writeFileSync(path.join(dir, "song.mp3"), "synthetic alias fixture");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(originalDir, aliasDir, linkType);
    fs.writeFileSync(path.join(root, "alias-keep.mp3"), "synthetic alias fixture");
    add("alias-keep", { title: "Alias race", duration: 100 });
    add("alias-remove", { title: "Alias race", duration: 100, filePath: path.join(candidateDir, "song.mp3") });
    add("retained-alias", { title: "Unrelated", filePath: path.join(aliasDir, "song.mp3") });
    const aliasReview = await scan();
    fs.renameSync(aliasDir, path.join(root, "old-alias"));
    fs.symlinkSync(candidateDir, aliasDir, linkType);
    const aliasResult = await merge(aliasReview.reviewId, "alias-keep", "alias-remove");
    assert.ok(aliasResult.ok, aliasResult.message);
    assert.equal(aliasResult.trashed, 0);
    assert.equal(aliasResult.skippedShared, 1, "do not trash the current target of a retained library path");
    assert.deepEqual(trashed, [path.join(root, "middle.mp3")]);

    // A second merge retargets every historical alias atomically.
    fs.writeFileSync(path.join(root,"survivor.mp3"),"synthetic fixture");
    add("survivor");
    db.mergeDuplicateSongs([{keepId:"survivor",removeIds:["keep"]}]);
    assert.equal(db.resolveSongRedirect("copy"),"survivor");
    assert.equal(db.resolveSongRedirect("copy-2"),"survivor");
    assert.equal(db.resolveSongRedirect("keep"),"survivor");
    db.deleteSong("survivor");
    assert.equal(db.resolveSongRedirect("copy"),null);

  }
  reviewAndMerge().then(() => {
    inspect.close();
    console.log("[duplicate-merge] likes, plays, playlists, history, lyrics, rollback and reviewed file safety passed");
  }).catch((error) => { inspect.close(); console.error(error); process.exitCode = 1; });
}
