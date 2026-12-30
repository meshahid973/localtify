import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { receiptDatabase, receiptRepository, syncFixture, send } from "../helpers/phone-sync-fixture.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const once = (action) => {
  let called = false;
  return (...args) => { if (!called) { called = true; return action(...args); } };
};
const play = (outcome = "active") => {
  const startedAt = Date.now() - 60000;
  const updatedAt = Date.now() - 1000;
  return { id: "event", sessionId: "session", songId: "a", startedAt, updatedAt,
    endedAt: outcome === "active" ? null : updatedAt, msListened: 40000, outcome, contextType: "library", contextId: null };
};

test("unavailable desktop audio preserves the phone cache and pending edits until the drive returns", async () => {
  const f = await syncFixture();
  try {
    const sourcePath = f.repositories.songs.get("a").filePath;
    const cached = plain(f.phone.files);
    f.phone.patchSong("a", { liked: true, playCount: 3 });
    f.repositories.songs.patch("a", { filePath: `${sourcePath}.unavailable` });
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "error");
    assert.match(f.sync.getSyncProgress().message, /Desktop audio files are unavailable/);
    assert.deepEqual(plain(f.phone.files), cached);
    assert.equal(f.phone.songs().length, 1);
    assert.equal(f.phone.songs()[0].liked, true);
    assert.equal(f.requests.length, 0);
    await f.restartPhone();
    assert.deepEqual(plain(f.phone.files), cached);
    assert.equal(f.phone.songs()[0].playCount, 3);
    f.repositories.songs.patch("a", { filePath: sourcePath });
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.repositories.songs.get("a").liked, true);
    assert.equal(f.repositories.songs.get("a").playCount, 3);
    assert.deepEqual(plain(f.phone.files), cached);
  } finally { await f.close(); }
});

test("audio disappearing after a batch preserves its receipt and cache without repeating phone plays", async () => {
  const f = await syncFixture();
  try {
    const sourcePath = f.repositories.songs.get("a").filePath;
    const cached = plain(f.phone.files);
    f.phone.patchSong("a", { playCount: 4 });
    f.hooks.afterChanges = once(() => f.repositories.songs.patch("a", { filePath: `${sourcePath}.unavailable` }));
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "error");
    assert.deepEqual(plain(f.phone.files), cached);
    assert.ok(f.phone.pendingSync);
    assert.equal(f.repositories.songs.get("a").playCount, 4);
    await f.restartPhone();
    f.repositories.songs.patch("a", { filePath: sourcePath });
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.repositories.songs.get("a").playCount, 4);
    assert.deepEqual(plain(f.phone.files), cached);
    assert.equal(f.phone.pendingSync, null);
    assert.deepEqual(f.requests.map(({ body }) => body.sequence), [1, 1]);
  } finally { await f.close(); }
});

test("sync receipts roll changes back with a failed batch and reject stale or altered retries", () => {
  const database = receiptDatabase();
  try {
    database.exec("CREATE TABLE counter (value INTEGER); INSERT INTO counter VALUES (2)");
    const receipts = receiptRepository(database);
    const change = () => { database.prepare("UPDATE counter SET value=value+3").run(); return { count: 5 }; };
    assert.throws(() => receipts.applyBatch("phone", 1, "digest", () => { change(); throw new Error("disk write failed"); }), /disk write failed/);
    assert.equal(database.prepare("SELECT value FROM counter").get().value, 2);
    assert.equal(receipts.applyBatch("phone", 1, "digest", change).replayed, false);
    assert.equal(receipts.applyBatch("phone", 1, "digest", change).replayed, true);
    assert.equal(database.prepare("SELECT value FROM counter").get().value, 5);
    assert.throws(() => receipts.applyBatch("phone", 1, "altered", change), /out of order/);
    assert.throws(() => receipts.applyBatch("phone", 3, "digest", change), /out of order/);
    assert.throws(() => receipts.applyBatch("phone", undefined, "digest", change), /Update the Android app/);
    receipts.applyBatch("phone", 2, "second", () => ({}));
    assert.throws(() => receipts.applyBatch("phone", 1, "digest", change), /out of order/);
    assert.equal(database.prepare("SELECT value FROM counter").get().value, 5);
  } finally { database.close(); }
});

