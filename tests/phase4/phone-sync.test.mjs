import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { receiptDatabase, receiptRepository } from "../helpers/phone-sync-fixture.mjs";

const require = createRequire(import.meta.url);
const { createSyncServer, isPrivateAddress } = require("../../electron/sync/server.cjs");

function compile(file, dependencies = {}) {
  const output = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  runInNewContext(output, { exports, require: name => { if (!(name in dependencies)) throw Error(name); return dependencies[name]; } });
  return exports;
}
const playlistMerge = compile("src/features/playlists/playlistMerge.ts");
const merge = compile("src/platform/android/syncMerge.ts", { "../../features/playlists/playlistMerge": playlistMerge });
const plain = (value) => JSON.parse(JSON.stringify(value));
const playlist = (id, songIds, name = id) => ({ id, name, songIds, createdAt: 1 });

test("song edits: phone changes are pushed, untouched songs are not", () => {
  const base = new Map([["a", { id: "a", liked: false, title: "A", playCount: 3 }], ["b", { id: "b", liked: true, title: "B", playCount: 1 }]]);
  const phone = [{ id: "a", liked: true, title: "A", playCount: 5, lastPlayed: "2026-11-06T10:00:00Z" }, { id: "b", liked: true, title: "B", playCount: 1 }];
  assert.deepEqual(plain(merge.phoneSongChanges(base, phone)), { a: { liked: true, playCountDelta: 2, lastPlayed: "2026-11-06T10:00:00Z" } });
});

test("song edits: unliking on the phone is pushed and play counts never go down", () => {
  const base = new Map([["a", { id: "a", liked: true, playCount: 9 }]]);
  assert.deepEqual(plain(merge.phoneSongChanges(base, [{ id: "a", liked: false, playCount: 4 }])), { a: { liked: false } });
});

test("song edits: songs that are new since the last sync have nothing to push", () => {
  assert.deepEqual(plain(merge.phoneSongChanges(new Map(), [{ id: "new", liked: true, playCount: 2 }])), {});
});

test("playlists: phone additions and removals merge into the Mac's edited order", () => {
  assert.deepEqual(Array.from(merge.mergeSongIds(["1", "2", "3"], ["3", "1", "2", "4"], ["1", "5", "3"])), ["3", "1", "5", "4"]);
});

test("playlists: a phone addition stays in place when its neighbour was removed on the Mac", () => {
  assert.deepEqual(Array.from(merge.mergeSongIds(["1", "5", "9"], ["1", "5"], ["1", "5", "9", "12"])), ["1", "5", "12"]);
});

test("playlists: a phone-only edit replaces the Mac copy; a Mac-only edit pushes nothing", () => {
  const base = [playlist("p", ["1", "2"])];
  assert.deepEqual(plain(merge.phonePlaylistChanges(base, base, [playlist("p", ["2", "1"], "renamed")])), { put: [playlist("p", ["2", "1"], "renamed")], delete: [] });
  assert.deepEqual(plain(merge.phonePlaylistChanges(base, [playlist("p", ["1"])], base)), { put: [], delete: [] });
});

test("playlists: edits on both sides merge, with the phone's rename winning", () => {
  const result = merge.phonePlaylistChanges([playlist("p", ["1", "2"])], [playlist("p", ["1", "2", "3"], "mac name")], [playlist("p", ["2", "4"], "phone name")]);
  assert.deepEqual(plain(result), { put: [playlist("p", ["2", "4", "3"], "phone name")], delete: [] });
});

test("playlists: deletes win over unchanged copies, edits win over deletes", () => {
  const base = [playlist("gone", ["1"]), playlist("kept", ["1"]), playlist("back", ["1"])];
  const mac = [playlist("gone", ["1"]), playlist("kept", ["1", "2"])];
  const phone = [playlist("back", ["1", "3"]), playlist("fresh", ["9"])];
  assert.deepEqual(plain(merge.phonePlaylistChanges(base, mac, phone)), { put: [playlist("back", ["1", "3"]), playlist("fresh", ["9"])], delete: ["gone"] });
});

test("server: only home-network addresses are answered", () => {
  for (const ip of ["192.168.1.4", "10.0.0.2", "172.20.1.1", "::ffff:192.168.0.9", "127.0.0.1", "fe80::1"]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "::ffff:1.2.3.4", "2001:db8::1"]) assert.equal(isPrivateAddress(ip), false, ip);
});

