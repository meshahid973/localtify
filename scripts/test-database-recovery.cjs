const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const dbModulePath = path.join(root, "electron", "db.cjs");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-phase3-db-"));
const dbPath = path.join(tempDir, "localtify.sqlite");

function runStage(label, source, args = []) {
  const result = spawnSync(process.execPath, ["-e", source, ...args], {
    cwd: root,
    encoding: "utf8",
    env: process.env
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return String(result.stdout || "").trim();
}

try {
  runStage("seed legacy database", `
    const Database = require("better-sqlite3");
    const target = process.argv[1];
    const db = new Database(target);
    db.exec(\`
      CREATE TABLE songs (
        id TEXT PRIMARY KEY,
        title TEXT,
        artist TEXT,
        filePath TEXT UNIQUE NOT NULL
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schemaVersion', '1');
    \`);
    db.prepare("INSERT INTO songs (id, title, artist, filePath) VALUES (?, ?, ?, ?)")
      .run("legacy-song", "legacy title", "legacy artist", "C:/Music/legacy.mp3");
    db.prepare("INSERT INTO songs VALUES (?, ?, ?, ?)").run("mixed", "Existing references", "test", "mixed.flac");
    require("./electron/db/play-events.cjs").createPlayEventsTable(db);
    require("./electron/db/song-analysis.cjs").createSongAnalysisTable(db);
    require("./electron/db/lyrics-selections.cjs").createLyricsSelectionsTable(db);
    db.exec("INSERT INTO play_events (id,sessionId,songId,startedAt,updatedAt,msListened) VALUES ('kept','s','mixed',2,3,1)");
    db.exec("INSERT INTO song_analysis (songId,analyzerVersion,modelId,filePath,fileSize,fileMtime,status,analyzedAt) VALUES ('mixed',1,'fixture','mixed.flac',123,456,'failed',4)");
    db.exec("INSERT INTO lyrics_selections (songId,offsetMs) VALUES ('mixed',99)");
    db.close();
  `, [dbPath]);

  const migrationOutput = runStage("migrate and backup", `
    const db = require(process.argv[2]);
    const connection = db.initDatabase(process.argv[1]);
    const assert = require("node:assert/strict");
    for (const table of ["play_events", "song_analysis", "lyrics_selections"]) {
      assert.equal(connection.pragma("foreign_key_list(" + table + ")")[0].table, "songs");
      assert.equal(connection.prepare("SELECT count(*) AS n FROM " + table + " WHERE songId = ?").get("mixed").n, 1);
    }
    assert.equal(connection.pragma("foreign_keys", { simple: true }), 1);
    db.saveLyricsOffset("mixed", 111);
    assert.equal(db.getLyricsSelection("mixed").offsetMs, 111);
    assert.deepEqual(connection.pragma("foreign_key_check"), []);
    db.deleteSong("mixed");
    for (const table of ["play_events", "song_analysis", "lyrics_selections"]) {
      assert.equal(connection.prepare("SELECT count(*) AS n FROM " + table + " WHERE songId = ?").get("mixed").n, 0);
    }
    assert.equal(connection.prepare("SELECT COUNT(*) AS n FROM pragma_index_list('songs') i WHERE [unique] AND EXISTS (SELECT 1 FROM pragma_index_info(i.name) WHERE name = 'filePath')").get().n, 1);
    db.insertSongs([{id:"ignored-new-id",filePath:"C:/Music/legacy.mp3",disc:2,track:3,year:"2003",albumArtist:"Tagged artist"}]);
    db.insertSongs([{id:"missing-tags",filePath:"C:/Music/legacy.mp3"}]);
    const status = db.getDatabaseStatus();
    if (status.schemaVersion !== status.expectedSchemaVersion) throw new Error("schema migration did not reach current version");
    const song = db.getSongs().find((item) => item.id === "legacy-song");
    if (!song || song.title !== "legacy title") throw new Error("legacy song was not preserved");
    if (song.genre !== "") throw new Error("legacy song genre default is invalid");
    db.patchSong("legacy-song", { genre: "Synthpop" });
    if (db.getSongs().find((item) => item.id === "legacy-song")?.genre !== "Synthpop") throw new Error("genre metadata was not persisted");
    db.saveSettings({ phase3Recovery: "before-backup" });
    const now = Date.now();
    const event = { id: "listen-1", sessionId: "session-1", songId: "legacy-song", startedAt: now - 10_000,
      updatedAt: now - 5000, endedAt: null, msListened: 4000, outcome: "active", contextType: "library", contextId: null };
    if (!db.recordPlayEvent(event) || !db.recordPlayEvent(event)) throw new Error("idempotent event checkpoint failed");
    if (db.recordPlayEvent({ ...event, songId: "missing-song" })) throw new Error("missing song event accepted");
    if (db.recordPlayEvent({ ...event, sessionId: "changed-session" })) throw new Error("event identity changed");
    if (db.recordPlayEvent({ ...event, updatedAt: now - 6000, msListened: 3000 })) throw new Error("stale checkpoint accepted");
    if (!db.recordPlayEvent({ ...event, updatedAt: now, endedAt: now, outcome: "ended", msListened: 8000 })) throw new Error("final event failed");
    if (db.recordPlayEvent(event)) throw new Error("final event reopened");
    if (JSON.stringify(db.getListeningCounts()) !== JSON.stringify([["legacy-song", 1, 0]])) throw new Error("listening counts are wrong");
    const summary = db.getListeningSummary({ days: 7 });
    if (summary.totalMs !== 8000 || summary.sessions !== 1 || summary.byDay.reduce((sum, day) => sum + day.ms, 0) !== 8000) throw new Error("recorded listening aggregation changed checkpoint totals");
    if (summary.comparison.totalMs !== 0 || summary.comparison.changePercent !== null) throw new Error("empty listening comparison fabricated a baseline");
    const rules = { match: "all", rules: [{ field: "liked", op: "is", value: "" }], sort: "random", limit: 50 };
    db.savePlaylists([{ id: "smart", name: "Smart", songIds: ["legacy-song"], createdAt: now, rules },
      { id: "plain", name: "Plain", songIds: [], createdAt: now }]);
    const saved = db.getPlaylists();
    for (const invalid of [null, {}, [null], [{ id: "smart", name: "Broken", songIds: null }], [{ id: "smart", name: "Broken", songIds: [], rules: {match: "all", rules: [], sort: "unknown", limit: null} }]]) {
      let rejected = false;
      try { db.savePlaylists(invalid); } catch (error) { rejected = error instanceof TypeError; }
      if (!rejected || JSON.stringify(db.getPlaylists()) !== JSON.stringify(saved)) throw new Error("Malformed playlist snapshot modified the library");
    }
    if (JSON.stringify(saved.find((item) => item.id === "smart")?.rules) !== JSON.stringify(rules)) throw new Error("smart playlist rules were not persisted");
    if ("rules" in saved.find((item) => item.id === "plain")) throw new Error("malformed playlist rules were persisted");
    const migrationPlaylist = { id: "migration-only", name: "Legacy migration", songIds: ["legacy-song"], createdAt: now };
    const migrated = db.savePlaylists([...saved, migrationPlaylist], saved, true);
    if (!db.getSettings().playlistMigrationCompleted || !migrated.some(item => item.id === migrationPlaylist.id)) throw new Error("Playlist migration did not commit atomically");
    db.savePlaylists(saved, migrated);
    db.savePlaylists([...saved, migrationPlaylist], saved, true);
    if (db.getPlaylists().some(item => item.id === migrationPlaylist.id)) throw new Error("Completed migration resurrected a deleted playlist");
    let conflict = false;
    try { db.savePlaylists([], migrated); } catch (error) { conflict = /conflict/i.test(error.message); }
    if (!conflict || JSON.stringify(db.getPlaylists()) !== JSON.stringify(saved)) throw new Error("Stale playlist write modified database");
    const vector = new Float32Array(512); vector[0] = 1;
    const analysis = { songId: "legacy-song", filePath: "C:/Music/legacy.mp3", fileSize: 1234, fileMtime: 5678, vector, rms: 0.2 };
    if (!db.saveSongAnalysis(analysis)) throw new Error("analysis not persisted");
    if (db.saveSongAnalysis({ ...analysis, vector: new Float32Array(4) })) throw new Error("invalid embedding persisted");
    const Database = require("better-sqlite3");
    const inspect = new Database(process.argv[1]);
    inspect.exec("CREATE TABLE patch_audit (n INTEGER); CREATE TRIGGER audit_song_patch AFTER UPDATE ON songs BEGIN INSERT INTO patch_audit VALUES (1); END;");
    db.patchSong("legacy-song", { genre: "Synthpop" });
    if (inspect.prepare("SELECT COUNT(*) AS n FROM patch_audit").get().n !== 0) throw new Error("Unchanged song patch wrote SQLite");
    db.patchSong("legacy-song", { playbackPosition: 12 });
    db.patchSong("legacy-song", { playbackPosition: 12 });
    if (inspect.prepare("SELECT COUNT(*) AS n FROM patch_audit").get().n !== 1) throw new Error("Song patch did not suppress duplicate writes");
    db.patchSong("legacy-song", { playbackPosition: 0 });
    inspect.exec("DROP TRIGGER audit_song_patch; DROP TABLE patch_audit;");
    const datePlan = inspect.prepare("EXPLAIN QUERY PLAN SELECT * FROM songs ORDER BY dateAdded DESC").all().map(row => row.detail).join(" ");
    if (!datePlan.includes("idx_songs_dateAdded") || datePlan.includes("TEMP B-TREE")) throw new Error("Song listing uses an avoidable sort: " + datePlan);
    const membershipPlan = inspect.prepare("EXPLAIN QUERY PLAN SELECT playlistId, songId FROM playlist_songs ORDER BY playlistId ASC, position ASC, addedAt ASC").all().map(row => row.detail).join(" ");
    if (!membershipPlan.includes("COVERING INDEX idx_playlist_songs_order_cover") || membershipPlan.includes("TEMP B-TREE")) throw new Error("Playlist membership read requires an unnecessary sort: " + membershipPlan);
    if (inspect.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_playlist_songs_playlistId'").get()) throw new Error("Obsolete playlist index retained");
    inspect.prepare("UPDATE playlists SET rules = ? WHERE id = ?").run("legacy-invalid-rules","plain");
    const legacyRules = db.getPlaylists();
    if ("rules" in legacyRules.find(item=>item.id==="plain") || legacyRules.length !== saved.length) throw new Error("Unsupported legacy rules broke playlist loading");
    db.savePlaylists(legacyRules.map(item=>item.id==="plain"?{...item,name:"Legacy cached"}:item),legacyRules);
    if(inspect.prepare("SELECT rules FROM playlists WHERE id=?").get("plain").rules!=="legacy-invalid-rules") throw new Error("Legacy rule payload was discarded");
    let stripped = false;
    try { db.savePlaylists(db.getPlaylists().map(item=>item.id==="smart"?{...item,rules:undefined}:item)); }
    catch(error) { stripped = /Cannot remove smart playlist rules/.test(error.message); }
    if (!stripped || JSON.stringify(db.getPlaylists().find(item=>item.id==="smart").rules)!==JSON.stringify(rules)) throw new Error("Smart rules were lost by a legacy write");
    inspect.prepare("UPDATE playlist_songs SET addedAt = 1234 WHERE playlistId = ? AND songId = ?").run("smart","legacy-song");
    db.savePlaylists(saved.map(item => item.id === "plain" ? {...item,name:"Renamed"} : item));
    if(inspect.prepare("SELECT addedAt FROM playlist_songs WHERE playlistId=? AND songId=?").get("smart","legacy-song")?.addedAt!==1234) throw new Error("Unchanged membership was rewritten");
    db.savePlaylists(db.getPlaylists().filter(item=>item.id!=="plain"));
    if(inspect.prepare("SELECT COUNT(*) AS n FROM playlists WHERE id=?").get("plain").n!==0) throw new Error("Removed playlist retained");
    inspect.prepare("INSERT INTO daily_mixes (day, edition, fingerprint, result, generatedAt) VALUES (?, ?, ?, ?, ?)").run("2026-10-16", 0, "fixture", "{}", now);
    const reader = new Database(process.argv[1], {readonly:true});
    reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM songs").get();
    db.saveSettings({ phase3Wal: "visible-after-reader" });
    const backupPath = db.backupDatabase("phase3-restore-test");
    reader.exec("ROLLBACK"); reader.close();
    if (inspect.prepare("SELECT COUNT(*) AS n FROM play_events").get().n !== 1) throw new Error("duplicate events persisted");
    inspect.close();
    console.log(JSON.stringify({ backupPath, schemaVersion: status.schemaVersion }));
  `, [dbPath, dbModulePath]);

  const migrationLine = migrationOutput.split(/\r?\n/).filter(Boolean).at(-1);
  const migration = JSON.parse(migrationLine);
  if (!migration.backupPath || !fs.existsSync(migration.backupPath)) {
    throw new Error("verified backup was not created");
  }

  runStage("mutate live database", `
    const db = require(process.argv[2]);
    db.initDatabase(process.argv[1]);
    db.patchSong("legacy-song", { title: "mutated after backup" });
    db.saveSettings({ phase3Recovery: "mutated" });
  `, [dbPath, dbModulePath]);

  for (const suffix of ["-wal", "-shm"]) {
    try { fs.rmSync(dbPath + suffix, { force: true }); } catch { }
  }
  fs.copyFileSync(migration.backupPath, dbPath);

  runStage("verify restored backup", `
    const db = require(process.argv[2]);
    db.initDatabase(process.argv[1]);
    const song = db.getSongs().find((item) => item.id === "legacy-song");
    if (!song || song.title !== "legacy title") throw new Error("backup restore did not restore song data");
    const assert = require("node:assert/strict");
    assert.deepEqual([song.albumArtist, song.disc, song.track, song.year], ["Tagged artist", 2, 3, "2003"]);
    if (song.genre !== "Synthpop") throw new Error("backup restore did not restore genre metadata");
    const settings = db.getSettings();
    if (settings.phase3Wal !== "visible-after-reader") throw new Error("Manual snapshot omitted committed WAL data");
    if (settings.phase3Recovery !== "before-backup") throw new Error("backup restore did not restore settings");
    const status = db.getDatabaseStatus();
    if (status.schemaVersion !== status.expectedSchemaVersion) throw new Error("restored database schema is invalid");
    const Database = require("better-sqlite3");
    const inspect = new Database(process.argv[1]);
    if(inspect.prepare("SELECT addedAt FROM playlist_songs WHERE playlistId=? AND songId=?").get("smart","legacy-song")?.addedAt!==1234) throw new Error("Playlist membership not restored");
    const event = inspect.prepare("SELECT * FROM play_events WHERE id = ?").get("listen-1");
    if (event?.msListened !== 8000 || event.outcome !== "ended") throw new Error("history backup/restore failed");
    const analysis = inspect.prepare("SELECT * FROM song_analysis WHERE songId = ?").get("legacy-song");
    if (analysis?.vector?.length !== 2048 || analysis.rms !== 0.2) throw new Error("analysis backup/restore failed");
    if (inspect.prepare("SELECT fingerprint FROM daily_mixes WHERE day = ?").get("2026-10-16")?.fingerprint !== "fixture") throw new Error("daily mixes backup/restore failed");
    db.clearListeningHistory();
    if (db.recordPlayEvent(event)) throw new Error("cleared session resurrected history");
    db.saveSettings({ listeningHistoryEnabled: false });
    const future = Date.now() + 10;
    if (db.recordPlayEvent({ ...event, id: "disabled-history", startedAt: future, updatedAt: future, endedAt: null, outcome: "active", msListened: 0 })) throw new Error("history recorded while disabled");
    db.saveSettings({ listeningHistoryEnabled: true });
    if (!db.recordPlayEvent({ ...event, id: "after-clear", startedAt: future, updatedAt: future, endedAt: null, outcome: "active", msListened: 0 })) throw new Error("new session did not record after clear");
    db.deleteSong("legacy-song");
    if (inspect.prepare("SELECT COUNT(*) AS n FROM song_analysis").get().n !== 0) throw new Error("deleted song analysis retained");
    if (inspect.prepare("SELECT COUNT(*) AS n FROM play_events").get().n !== 0) throw new Error("deleted song history retained");
    db.insertSongs([{ id: "clear-song", filePath: "C:/Music/clear.mp3", title: "clear test" }]);
    const now = Date.now() + 10;
    const checkpoint = { id: "listen-clear", sessionId: "session", songId: "clear-song", startedAt: now,
      updatedAt: now, endedAt: null, msListened: 0, outcome: "active", contextType: "library", contextId: null };
    if (!db.recordPlayEvent(checkpoint)) throw new Error("clear fixture not recorded");
    db.clearLibrary();
    if (inspect.prepare("SELECT COUNT(*) AS n FROM play_events").get().n !== 0) throw new Error("cleared library history retained");
    if (inspect.prepare("SELECT COUNT(*) AS n FROM daily_mixes").get().n !== 0) throw new Error("cleared library mixes retained");
    if (db.recordPlayEvent(checkpoint)) throw new Error("late checkpoint recreated cleared history");
    inspect.close();
  `, [dbPath, dbModulePath]);

  runStage("healthy startup and foreign-version guard", `
    const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
    const Database = require("better-sqlite3"), library = require(process.argv[2]);
    const target = process.argv[1];
    const connection = library.initDatabase(target);
    library.insertSongs([{id:"fixture",filePath:"healthy.flac"}]);
    connection.exec("UPDATE songs SET duration = -1 WHERE id='fixture'");
    const stamp = connection.prepare("SELECT migratedAt FROM database_version").get().migratedAt;
    const before = library.getSongsRevision();
    const external = new Database(target);
    external.prepare("UPDATE songs SET artist=? WHERE id='fixture'").run("changed elsewhere");
    assert.notEqual(library.getSongsRevision(), before);
    external.close();
    connection.close();
    const reopened = library.initDatabase(target);
    assert.equal(reopened.prepare("SELECT duration FROM songs WHERE id='fixture'").get().duration, -1);
    assert.equal(reopened.prepare("SELECT migratedAt FROM database_version").get().migratedAt, stamp);
    assert.equal(library.getDatabaseStatus().lastMigration.migrated, false);
    library.repairDatabaseNow();
    assert.equal(reopened.prepare("SELECT duration FROM songs WHERE id='fixture'").get().duration, 0);
    reopened.pragma("journal_mode = DELETE");
    reopened.prepare("UPDATE schema_meta SET value='999' WHERE key='schemaVersion'").run();
    reopened.close();
    const original = fs.readFileSync(target), oldFiles = fs.readdirSync(path.dirname(target)).sort();
    assert.throws(() => library.initDatabase(target), /newer Localtify/);
    assert.deepEqual(fs.readFileSync(target), original);
    assert.deepEqual(fs.readdirSync(path.dirname(target)).sort(), oldFiles);
  `, [path.join(tempDir,"healthy.sqlite"), dbModulePath]);

  runStage("ambiguous legacy rows roll back without loss", `
    const fs = require("node:fs"), path = require("node:path"), Database = require("better-sqlite3"), assert = require("node:assert/strict");
    const target = process.argv[1], seed = new Database(target);
    seed.exec("CREATE TABLE songs(id TEXT PRIMARY KEY, path TEXT); INSERT INTO songs VALUES ('a','song.flac'),('b',' song.flac ');");
    seed.exec("CREATE TABLE history(song TEXT REFERENCES songs(id) ON DELETE CASCADE); INSERT INTO history VALUES ('a'),('b');");
    seed.close();
    assert.throws(() => require(process.argv[2]).initDatabase(target), /UNIQUE/);
    const backup = fs.readdirSync(path.dirname(target)).find(name => name.startsWith(path.basename(target) + ".backup-"));
    assert.ok(backup);
    for (const file of [target, path.join(path.dirname(target), backup)]) {
      const check = new Database(file, {readonly:true});
      assert.deepEqual(check.prepare("SELECT id FROM songs ORDER BY id").pluck().all(), ["a","b"]);
      assert.equal(check.prepare("SELECT count(*) FROM history").pluck().get(), 2);
      assert.equal(check.pragma("foreign_key_list(history)")[0].table, "songs");
      assert.equal(check.prepare("SELECT COUNT(*) FROM sqlite_schema WHERE name='songs_rebuild'").pluck().get(), 0);
      check.close();
    }
  `, [path.join(tempDir,"rollback.sqlite"), dbModulePath]);

  runStage("repair previously retargeted child and preserve legacy path uniqueness", `
    const library = require(process.argv[2]), assert = require("node:assert/strict"), Database = require("better-sqlite3");
    const target = process.argv[1], legacy = new Database(target);
    legacy.pragma("foreign_keys=OFF");
    legacy.exec("CREATE TABLE songs(id TEXT PRIMARY KEY, filePath TEXT NOT NULL, dateAdded TEXT NOT NULL); CREATE UNIQUE INDEX idx_songs_filePath ON songs(filePath); INSERT INTO songs VALUES ('m', 'song.flac','2020-01-01')");
    legacy.exec("CREATE TABLE lyrics_selections(songId TEXT PRIMARY KEY REFERENCES songs_old_123(id) ON DELETE CASCADE, lrclibId INTEGER, lyricsResult TEXT, offsetMs INTEGER NOT NULL DEFAULT 0); INSERT INTO lyrics_selections(songId,offsetMs) VALUES('m',12)");
    legacy.close();
    const fresh = library.initDatabase(target);
    assert.equal(library.getLyricsSelection("m").offsetMs, 12);
    library.saveLyricsOffset("m", 15); assert.equal(library.getLyricsSelection("m").offsetMs, 15);
    assert.equal(fresh.pragma("foreign_key_list(lyrics_selections)")[0].table,"songs");
    assert.throws(() => fresh.prepare("INSERT INTO songs (id,filePath,dateAdded) VALUES ('another','song.flac','2020-02-01')").run(), /UNIQUE/);
    fresh.close();
  `, [path.join(tempDir,"retarget.sqlite"), dbModulePath]);

  runStage("legacy WAL snapshot recovery", `
    const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
    const Database = require("better-sqlite3");
    const appData = process.argv[1], stable = path.join(appData, "localitfy"), legacy = path.join(appData, "localtify");
    fs.mkdirSync(legacy, { recursive: true });
    const paths = {appData, userData: stable};
    const runtime = require("./electron/runtime/user-data.cjs").createUserDataRuntime({ app: {
      getPath: key => paths[key], setPath: (key, value) => {paths[key]=value;} }});
    runtime.configureStableUserDataPath();
    const sourcePath = path.join(legacy, runtime.sqliteFileName), source = new Database(sourcePath);
    source.pragma("journal_mode=WAL"); source.pragma("wal_autocheckpoint=0");
    source.exec("CREATE TABLE songs(id TEXT PRIMARY KEY); INSERT INTO songs VALUES ('one')");
    source.pragma("wal_checkpoint(TRUNCATE)"); source.exec("INSERT INTO songs VALUES ('two')");
    assert.ok(fs.statSync(sourcePath+"-wal").size > 0);
    (async () => {
      const recovery = await runtime.restoreDatabaseFromOldUserDataIfNeeded();
      assert.equal(recovery.restored, true);
      const restored = new Database(recovery.dbPath, {readonly:true});
      assert.deepEqual(restored.prepare("SELECT id FROM songs ORDER BY id").pluck().all(), ["one","two"]);
      assert.equal(restored.pragma("integrity_check",{simple:true}), "ok"); restored.close();
      assert.equal((await runtime.restoreDatabaseFromOldUserDataIfNeeded()).restored, false);
      assert.equal(source.prepare("SELECT count(*) AS n FROM songs").get().n, 2); source.close();
    })().catch(error => { console.error(error); process.exitCode=1; });
  `, [path.join(tempDir,"recovery-app-data")]);

  runStage("retain legacy pairing only for the existing database", `
    const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), assert = require("node:assert/strict");
    const db = require(process.argv[2]);
    const {createSyncServer}=require("./electron/sync/server.cjs");
    const {createDatabaseRepositories}=require("./electron/db/repositories.cjs");
    const sha=value=>crypto.createHash("sha256").update(value).digest("hex");
    (async()=>{
      for (const kind of ["bound","unbound","v22","restored","fresh"]) {
        const folder=path.join(process.argv[1],kind); fs.mkdirSync(folder,{recursive:true});
        const target=path.join(folder,"localitfy.sqlite"), sidecar=path.join(folder,"phone-sync.json");
        const oldId=crypto.randomUUID(), deviceId=crypto.randomUUID(), token=crypto.randomUUID();
        const devices=[{id:deviceId,tokenHash:sha(token),name:"Fixture phone"}];
        fs.writeFileSync(sidecar,JSON.stringify({enabled:true,devices,...((kind==="unbound"||kind==="v22")?{}:{libraryId:oldId})}));
        const body={sequence:1,songs:{a:{playCountDelta:3}}};
        if(kind!=="fresh"){
          const old=db.initDatabase(target);
          db.insertSongs([{id:"a",title:"Fixture",filePath:path.join(folder,"a.mp3"),playCount:2}]); fs.writeFileSync(path.join(folder,"a.mp3"),"fixture");
          db.applyPhoneSyncBatch(deviceId,1,sha(JSON.stringify(body)),()=>{db.patchSong("a",{playCount:5});return {applied:{songs:1,playlists:0,playEvents:0},finishedEvents:[],likes:[]}});
          const previous=kind==="v22"?22:23;
          old.exec("DELETE FROM schema_meta WHERE key='libraryId'; DROP TABLE song_redirects; UPDATE schema_meta SET value="+previous+" WHERE key='schemaVersion'; UPDATE database_version SET version="+previous+"; PRAGMA user_version="+previous+";");
          old.close();
        }
        const connection=db.initDatabase(target,{adoptLegacyPairing:kind!=="restored"});
        const realId=db.getLibraryIdentity();
        assert.equal(realId===oldId,kind==="bound");
        const server=createSyncServer({repositories:createDatabaseRepositories(db),statePath:sidecar,coverPath:()=>""});
        try {
          const port=await server.start(0), url="http://127.0.0.1:"+port;
          const response=await fetch(url+"/v1/changes",{method:"POST",headers:{Authorization:"Bearer "+token},body:JSON.stringify(body)});
          if(kind==="bound"||kind==="unbound"||kind==="v22"){
            assert.equal(response.status,200);
            assert.equal(db.getSong("a").playCount,5,"an acknowledged legacy batch is not replayed twice");
            assert.equal(JSON.parse(fs.readFileSync(sidecar,"utf8")).libraryId, realId);
            assert.equal(db.getLegacyPairingFingerprint(),null);
          }else assert.equal(response.status,401,"a different database never inherits the prior pairing");
        }finally{await server.stop();connection.close();}
      }
    })().catch(error=>{console.error(error);process.exitCode=1});
  `, [path.join(tempDir,"legacy-pairings"), dbModulePath]);

  console.log(`[database-recovery] migration + verified backup restore passed (schema ${migration.schemaVersion})`);
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