test("edits and another play during a changes request rebase without repeating the first play delta", async () => {
  const f = await syncFixture();
  try {
    f.phone.patchSong("a", { playCount: 5 });
    f.hooks.afterChanges = once(() => {
      f.phone.patchSong("a", { liked: true, playCount: 6 });
      f.repositories.songs.patch("a", { playCount: 9 }); // Four additional Mac plays, on top of the acknowledged five.
    });
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.repositories.songs.get("a").playCount, 10);
    assert.equal(f.repositories.songs.get("a").liked, true);
    assert.equal(f.phone.songs()[0].playCount, 10);
    assert.deepEqual(f.requests.map(({ body }) => [body.sequence, body.songs.a.playCountDelta]), [[1, 3], [2, 1]]);
  } finally { await f.close(); }
});

test("a play finishing during POST is delivered even if its timestamp and array length stay the same", async () => {
  const f = await syncFixture();
  try {
    const active = play();
    f.phone.recordPlayEvent(active);
    const revision = f.phone.revision;
    f.hooks.afterChanges = once(() => f.phone.recordPlayEvent({ ...active, outcome: "ended", endedAt: active.updatedAt }));
    await f.sync.syncNow();
    assert.ok(f.phone.revision > revision);
    assert.deepEqual(f.requests.map(({ body }) => body.playEvents[0].outcome), ["active", "ended"]);
    assert.equal(f.scrobbled.length, 1);
    assert.equal(f.scrobbled[0].outcome, "ended");
    assert.equal(f.phone.pendingEvents.length, 0);
    await f.restartPhone();
    assert.equal(f.phone.pendingEvents.length, 0);
  } finally { await f.close(); }
});

for (const failure of ["response", "snapshot"]) {
  test(`lost ${failure} and both app restarts replay the durable batch exactly once`, async () => {
    const f = await syncFixture();
    try {
      f.phone.patchSong("a", { playCount: 5 });
      f.phone.recordPlayEvent(play("ended"));
      if (failure === "response") f.hooks.afterChanges = once(() => { throw new Error("response lost"); });
      else f.hooks.beforeRequest = onceAfterPost(f, () => { throw new Error("snapshot lost"); });
      await f.sync.syncNow();
      assert.equal(f.sync.getSyncProgress().phase, "error");
      assert.equal(f.repositories.songs.get("a").playCount, 5);
      assert.equal(f.persisted.get("pendingSync").sequence, 1);
      await assert.rejects(f.sync.forgetMac(), /pending sync/);
      f.phone.patchSong("a", { title: "Edited while retrying" });
      await f.phone.save(["edits"]);
      await f.restartServer();
      await f.restartPhone();
      f.hooks.afterChanges = undefined;
      f.hooks.beforeRequest = undefined;
      await f.sync.syncNow();
      assert.equal(f.sync.getSyncProgress().phase, "done");
      assert.equal(f.repositories.songs.get("a").playCount, 5);
      assert.equal(f.repositories.songs.get("a").title, "Edited while retrying");
      assert.deepEqual(f.requests.map(({ body }) => body.sequence), [1, 1, 2]);
      assert.deepEqual(f.requests[0].body, f.requests[1].body);
      assert.equal(f.phone.pendingSync, null);
      assert.equal(f.phone.pendingEvents.length, 0);
      assert.equal(f.scrobbled.length, 1, "replaying a committed batch must not scrobble again");
    } finally { await f.close(); }
  });
}

function onceAfterPost(fixture, action) {
  let called = false;
  return (request) => {
    if (!called && fixture.requests.length && request.url.endsWith("/v1/snapshot")) { called = true; return action(); }
  };
}