function fakeLibrary(dir) {
  const audio = path.join(dir, "a.mp3");
  fs.writeFileSync(audio, "audio-bytes");
  const songs = [{ id: "a", title: "A", artist: "X", album: "Y", filePath: audio, liked: false, playCount: 2, lastPlayed: null }];
  let playlists = [playlist("p", ["a"])];
  const events = [];
  return {
    songs,
    events,
    get playlists() { return playlists; },
    repositories: {
      sync: receiptRepository(receiptDatabase()),
      songs: { list: () => songs, get: (id) => songs.find((song) => song.id === id) || null, patch: (id, patch) => Object.assign(songs.find((song) => song.id === id), patch) },
      playlists: { get: () => playlists, save: (next) => { playlists = next; } },
      listening: { record: (event) => { events.push(event); return true; }, counts: () => [["a", 1, 0]] }
    }
  };
}

test("server: pairing, auth, snapshot, file download and applying phone changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-sync-test-"));
  const library = fakeLibrary(dir);
  const changes = [];
  const sync = createSyncServer({ repositories: library.repositories, coverPath: () => "", statePath: path.join(dir, "state.json"), onChanged: (change) => changes.push(change) });
  const port = await sync.start(0);
  const url = (route) => `http://127.0.0.1:${port}${route}`;
  const post = (route, body, token) => fetch(url(route), { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(url("/v1/snapshot"))).status, 401);
    assert.equal((await post("/v1/pair", { code: "000000" })).status, 403, "no pairing window open");
    const { code } = sync.newPairingCode();
    assert.equal((await post("/v1/pair", { code: code === "111111" ? "222222" : "111111" })).status, 403);
    const paired = await (await post("/v1/pair", { code, deviceName: "Pixel" })).json();
    assert.ok(paired.token);
    assert.equal((await post("/v1/pair", { code })).status, 403, "a code works once");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).devices[0].tokenHash.includes(paired.token), false, "token is stored hashed");

    const auth = { Authorization: `Bearer ${paired.token}` };
    const snapshot = await (await fetch(url("/v1/snapshot"), { headers: auth })).json();
    assert.equal(snapshot.songs.length, 1);
    assert.equal(snapshot.songs[0].filePath, undefined, "Mac file paths stay on the Mac");
    assert.equal(snapshot.songs[0].file.size, 11);
    assert.equal(await (await fetch(url("/v1/audio/a"), { headers: auth })).text(), "audio-bytes");

    const event = { id: "e1", sessionId: "s", songId: "a", startedAt: 1, updatedAt: 2, endedAt: 2, msListened: 1, outcome: "ended", contextType: "library", contextId: null };
    const rejected = await post("/v1/changes", {sequence:1,songs:{a:{playCountDelta:3},missing:{liked:true}}}, paired.token);
    assert.equal(rejected.status,400);
    assert.equal(library.songs[0].playCount,2, "the unresolvable batch changed nothing");
    const applied = await (await post("/v1/changes", {
      sequence: 1,
      songs: { a: { liked: true, playCountDelta: 3, title: 7, filePath: "/etc/passwd" } },
      playlists: { put: [playlist("p", ["a", "a"], "edited"), playlist("new", [])], delete: [] },
      playEvents: [event]
    }, paired.token)).json();
    assert.deepEqual(applied.applied, { songs: 1, playlists: 2, playEvents: 1 });
    assert.equal(library.songs[0].liked, true);
    assert.equal(library.songs[0].playCount, 5);
    assert.equal(library.songs[0].title, "A", "invalid field types are ignored");
    assert.equal(library.songs[0].filePath.endsWith("a.mp3"), true, "file paths cannot be changed from the phone");
    assert.deepEqual(library.playlists.map((item) => [item.id, item.name, item.songIds]), [["new", "new", []], ["p", "edited", ["a"]]]);
    assert.equal(library.events.length, 1);
    assert.ok(changes.some((change) => change.songs === 1));
  } finally {
    await sync.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server: too many wrong codes lock pairing until a new code is made", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-sync-test-"));
  const sync = createSyncServer({ repositories: fakeLibrary(dir).repositories, coverPath: () => "", statePath: path.join(dir, "state.json") });
  const port = await sync.start(0);
  const post = (code) => fetch(`http://127.0.0.1:${port}/v1/pair`, { method: "POST", body: JSON.stringify({ code }) });
  try {
    const { code } = sync.newPairingCode();
    const wrong = code === "123456" ? "654321" : "123456";
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await post(wrong)).status, 403);
    assert.equal((await post(code)).status, 429);
  } finally {
    await sync.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server: paired phones can use the Mac's features, only the listed ones, and finished plays get scrobbled", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-sync-test-"));
  const library = fakeLibrary(dir);
  library.repositories.settings = { get: () => ({ lyricsEnabled: true, lastfmApiKey: "secret", theme: "mint" }) };
  const calls = [];
  const scrobbled = [];
  const sync = createSyncServer({
    repositories: library.repositories, coverPath: () => "", statePath: path.join(dir, "state.json"),
    callFeature: async (channel, payload) => { calls.push([channel, payload]); return { status: "synced", lines: [] }; },
    onPlayEvent: (event) => scrobbled.push(event.id)
  });
  const port = await sync.start(0);
  const post = (route, body, token) => fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });
  try {
    assert.equal((await post("/v1/call/lyrics:get", { payload: { id: "a" } })).status, 401, "unpaired phones get nothing");
    const { code } = sync.newPairingCode();
    const { token } = await (await post("/v1/pair", { code })).json();
    assert.deepEqual(await (await post("/v1/call/lyrics:get", { payload: { id: "a" } }, token)).json(), { result: { status: "synced", lines: [] } });
    assert.equal((await post("/v1/call/library:clear", {}, token)).status, 404, "channels outside the list are refused");
    // Artist bios and the scrobbling status come from the Mac; scrobbling accounts are only managed there.
    assert.equal((await post("/v1/call/discover:artist-bio", { payload: { artist: "Gorillaz" } }, token)).status, 200);
    assert.equal((await post("/v1/call/scrobble:status", { payload: null }, token)).status, 200);
    assert.equal((await post("/v1/call/listening:calendar-summary", { payload: { range: "month", offset: 0 } }, token)).status, 200);
    assert.equal((await post("/v1/call/scrobble:disconnect", { payload: "lastfm" }, token)).status, 404);
    assert.deepEqual(calls, [["lyrics:get", { id: "a" }], ["discover:artist-bio", { artist: "Gorillaz" }], ["scrobble:status", null], ["listening:calendar-summary", {range:"month",offset:0}]]);

    const snapshot = await (await fetch(`http://127.0.0.1:${port}/v1/snapshot`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.deepEqual(snapshot.features, { lyricsEnabled: true }, "only feature switches are shared, never keys or other settings");
    // The phone calls the computer a Mac or a PC from this.
    assert.equal(snapshot.platform, process.platform);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/v1/hello`)).json()).platform, process.platform);

    const play = (id, outcome) => ({ id, sessionId: "s", songId: "a", startedAt: 1, updatedAt: 60001, endedAt: outcome === "active" ? null : 60001, msListened: 40000, outcome, contextType: "library", contextId: null });
    await post("/v1/changes", { sequence: 1, playEvents: [play("done", "ended"), play("still-playing", "active")] }, token);
    assert.deepEqual(scrobbled, ["done"]);
  } finally {
    await sync.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("playlist artwork changes merge without losing independent name or track changes", () => {
  const base = [{...playlist("p",["1"]),coverArtwork:"old"}];
  const mac = [{...base[0],name:"mac edit"}];
  const phone = [{...base[0],coverArtwork:"new",songIds:["1","2"]}];
  assert.deepEqual(plain(merge.phonePlaylistChanges(base,mac,phone)).put,[{...mac[0],coverArtwork:"new",songIds:["1","2"]}]);
  assert.equal(plain(merge.phonePlaylistChanges(base,mac,[playlist("p",["1"])])).put[0].coverArtwork,undefined);
});

test("playlist sync removes duplicate IDs without dropping unique concurrent additions",()=>{
  assert.deepEqual(Array.from(merge.mergeSongIds(["a","b"],["a","a","b","c"],["a","d"])),["a","d","c"]);
});

test("snapshot captures playlists before file metadata awaits", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-sync-snapshot-"));
  try {
    const library = fakeLibrary(dir);
    const sync = createSyncServer({ repositories: library.repositories, coverPath: () => "", statePath: path.join(dir, "state.json") });
    const pending = sync.snapshotAsync();
    library.songs.push({ ...library.songs[0], id: "b", title: "B" });
    library.repositories.playlists.save([playlist("p", ["a", "b"])]);
    const snapshot = await pending;
    assert.deepEqual(snapshot.songs.map(row => row.id), ["a"]);
    assert.deepEqual(snapshot.playlists[0].songIds, ["a"], "playlists must share the song snapshot's starting point");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("compact journals recover edits, removals and additions without storing unrelated playlists", () => {
  const smart = compile("src/features/playlists/smartPlaylist.ts", {"../search/search.utils":{}});
  const {encodePlaylistRecovery, decodePlaylistRecovery} = compile("src/features/playlists/playlistJournal.ts", {"./playlistMerge":playlistMerge,"./smartPlaylist":smart});
  const old = playlist("p", ["a","b","c"]), untouched = playlist("q", ["other"]), removed = playlist("r", ["x"]), added = playlist("new", ["z"]);
  const base = [old, untouched, removed], changed = {...old, name:"renamed", songIds:["b","c","d"]}, draft = [added, changed, untouched];
  const encoded = JSON.stringify(encodePlaylistRecovery(base,draft));
  assert.ok(!encoded.includes("other"),"unchanged membership never enters a local edit journal");
  const recovery = decodePlaylistRecovery(JSON.parse(encoded));
  for (const remote of [base, [], [untouched, {...old,songIds:["a","b","c","e"]}, {...removed,name:"remote edit"}], draft]) {
    const actual = playlistMerge.rebasePlaylists(recovery.base,recovery.draft,remote);
    const expected = playlistMerge.rebasePlaylists(base,draft,remote);
    assert.deepEqual(plain(actual),plain(expected),"same three-way result as legacy incl concurrent deletion and replay");
  }
  assert.deepEqual(plain(decodePlaylistRecovery({base,draft})),{base,draft},"old format is still recoverable");
  const rename = encodePlaylistRecovery(base,[{...old,name:"new name"},untouched,removed]);
  assert.deepEqual(plain(rename.draft),[{id:"p",name:"new name"}]);
  assert.equal(decodePlaylistRecovery({...rename,version:999}),null);
  assert.equal(decodePlaylistRecovery({...rename,draft:[{id:"p",members:[500,1,[]]}]}),null);
  assert.equal(decodePlaylistRecovery({...rename,draft:[{id:"p"},{id:"p"}]}),null);
});

test("playlist persistence rebases a conflicting database write and retains both edits", async () => {
  const {createPlaylistPersistence} = compile("src/features/playlists/playlistPersistence.ts", {"./playlistMerge":playlistMerge});
  let remote = [playlist("p", ["1"])];
  let conflict = true, reads = 0;
  let shown;
  let journal;
  const controller = createPlaylistPersistence({
    read: async () => {reads++; return plain(remote);},
    save: async (next) => { if (conflict) { conflict = false; remote = [playlist("p", ["1", "3"])]; throw Error("Playlist conflict"); } remote = plain(next); return remote; },
    publish: next => {shown = plain(next);}, journal: (base,draft) => {journal = [plain(base),plain(draft)];}, failed: error => {throw error;}
  });
  controller.initialize(remote);
  controller.set([playlist("p", ["1","2"])]);
  assert.equal(await controller.flush(),true);
  assert.deepEqual([...shown[0].songIds].sort(),["1","2","3"]);
  assert.deepEqual(journal[0],journal[1]);
  assert.equal(reads,1,"only conflicts require a separate read before save");
  await controller.flush();
  assert.equal(reads,1,"flushing an already committed library does not refetch it");
});


test("playlist bootstrap refreshes once when another window changes the captured snapshot", async () => {
  const {createPlaylistPersistence} = compile("src/features/playlists/playlistPersistence.ts", {"./playlistMerge":playlistMerge});
  const snapshot = [playlist("p", ["a"])];
  const latest = [{...snapshot[0], name:"renamed elsewhere"}];
  let reads = 0, shown;
  const makeController = () => createPlaylistPersistence({
    read: async () => { reads++; return latest; },
    save: async () => { throw Error("a remote refresh must not write"); },
    publish: next => { shown = plain(next); }, journal() {}, failed: error => { throw error; }
  });
  const idle = makeController();
  idle.initialize(snapshot);
  assert.equal(await idle.flush(), true);
  assert.equal(reads, 0, "normal startup does not duplicate the bootstrap read");

  const booting = makeController();
  booting.remote([]);
  booting.remote(latest);
  booting.initialize(snapshot);
  assert.equal(await booting.flush(), true);
  assert.deepEqual(shown, latest);
  assert.deepEqual(plain(booting.committed()), latest);
  await booting.flush();
  assert.equal(reads, 1, "coalesce early notifications without polling");
});

test("a failed notification refresh is retried even after the local write committed", async () => {
  const {createPlaylistPersistence} = compile("src/features/playlists/playlistPersistence.ts", {"./playlistMerge":playlistMerge});
  let remote = [playlist("p", ["a"])], refreshDown = true;
  const controller = createPlaylistPersistence({
    read: async () => {if (refreshDown) throw Error("unavailable"); return remote;},
    save: async next => {
      remote = [...next, playlist("q", ["b"])];
      controller.remote(remote);
      return next;
    },
    publish() {}, journal() {}, failed() {}
  });
  controller.initialize(remote);
  controller.set([{...remote[0], name:"renamed"}]);
  assert.equal(await controller.flush(), false);
  refreshDown = false;
  assert.equal(await controller.flush(), true);
  assert.deepEqual(plain(controller.current()), remote);
});

test("playlist concurrent independent reorder and additions retain both changes", () => {
  assert.deepEqual(plain(merge.mergeSongIds(["a","b","c","d"], ["a","b","d","c","x"], ["b","a","c","d","y"])), ["b","a","d","y","c","x"]);
  assert.deepEqual(plain(merge.mergeSongIds(["a","b","c"], ["a","b","c","x"], ["c","a","b"])), ["c","a","b","x"]);
});

test("playlist persistence reports journal failure accurately and retries without losing draft", async () => {
  const {createPlaylistPersistence} = compile("src/features/playlists/playlistPersistence.ts", {"./playlistMerge":playlistMerge});
  let remote = [playlist("p", ["1"])];
  let storageDown = true, databaseDown = true;
  const failures = [];
  const controller = createPlaylistPersistence({
    read: async () => plain(remote),
    save: async next => { if (databaseDown) throw Error("disk"); remote = plain(next); return remote; },
    publish: () => {},
    journal: () => { if (storageDown) throw Error("quota"); },
    failed: (_error, durable, saved) => failures.push([durable,saved])
  });
  controller.initialize(remote);
  controller.set([playlist("p", ["1","2"])]);
  assert.equal(await controller.flush(), false);
  assert.deepEqual(failures.at(-1), [false,false]);
  assert.deepEqual(plain(controller.current()[0].songIds), ["1","2"]);
  databaseDown = false;
  assert.equal(await controller.flush(), false);
  assert.deepEqual(failures.at(-1), [false,true]);
  assert.deepEqual(remote[0].songIds, ["1","2"]);
  storageDown = false;
  assert.equal(await controller.flush(), true);
});


test("playlist persistence does not acknowledge edits until committed", async () => {
  const {createPlaylistPersistence} = compile("src/features/playlists/playlistPersistence.ts", {"./playlistMerge":playlistMerge});
  let remote = [playlist("p", ["1"])];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const controller = createPlaylistPersistence({
    read: async () => plain(remote),
    save: async next => { await gate; remote = plain(next); return remote; },
    publish: () => {}, journal: () => {}, failed: error => { throw error; }
  });
  controller.initialize(remote);
  controller.set([playlist("p", ["1","2"])]);
  assert.deepEqual(plain(controller.committed()[0].songIds), ["1"]);
  await Promise.resolve();
  controller.set([playlist("p", ["1","2","3"])]);
  release();
  assert.equal(await controller.flush(), true);
  assert.deepEqual(plain(controller.committed()[0].songIds), ["1","2","3"]);
});

test("smart rule changes rebase with concurrent metadata and never merge generated membership", () => {
  const rules = { match: "all", rules: [], sort: "library", limit: null };
  const old = {...playlist("p", ["a"]), rules};
  const changed = {...old, rules:{...rules,limit:10}, songIds:["b"]};
  const remote = {...old, name:"desktop", songIds:["c"]};
  assert.deepEqual(plain(merge.phonePlaylistChanges([old],[remote],[changed]).put), [{...remote,rules:changed.rules,songIds:["b"]}]);
  assert.deepEqual(plain(merge.phonePlaylistChanges([old],[remote],[{...old,songIds:["phone"]}]).put), []);
  assert.deepEqual(plain(merge.phonePlaylistChanges([old],[remote],[{...old,rules:undefined,songIds:["phone"],name:"renamed"}]).put), [{...remote,name:"renamed"}]);
});

test("server rejects old phone smart edits and stale rules before applying any changes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-smart-sync-"));
  try {
    const library = fakeLibrary(dir);
    const rules = {match:"all",rules:[],sort:"library",limit:null};
    const original = {...playlist("p",["a"]),rules};
    library.repositories.playlists.save([original]);
    const sync = createSyncServer({repositories:library.repositories, coverPath:()=>"", statePath:path.join(dir,"state.json")});
    assert.throws(() => sync.applyChanges({playlists:{put:[playlist("p",["a"],"legacy")],delete:[]}}), /update Android/i);
    assert.throws(() => sync.applyChanges({smartPlaylists:1,playlistExpected:[["p",{...original,rules:{...rules,limit:5}}]],playlists:{put:[original],delete:[]}}), /rebase required/);
    assert.throws(() => sync.applyChanges({smartPlaylists:1,playlistExpected:[["p",original]],playlists:{put:[{...original,rules:{...rules,sort:"invalid"}}],delete:[]}}), /Invalid smart playlist rules/);
    assert.throws(() => sync.applyChanges({smartPlaylists:1,playlistExpected:[["p",original]],playlists:{put:[playlist("p",["a"])],delete:[]}}), /Cannot remove smart playlist rules/);
    assert.deepEqual(library.playlists,[original]);
    sync.applyChanges({smartPlaylists:1,playlistExpected:[["p",original]],playlists:{put:[{...original,rules:{...rules,limit:5}}],delete:[]}});
    assert.equal(library.playlists[0].rules.limit,5);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test("legacy phones see only manual playlists; capable phones receive rules and counts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"localtify-smart-compat-"));
  const library = fakeLibrary(dir);
  const smart = {...playlist("smart",["a"]),rules:{match:"all",rules:[],sort:"library",limit:null}};
  library.repositories.playlists.save([playlist("manual",["a"]),smart]);
  const server = createSyncServer({repositories:library.repositories,coverPath:()=>"",statePath:path.join(dir,"state.json")});
  try {
    const port = await server.start(0);
    const url = "http://127.0.0.1:" + port;
    const {code} = server.newPairingCode();
    const pair = await (await fetch(url+"/v1/pair",{method:"POST",body:JSON.stringify({code})})).json();
    const auth = {Authorization:"Bearer "+pair.token};
    const legacy = await (await fetch(url+"/v1/snapshot",{headers:auth})).json();
    assert.deepEqual(legacy.playlists.map(p=>p.id),["manual"]);
    assert.equal(legacy.listeningCounts,undefined);
    const current = await (await fetch(url+"/v1/snapshot",{headers:{...auth,"X-Localtify-Smart-Playlists":"1"}})).json();
    assert.deepEqual(current.playlists,[playlist("manual",["a"]),smart]);
    assert.deepEqual(current.listeningCounts,[["a",1,0]]);
    const rejected = await fetch(url+"/v1/changes",{method:"POST",headers:auth,body:JSON.stringify({sequence:1,playlists:{put:[playlist("smart",[])],delete:[]}})});
    assert.equal(rejected.status,426);
    assert.equal((await rejected.json()).code,"SMART_PLAYLIST_UPGRADE");
    assert.deepEqual(library.playlists,[playlist("manual",["a"]),smart]);
    const accepted = await fetch(url+"/v1/changes",{method:"POST",headers:auth,body:JSON.stringify({sequence:1,playlists:{put:[playlist("manual",[],"renamed")],delete:[]}})});
    assert.equal(accepted.status,200);
    assert.equal(library.playlists[0].name,"renamed");
  } finally {await server.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
