import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
require("../../electron/runtime/yt-dlp.cjs").ensureYtDlpBinary = async () => assert.fail("import recovery must not access the network");
const downloader = require("../../electron/downloader.cjs");
const { createDownloadJobStore } = require("../../electron/download-jobs.cjs");
const { finalizeDownloadImport, matchSpotifyTrackForFile } = require("../../electron/runtime/download-imports.cjs");

test("import failure retains saved audio and a later committed import clears its recovery state", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-import-completion-"));
  try {
    const url = "https://www.youtube.com/watch?v=abcdefghijk";
    const store = createDownloadJobStore(directory);
    const job = store.prepare({ source: "youtube", url, folder: directory });
    const filePath = path.join(directory, "track.mp3");
    fs.writeFileSync(filePath, "saved audio");
    const stat = fs.statSync(filePath);
    store.update(job.id, { status: "importing", result: { ok: true, url, filePath, filename: "track.mp3" }, sizeBytes: stat.size, mtimeMs: stat.mtimeMs });
    downloader.initDownloader({ userDataPath: directory });
    const saved = await downloader.downloadAudioUrls([url], directory, () => {});
    const events = [];
    const event = { sender: { isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) } };
    const failure = finalizeDownloadImport(event, saved.downloads, [], "database locked");
    assert.equal(failure[0].ok, false);
    assert.equal(failure[0].status, "interrupted");
    assert.equal(failure[0].recoveryId, job.id);
    assert.equal(events.at(-1).payload.status, "interrupted");
    assert.equal(fs.readFileSync(filePath, "utf8"), "saved audio");
    const resumed = await downloader.downloadAudioUrls([url], directory, () => {});
    const song = { id: "existing-song", filePath, title: "User's title" };
    finalizeDownloadImport(event, resumed.downloads, [song]);
    const committed = createDownloadJobStore(directory).get(job.id);
    assert.equal(committed.status, "done");
    assert.equal(committed.importPending, false);
    assert.equal(committed.result.librarySongId, song.id);
    assert.equal(events.at(-1).payload.importedToLibrary, true);
    assert.equal(events.at(-1).payload.filePath, filePath);
    assert.equal(song.title, "User's title");
    assert.equal(fs.readdirSync(directory).filter(name => name.endsWith(".mp3")).length, 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("completion notification failure does not change a successful result", () => {
  const item = { ok: true, url: "https://www.youtube.com/watch?v=abcdefghijk", filePath: "/music/track.mp3" };
  const results = [item];
  assert.equal(finalizeDownloadImport({ sender: { isDestroyed: () => false, send: () => { throw new Error("window closed"); } } }, results, []), results);
  assert.equal(item.ok, true);
});

test("filename metadata fallback needs a full title and refuses ambiguous recordings", () => {
  const kickBack = { id: "kick-back", title: "KICK BACK", artist: "Kenshi Yonezu" };
  const lemonade = { id: "lemonade", title: "Lemonade", artist: "Kenshi Yonezu" };
  const other = { id: "intro-other", title: "Intro", artist: "Someone Else" };
  const intro = { id: "intro", title: "Intro", artist: "Kenshi Yonezu" };
  assert.equal(matchSpotifyTrackForFile("/music/Kenshi Yonezu - KICK BACK.mp3", [lemonade, kickBack]), kickBack);
  assert.equal(matchSpotifyTrackForFile("/music/KICK BACK.mp3", [kickBack]), kickBack);
  assert.equal(matchSpotifyTrackForFile("/music/Kenshi Yonezu unreleased mix.mp3", [kickBack, lemonade]), null,
    "an artist match alone must not overwrite a local file's metadata");
  assert.equal(matchSpotifyTrackForFile("/music/Kenshi Yonezu - KICK BACK.mp3", [kickBack, kickBack]), kickBack,
    "duplicate references to one recording must not become ambiguous");
  assert.equal(matchSpotifyTrackForFile("/music/Kenshi Yonezu - KICK BACK.mp3", [kickBack, { ...kickBack, id: "another-id" }]), null,
    "distinct recordings with identical labels remain ambiguous");
  assert.equal(matchSpotifyTrackForFile("/music/Intro.mp3", [intro, other]), null,
    "an ambiguous title cannot select an arbitrary artist");
  assert.equal(matchSpotifyTrackForFile("/music/Kenshi Yonezu - Intro.mp3", [intro, other]), intro);
  assert.equal(matchSpotifyTrackForFile("/music/Backtrack demo.mp3", [{ title: "Back", artist: "demo" }]), null,
    "substring-only title matches are not recording identities");
});

test("Spotify batch preserves a path imported during metadata work and reports only committed IDs", async () => {
  const race = "/synthetic/race.flac", added = "/synthetic/new.flac", failed = "/synthetic/failure.flac";
  const tracks = [{id:"race-track",artist:"Original"}, {id:"new-track",artist:"New"}, {id:"missing-track"}];
  const results = [
    {ok:true,filePath:race,spotifyTrackId:"race-track"},
    {ok:true,filePath:added,spotifyTrackId:"new-track"},
    {ok:true,filePath:added,spotifyTrackId:"new-track"},
    {ok:true,filePath:failed,spotifyTrackId:"missing-track"}
  ];
  const previous = {id:"existing-other-id",filePath:race,title:"Edited title",artist:"Edited artist",coverPath:"/custom.jpg",coverSource:"custom",liked:true,playCount:19};
  const newSong = {id:"new-id",filePath:added,title:"New song",artist:"New",coverPath:"/derived.jpg",coverSource:"embedded",duration:140,sourceTrackId:"new-track"};
  const originalBatch = downloader.downloadSpotifyBatch;
  const modulePath = require.resolve("../../electron/ipc/downloads.cjs");
  const originalModule = require.cache[modulePath];
  downloader.downloadSpotifyBatch = async () => ({downloads:results});
  delete require.cache[modulePath];
  try {
    const {registerDownloadsIpc} = require(modulePath);
    const handlers = new Map(), rows = [], prepared = [], attempted = [];
    registerDownloadsIpc({handle:(name, handler) => handlers.set(name, handler)}, {
      getDownloadDirectory:()=>"/synthetic",getPixelArtFiles:()=>[],getSongs:()=>rows.slice(),
      fileExists:()=>true,isAudioFile:()=>true,
      makeSongFromFileWithExactSpotifyTrack:async filePath => {
        prepared.push(filePath);
        // Force a completed import/edit into the window between the initial read and commit.
        if (filePath === race) {
          await Promise.resolve();
          rows.push({...previous});
          return {id:"stale-id",filePath:race,artist:"Original",title:"Original"};
        }
        return filePath === added ? {...newSong} : {id:"uncommitted",filePath:failed,artist:"Unknown"};
      },
      insertSongs:items => {
        attempted.push(...items.map(item=>item.filePath));
        rows.push(...items.filter(item=>item.filePath===added)); // Simulate a skipped/invalid database row.
        return 1;
      },
      patchSong:()=>assert.fail("No blanket metadata overwrites after insert"),
      listSongsShaped:()=>rows.slice(),clearFileInfoCache:()=>{}
    });
    const batch = await handlers.get("spotify-download-batch")({}, {tracks,options:{autoAdd:true}});
    assert.deepEqual(prepared,[race,added,failed],"duplicate files do not trigger repeated metadata work");
    assert.deepEqual(attempted,[added,failed],"only paths still new at commit may be inserted");
    assert.deepEqual(rows,[previous,newSong],"manual edits, listening counters and newly inserted metadata remain intact");
    assert.equal(batch.changedCount,1);
    assert.deepEqual(batch.spotifyImportedSongIds,[previous.id,newSong.id]);
    assert.deepEqual(batch.downloads.map(item=>item.librarySongId),[previous.id,newSong.id,newSong.id,""]);
    assert.equal(batch.downloads[3].ok,false,"do not advertise an uncommitted row as imported");
    assert.equal(batch.downloads[3].status,"interrupted");
  } finally {
    downloader.downloadSpotifyBatch = originalBatch;
    if (originalModule) require.cache[modulePath] = originalModule;
    else delete require.cache[modulePath];
  }
});

test("direct download only commits paths still new and reports skipped inserts as recoverable", async () => {
  const race = "/synthetic/direct-race.flac", added = "/synthetic/direct-new.flac", failed = "/synthetic/direct-skipped.flac";
  const previous = {id:"saved",filePath:race,genre:"User genre",coverPath:"/chosen.jpg",coverSource:"embedded",playCount:10};
  const results = [race, added, failed].map(filePath => ({ok:true,filePath}));
  const oldDownload = downloader.downloadAudioUrls;
  const modulePath = require.resolve("../../electron/ipc/downloads.cjs");
  const previousModule = require.cache[modulePath];
  downloader.downloadAudioUrls = async()=>({ downloads:results });
  delete require.cache[modulePath];
  try {
    const {registerDownloadsIpc} = require(modulePath);
    const handlers = new Map(), rows = [], attempted = [];
    registerDownloadsIpc({handle:(name, handler) => handlers.set(name, handler)},{
      getDownloadDirectory:()=>"/synthetic",getPixelArtFiles:()=>[],getSongs:()=>rows.slice(),fileExists:()=>true,isAudioFile:()=>true,
      makeSongFromFile:async filePath=>{
        if (filePath === race) { await Promise.resolve(); rows.push({...previous}); }
        return {id:"import-"+filePath,filePath,genre:"Stale genre",coverPath:"/fallback.jpg"};
      },
      insertSongs:items=>{
        attempted.push(...items.map(song=>song.filePath));
        rows.push(...items.filter(song=>song.filePath===added));
        return 1;
      },
      importNewAudioFilesFromDirectory:async()=>({changedCount:0}),clearFileInfoCache:()=>{},listSongsShaped:()=>rows.slice()
    });
    const result = await handlers.get("download:audio")({}, {urls:["fixture"],options:{autoAdd:true}});
    assert.deepEqual(attempted,[added,failed]);
    assert.deepEqual(rows[0],previous);
    assert.equal(result.changedCount,1);
    assert.equal(result.downloads[0].librarySongId,previous.id);
    assert.equal(result.downloads[1].importedToLibrary,true);
    assert.equal(result.downloads[2].ok,false);
    assert.equal(result.downloads[2].status,"interrupted");
  } finally {
    downloader.downloadAudioUrls = oldDownload;
    if (previousModule) require.cache[modulePath] = previousModule; else delete require.cache[modulePath];
  }
});

test("watched-folder import counts only newly committed files after asynchronous metadata reads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"localtify-folder-commit-"));
  const race = path.join(dir,"race.flac"), fresh = path.join(dir,"new.flac"), gone = path.join(dir,"gone.flac");
  try {
    for (const filePath of [race,fresh,gone]) fs.writeFileSync(filePath,"fixture");
    const previous={id:"already imported",filePath:race,coverPath:"/chosen.jpg",coverSource:"embedded",genre:"Edited genre"};
    const rows=[], attempts=[];
    const fileInfo = new Map([[gone,true]]);
    let reads=0;
    const {createLibraryImportRuntime} = require("../../electron/runtime/library-import.cjs");
    const runtime = createLibraryImportRuntime({
      getSongs:()=>{
        if (++reads===2) { rows.push({...previous}); fs.unlinkSync(gone); }
        return rows.slice();
      },
      getPixelArtFiles:()=>[],isDownloadFileInProgress:()=>false,fileExists:file=>fileInfo.get(file) ?? fs.existsSync(file),
      getSong:id=>rows.find(row=>row.id===id),clearFileInfoCache:()=>fileInfo.clear(),
      insertSongs:items=>{attempts.push(...items);rows.push(...items);return items.length;}
    });
    const result = await runtime.importNewAudioFiles([race,fresh,gone]);
    assert.deepEqual(attempts.map(song=>song.filePath),[fresh]);
    assert.deepEqual(rows[0],previous);
    assert.deepEqual(result,{changedCount:1,importedCount:1,files:[fresh]});
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test("a vanished Spotify auto-add output stays recoverable without claiming a stale library row", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-spotify-vanished-"));
  const modulePath = require.resolve("../../electron/ipc/downloads.cjs");
  const originalModule = require.cache[modulePath], originalBatch = downloader.downloadSpotifyBatch;
  try {
    const track = { id: "a".repeat(22), title: "Fixture" }, filePath = path.join(directory, "vanished.flac");
    const store = createDownloadJobStore(directory);
    const job = store.prepare({ source:"spotify", url:"https://open.spotify.com/track/" + track.id, track, folder:directory });
    const result = { ok:true, source:"spotify", spotifyTrackId:track.id, filePath, recoveryId:job.id };
    store.update(job.id, { status:"importing", importPending:true, result });
    downloader.initDownloader({ userDataPath:directory });
    downloader.downloadSpotifyBatch = async () => ({ downloads:[result] });
    delete require.cache[modulePath];
    const handlers = new Map(), events = [];
    require(modulePath).registerDownloadsIpc({handle:(name, handler) => handlers.set(name,handler)}, {
      getDownloadDirectory:() => directory, fileExists:() => false, isAudioFile:() => true,
      listSongsShaped:() => [{ id:"obsolete", filePath, fileExists:false }]
    });
    const event = { sender:{ isDestroyed:() => false, send:(channel, payload) => events.push({channel,payload}) } };
    const batch = await handlers.get("spotify-download-batch")(event, { tracks:[track], options:{autoAdd:true} });
    const after = createDownloadJobStore(directory).get(job.id);
    assert.equal(after.status,"interrupted");
    assert.equal(after.importPending,true);
    assert.equal(after.result.importedToLibrary,false);
    assert.equal(batch.downloads[0].ok,false);
    assert.equal(batch.downloads[0].status,"interrupted");
    assert.equal(batch.downloads[0].importedToLibrary,false);
    assert.deepEqual(events.map(({channel,payload}) => [channel,payload.status,payload.importedToLibrary]), [["download:progress","interrupted",false]]);
  } finally {
    downloader.downloadSpotifyBatch = originalBatch;
    if (originalModule) require.cache[modulePath] = originalModule; else delete require.cache[modulePath];
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