test("a failed outbox write sends nothing; retry persists it before sending", async () => {
  const f = await syncFixture();
  try {
    f.phone.patchSong("a", { playCount: 5 });
    let failed = false;
    f.hooks.beforeSave = (values) => { if (!failed && values.pendingSync) { failed = true; throw new Error("outbox unavailable"); } };
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "error");
    assert.equal(f.requests.length, 0);
    f.hooks.beforeSave = undefined;
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.repositories.songs.get("a").playCount, 5);
  } finally { await f.close(); }
});

test("failed acknowledgement storage followed by a new edit persists its matching baseline for restart", async () => {
  const f = await syncFixture();
  try {
    f.phone.patchSong("a", { playCount: 5 });
    f.hooks.afterChanges = once(() => f.repositories.songs.patch("a", { playCount: 9 }));
    let failed = false;
    f.hooks.beforeSave = (values) => {
      if (!failed && values.pairing?.sequence === 1 && values.pendingSync === null) { failed = true; throw new Error("checkpoint unavailable"); }
    };
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "error");
    f.phone.patchSong("a", { playCount: 10 });
    await f.phone.save(["edits"]);
    assert.equal(f.persisted.get("base").songs.a.playCount, 9);
    await f.restartPhone();
    f.hooks.beforeSave = undefined;
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.repositories.songs.get("a").playCount, 10);
  } finally { await f.close(); }
});

test("playlist and non-synced resume edits made during the request survive acknowledgement and restart", async () => {
  const f = await syncFixture();
  try {
    f.phone.savePlaylists([{ id: "p", name: "Sent name", songIds: ["a"], createdAt: 1 }]);
    f.hooks.afterChanges = once(() => {
      f.phone.savePlaylists([{ id: "p", name: "Later name", songIds: ["a"], createdAt: 1 }]);
      f.phone.patchSong("a", { playbackPosition: 42 });
    });
    await f.sync.syncNow();
    assert.equal(f.repositories.playlists.get()[0].name, "Later name");
    await f.restartPhone();
    assert.equal(f.phone.songs()[0].playbackPosition, 42);
    assert.equal(f.phone.playlists[0].name, "Later name");
    assert.deepEqual(plain(f.phone.base.playlists), plain(f.repositories.playlists.get()));
  } finally { await f.close(); }
});


test("changing an audio extension persists the replacement before deleting the old phone file", async () => {
  const f = await syncFixture();
  try {
    const old = f.repositories.songs.get("a").filePath;
    const replacement = old.replace(/\.mp3$/, ".flac");
    fs.writeFileSync(replacement, "replacement audio");
    f.repositories.songs.patch("a", { filePath: replacement });
    const deleted = [];
    f.hooks.beforeDelete = ({ path }) => { deleted.push([path, f.persisted.get("files").a.audioExt]); };
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.deepEqual(deleted, [["library/a.mp3", "flac"]]);
    await f.restartPhone();
    assert.equal(f.phone.files.a.audioExt, "flac");
  } finally { await f.close(); }
});

test("a failed audio transfer keeps the previously persisted file reference", async () => {
  const f = await syncFixture();
  try {
    const cached = plain(f.phone.files);
    const old = f.repositories.songs.get("a").filePath;
    const replacement = old.replace(/\.mp3$/, ".flac");
    fs.writeFileSync(replacement, "replacement audio");
    f.repositories.songs.patch("a", { filePath: replacement });
    f.hooks.beforeDownload = () => { throw new Error("connection interrupted"); };
    let deleted = 0;
    f.hooks.beforeDelete = () => { deleted += 1; };
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "error");
    assert.equal(deleted, 0);
    await f.restartPhone();
    assert.deepEqual(plain(f.phone.files), cached);
    f.hooks.beforeDownload = undefined;
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.phone.files.a.audioExt, "flac");
  } finally { await f.close(); }
});


test("phone transfer progress coalesces native bursts and still reports the exact final bytes", async () => {
  const f = await syncFixture();
  try {
    const old=f.repositories.songs.get("a").filePath;
    const replacement=old.replace(/\.mp3$/, ".flac");
    fs.writeFileSync(replacement, Buffer.alloc(1000));
    f.repositories.songs.patch("a",{filePath:replacement});
    f.hooks.monotonicNow=()=>1000;
    const updates=[];
    const unsubscribe=f.sync.onSyncProgress(p => { if(p.phase==="downloading") updates.push({ ...p }); });
    f.hooks.beforeDownload=(request, emit)=>{
      for(let received=1; received<=1000; received++) emit({id:request.id,received});
      emit({id:request.id,received:2000});
    };
    await f.sync.syncNow();
    unsubscribe();
    assert.equal(f.sync.getSyncProgress().phase,"done");
    assert.equal(updates.length,3,"initial, first partial, and completed progress");
    assert.equal(updates.at(-1).bytesDone,1000);
    assert.equal(updates.at(-1).bytesTotal,1000);
    assert.equal(updates.at(-1).done,1);
    assert.equal(f.persisted.get("files").a.audioExt,"flac");
  } finally { await f.close(); }
});

test("pairing to an older desktop stops before it consumes a code or creates a device", async () => {
  const f = await syncFixture();
  try {
    const priorToken = f.phone.pairing.token;
    f.phone.patchSong("a", { liked: true });
    const code = f.server.newPairingCode().code;
    const devices = f.server.devices.length;
    const urls = [];
    f.hooks.beforeRequest = request => { urls.push(new URL(request.url).pathname); };
    f.hooks.afterResponse = (request, result) => {
      if (!request.url.endsWith("/v1/hello")) return;
      const legacyHello = JSON.parse(result.body);
      delete legacyHello.supportsIdentityPairing;
      result.body = JSON.stringify(legacyHello);
    };
    await assert.rejects(f.sync.pairWithMac(f.url, code), /Update the desktop app/);
    assert.deepEqual(urls, ["/v1/hello"]);
    assert.equal(f.server.pairing.code, code);
    assert.equal(f.server.devices.length, devices);
    assert.equal(f.phone.pairing.token, priorToken);
    assert.equal(f.phone.songs()[0].liked, true);
  } finally { await f.close(); }
});

test("pairing excludes automatic sync and concurrent unpairing until persisted", async () => {
  const f = await syncFixture();
  try {
    let release, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    f.hooks.beforeRequest = async request => {
      if (request.url.endsWith("/v1/hello")) { entered(); await gate; }
    };
    const pairing = f.sync.pairWithMac(f.url, f.server.newPairingCode().code);
    await waiting;
    try {
      await assert.rejects(f.sync.forgetMac(), /pairing/);
      await assert.rejects(f.sync.pairWithMac(f.url, "000000"), /pairing/);
      await f.sync.syncNow();
      assert.equal(f.sync.isSyncing(), false);
    } finally { release(); await pairing; }
    assert.equal(f.persisted.get("pairing").token, f.phone.pairing.token);
  } finally { await f.close(); }
});

test("pausing a pairing retains its exact outstanding receipt through a phone restart", async () => {
  const f = await syncFixture();
  try {
    f.phone.patchSong("a", {playCount:5});
    f.hooks.afterChanges = once(() => {throw new Error("response lost");});
    await f.sync.syncNow();
    assert.ok(f.phone.pendingSync);
    const batch = plain(f.phone.pendingSync);
    await f.sync.forgetMac(true);
    assert.equal(f.phone.pairing,null);
    assert.equal(f.phone.pendingSync,null);
    assert.deepEqual(plain(f.phone.detachedPairing.batch),batch);
    await f.restartPhone();
    assert.deepEqual(plain(f.phone.detachedPairing.batch),batch);
    f.hooks.afterChanges = undefined;
    await f.sync.restorePausedPairing();
    assert.deepEqual(plain(f.phone.pendingSync),batch);
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase,"done");
    assert.equal(f.repositories.songs.get("a").playCount,5);
    assert.deepEqual(f.requests.map(({body})=>body.sequence),[1,1]);
  } finally {await f.close();}
});

test("desktop edits after the snapshot trigger a safe playlist rebase without replaying counts", async () => {
  const f = await syncFixture();
  try {
    const p = {id:"race",name:"race",songIds:["a"],createdAt:1};
    f.repositories.playlists.save([p]);
    await f.sync.syncNow();
    f.phone.savePlaylists([{...p,name:"phone rename"}]);
    f.phone.patchSong("a",{playCount:5});
    f.hooks.beforeRequest = async request => {
      if (request.url.endsWith("/v1/changes")) {
        f.hooks.beforeRequest = undefined;
        f.insertSong({id:"b"});
        f.repositories.playlists.save([{...p,songIds:["a","b"]}]);
      }
    };
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase,"done");
    assert.equal(f.repositories.songs.get("a").playCount,5);
    assert.equal(f.repositories.playlists.get()[0].name,"phone rename");
    assert.deepEqual(f.repositories.playlists.get()[0].songIds,["a","b"]);
  } finally {await f.close();}
});

test("abandoning an unavailable computer archives uncertain changes without replaying them", async () => {
  const f = await syncFixture();
  try {
    f.phone.patchSong("a", {playCount:5});
    f.phone.recordPlayEvent(play("ended"));
    f.hooks.afterChanges = once(() => {throw new Error("response lost");});
    await f.sync.syncNow();
    const token = f.phone.pairing.token;
    await f.sync.forgetMac(true);
    await f.sync.archivePausedPairing();
    await f.restartPhone();
    assert.equal(f.phone.detachedPairing,null);
    assert.equal(f.phone.pendingSync,null);
    assert.equal(f.phone.pendingEvents.length,0);
    assert.equal(f.phone.base.songs.a.playCount,5);
    assert.equal(f.phone.recoveryArchives[0].batch.sequence,1);
    assert.equal(f.phone.recoveryArchives[0].pendingEvents.length,1);
    assert.ok(!JSON.stringify(f.phone.recoveryArchives).includes(token));
    assert.equal(f.phone.songs()[0].playCount,5);
    await f.sync.pairWithMac(f.url,f.server.newPairingCode().code);
    await f.sync.syncNow();
    assert.equal(f.repositories.songs.get("a").playCount,5);
    assert.equal(f.requests.length,1);
  } finally {await f.close();}
});

test("ordinary unpair and same-library re-pair preserve offline work, even after a desktop restart", async () => {
  const f = await syncFixture();
  try {
    const owner = f.phone.owner.libraryId;
    await f.sync.forgetMac();
    f.phone.patchSong("a", {playCount: 4});
    f.phone.recordPlayEvent(play("ended"));
    await f.phone.flushWrites();
    await f.restartServer(); await f.restartPhone();
    await f.sync.pairWithMac(f.url, f.server.newPairingCode().code);
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.phone.owner.libraryId, owner);
    assert.equal(f.repositories.songs.get("a").playCount, 4);
    assert.equal(f.scrobbled.length, 1);
  } finally { await f.close(); }
});

test("a different desktop cannot receive the old playlist, edits or listening history after unpair", async () => {
  const a = await syncFixture(), b = await syncFixture();
  try {
    await a.sync.forgetMac();
    a.phone.patchSong("a", {playCount: 10});
    a.phone.recordPlayEvent(play("ended"));
    a.phone.savePlaylists([{id:"private-playlist", name:"Only in A", songIds:["a"], createdAt: 1}]);
    await a.phone.flushWrites(); await a.restartPhone();
    const code = b.server.newPairingCode().code;
    await assert.rejects(a.sync.pairWithMac(b.url, code), /different desktop library/i);
    assert.equal(a.phone.pairing, null);
    assert.equal(a.phone.pendingEvents.length, 1);
    assert.equal(await a.sync.pairWithMac(b.url, code, () => true), true);
    await a.sync.syncNow(); // no writes from the outgoing renderer
    await a.restartPhone(); await a.sync.syncNow();
    assert.equal(a.sync.getSyncProgress().phase, "done");
    assert.equal(a.phone.recoveryArchives.at(-1).playlists[0].name, "Only in A");
    assert.equal(a.phone.recoveryArchives.at(-1).pendingEvents.length, 1);
    assert.equal(b.repositories.songs.get("a").playCount, 2);
    assert.equal(b.repositories.playlists.get()[0].name, "P");
    assert.equal(b.scrobbled.length, 0);
    assert.deepEqual(a.requests, []);
  } finally { await a.close(); await b.close(); }
});

test("native deletion failure leaves a durable file tombstone for retry", async () => {
  const f = await syncFixture();
  try {
    const old = f.repositories.songs.get("a").filePath, next = old.replace(/\.mp3$/, ".flac");
    fs.writeFileSync(next, "test");
    f.repositories.songs.patch("a", {filePath: next});
    f.hooks.beforeDelete = () => false;
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "error");
    await f.restartPhone();
    assert.deepEqual(plain(f.phone.files.a.retired), ["library/a.mp3"]);
    assert.equal(f.phone.files.a.audioExt, "flac");
    f.hooks.beforeDelete = () => true;
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(f.phone.files.a.retired, undefined);
  } finally { await f.close(); }
});

test("large playlist batches replay immutable bytes and converge without discarding unsent edits", async () => {
  const f = await syncFixture();
  try {
    const art = "data:image/jpeg;base64,/9j/" + "A".repeat(24000);
    const playlists = Array.from({length: 355}, (_, i) => ({id: 'large-' + i, name: 'Synthetic ' + i, songIds:["a"], createdAt: 1, coverArtwork: art}));
    f.phone.savePlaylists(playlists);
    f.hooks.afterChanges = once(() => {throw Error("receipt lost");});
    await f.sync.syncNow();
    assert.ok(f.phone.pendingSync);
    assert.equal(f.phone.pendingSync.continuation, true);
    await f.restartPhone(); f.hooks.afterChanges = undefined;
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.deepEqual(f.requests.map(r => r.body.sequence), [1, 1, 2]);
    for (const {body} of f.requests) assert.ok(Buffer.byteLength(JSON.stringify(body)) < 8*1024*1024);
    assert.deepEqual(f.requests[0].body, f.requests[1].body);
    assert.deepEqual(f.repositories.playlists.get().map(p => p.id).sort(), playlists.map(p => p.id).sort());
  } finally { await f.close(); }
});

test("bulk copy persists one small checkpoint per synthetic track and resumes without another copy", async () => {
  const f = await syncFixture();
  try {
    const first = f.repositories.songs.get("a");
    f.repositories.songs.list = () => [first, ...Array.from({length:128}, (_, i) => ({...first, id:"copy-" + i}))];
    let downloads = 0, checkpoints = 0, totalRowBytes = 0, fullIndexWrites = 0;
    f.hooks.beforeDownload = () => { downloads++; };
    f.hooks.beforeFileSave = (_id, row) => { checkpoints++; totalRowBytes += Buffer.byteLength(JSON.stringify(row)); };
    f.hooks.beforeSave = row => { if (row.files) fullIndexWrites++; };
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(checkpoints, 128);
    assert.equal(fullIndexWrites, 0);
    assert.ok(totalRowBytes < 128 * 128);
    await f.restartPhone(); await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase, "done");
    assert.equal(downloads, 128);
  } finally { await f.close(); }
});


test("merged song aliases retain offline counts, playlist edits and event completion through replay", async () => {
  const f = await syncFixture();
  try {
    f.insertSong({id:"b",playCount:4});
    await f.sync.syncNow();
    const active = play("active");
    f.phone.recordPlayEvent(active);
    await f.sync.syncNow();
    f.phone.patchSong("a",{playCount:9,liked:true});
    f.phone.savePlaylists([{id:"p",name:"P",songIds:[],createdAt:1}, {id:"new",name:"Saved old ID",songIds:["a"],createdAt:2}]);
    f.phone.recordPlayEvent({...active,outcome:"ended",endedAt:active.updatedAt});
    await f.phone.flushWrites();
    f.mergeSongs("b","a");
    await f.restartServer();
    const oldHeaders = {Authorization:"Bearer "+f.phone.pairing.token};
    const oldSnapshot = await send({url:f.url+"/v1/snapshot",headers:oldHeaders});
    assert.equal(oldSnapshot.status,426,"old playlist merge clients must upgrade, keeping their journal");
    const oldWrite = await send({url:f.url+"/v1/changes",method:"POST",headers:oldHeaders,body:JSON.stringify({sequence:2,songs:{a:{playCountDelta:7}}})});
    assert.equal(oldWrite.status,426);
    assert.equal(f.repositories.songs.get("b").playCount,6);

    f.hooks.afterChanges = once(() => {
      // A late edit during the first POST must rebase onto the survivor.
      f.phone.patchSong("a",{playCount:10,title:"Edited while syncing"});
      throw Error("Lost receipt");
    });
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase,"error");
    const body = plain(f.requests.at(-1).body);
    await f.phone.flushWrites(); await f.restartPhone();
    f.hooks.afterChanges = undefined;
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase,"done");
    assert.deepEqual(f.requests.at(-2).body,body, "receipt retries remain byte stable");
    assert.equal(f.repositories.songs.get("b").playCount,14);
    assert.equal(f.repositories.songs.get("b").liked,true);
    assert.equal(f.repositories.songs.get("b").title,"Edited while syncing");
    const lists = Object.fromEntries(f.repositories.playlists.get().map(p=>[p.id,p.songIds]));
    assert.deepEqual(lists.p,[]);
    assert.deepEqual(lists.new,["b"]);
    assert.equal(f.readEvents()[0].songId,"b");
    assert.equal(f.readEvents()[0].outcome,"ended");
    assert.equal(f.scrobbled.length,1);
    assert.equal(f.phone.pendingEvents.length,0);
  } finally {await f.close();}
});

test("a deleted song without an alias refuses a batch without acknowledging or losing its phone edits", async () => {
  const f = await syncFixture();
  try {
    f.phone.patchSong("a",{playCount:9,liked:true});
    f.phone.recordPlayEvent(play("ended"));
    await f.phone.flushWrites();
    f.deleteSong("a");
    f.repositories.playlists.save([]);
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase,"error");
    assert.match(f.sync.getSyncProgress().message,/pending changes is no longer/);
    await f.restartPhone();
    assert.equal(f.phone.pendingSync.songs.a.playCountDelta,7);
    assert.equal(f.phone.pendingEvents.length,1);
    assert.equal(f.phone.songs()[0].liked,true);
    f.insertSong({id:"a"});
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase,"done");
    assert.equal(f.repositories.songs.get("a").playCount,9);
    assert.equal(f.scrobbled.length,1);
  } finally {await f.close();}
});


test("a replaced desktop database cannot inherit an old state-file pairing", async () => {
  const f = await syncFixture();
  try {
    const priorId = f.phone.owner.libraryId;
    f.phone.patchSong("a",{playCount:8});
    await f.phone.flushWrites();
    f.replaceLibraryId(); // same address, files and token database on disk, but a different library identity
    await f.restartServer();
    assert.equal(f.server.devices.length,0);
    await f.sync.syncNow();
    assert.equal(f.sync.getSyncProgress().phase,"error");
    assert.equal(f.phone.songs()[0].playCount,8);
    assert.equal(f.requests.length,0);
    assert.equal(f.repositories.songs.get("a").playCount,2);
    await f.sync.forgetMac();
    await assert.rejects(f.sync.pairWithMac(f.url,f.server.newPairingCode().code),/different desktop library/i);
    assert.equal(f.phone.owner.libraryId,priorId);
  } finally {await f.close();}
});
