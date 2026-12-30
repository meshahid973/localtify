import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { normalizePlayEvent } = require("../../electron/db/play-events.cjs");
const source = fs.readFileSync(new URL("../../src/features/player/listeningHistory.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText;
const { ListeningHistory, createListeningEventWriter } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

function setup() {
  let time = 1_000_000;
  let id = 0;
  const writes = [];
  const tracker = new ListeningHistory((event) => writes.push(event), () => time, () => time, () => `id-${++id}`);
  const audio = { currentTime: 0, paused: false, seeking: false, playbackRate: 1 };
  const advance = (ms, seconds = ms / 1000) => {
    time += ms;
    audio.currentTime += seconds;
    tracker.sample(audio);
  };
  return { writes, tracker, audio, advance, elapse: (ms) => { time += ms; } };
}

test("history checkpoints are bounded and pause/resume keeps one event", () => {
  const { tracker, writes, audio, advance, elapse } = setup();
  tracker.play("song", 0, "playlist");
  for (let i = 0; i < 16; i++) advance(1000);
  assert.equal(writes.length, 2);
  audio.paused = true;
  tracker.pause(audio);
  const paused = writes.at(-1);
  assert.equal(paused.msListened, 16_000);
  assert.equal(paused.contextType, "playlist");
  assert.equal(paused.contextId, "playlist");
  elapse(60_000);
  audio.paused = false;
  tracker.play("song", audio.currentTime);
  advance(1000);
  tracker.finish("ended");
  assert.equal(writes.at(-1).msListened, 17_000);
  assert.equal(writes.at(-1).id, writes[0].id);
  assert.equal(writes.at(-1).outcome, "ended");
  assert.equal(normalizePlayEvent(writes.at(-1), writes.at(-1).updatedAt)?.songId, "song");
});

test("seeking, stalls, suspended observations and playback rate do not inflate listening", () => {
  const { tracker, writes, audio, advance } = setup();
  tracker.play("song", 0);
  advance(1000);
  audio.seeking = true;
  advance(1000, 90);
  tracker.discontinuity(audio.currentTime);
  audio.seeking = false;
  advance(1000, 0);
  advance(1000, 0);
  audio.playbackRate = 2;
  advance(1000, 2);
  audio.playbackRate = 0.5;
  advance(1000, 0.5);
  advance(60_000, 30);
  tracker.finish("interrupted");
  assert.equal(writes.at(-1).msListened, 3000);
});

test("replacement, repeats, transitions and errors remain distinct and finalization is idempotent", () => {
  const { tracker, writes, advance } = setup();
  tracker.play("one", 0);
  advance(1000);
  tracker.play("two", 0);
  assert.equal(writes.at(-2).outcome, "replaced");
  tracker.finish("transition");
  tracker.play("two", 0);
  tracker.finish("error");
  tracker.finish("error");
  const finals = writes.filter((event) => event.endedAt !== null);
  assert.deepEqual(finals.map((event) => event.outcome), ["replaced", "transition", "error"]);
  assert.equal(new Set(finals.map((event) => event.id)).size, 3);
  assert.equal(new Set(finals.map((event) => event.sessionId)).size, 1);
});

test("native input rejects malformed, excessive and inconsistent events", () => {
  const { tracker, writes } = setup();
  tracker.play("song", 0);
  const valid = writes[0];
  assert.ok(normalizePlayEvent(valid));
  for (const patch of [
    { id: "" }, { songId: {} }, { sessionId: "x".repeat(201) }, { startedAt: NaN },
    { updatedAt: Infinity }, { msListened: -1 }, { msListened: 1 }, { outcome: "skipped" },
    { endedAt: valid.updatedAt }, { contextType: "playlist", contextId: null },
    { updatedAt: valid.startedAt - 1 }, { updatedAt: Date.now() + 120_000 }
  ]) assert.equal(normalizePlayEvent({ ...valid, ...patch }), null, JSON.stringify(patch));
});

test("listening writes retain the newest checkpoint across an unavailable database", async () => {
  let fail = true;
  let durable = [];
  const saved = [];
  const writer = createListeningEventWriter(async event => { if (fail) throw new Error("offline"); saved.push(event); return true; }, events => { durable = events; });
  const {tracker, writes} = setup();
  tracker.play("song", 0);
  writer.enqueue(writes[0]);
  assert.equal(await writer.flush(), false);
  tracker.finish("ended");
  writer.enqueue(writes.at(-1));
  assert.equal(await writer.flush(), false);
  assert.equal(durable[0].outcome, "ended");
  fail = false;
  assert.equal(await writer.flush(), true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].outcome, "ended");
  assert.equal(durable.length, 0);
});

test("listening writer requires an acknowledgement and reports recovery failures", async () => {
  let receipt = false, storageDown = true;
  const failures = [];
  const {tracker,writes} = setup();
  tracker.play("song",0);
  const writer = createListeningEventWriter(async()=>receipt, () => { if(storageDown) throw new Error("quota"); }, [], (...args)=>failures.push(args));
  writer.enqueue(writes[0]);
  assert.equal(await writer.flush(),false);
  assert.deepEqual(failures.at(-1),[false,false]);
  receipt = {status:"stored"};
  assert.equal(await writer.flush(),false);
  assert.deepEqual(failures.at(-1),[false,true]);
  storageDown = false;
  assert.equal(await writer.flush(),true);
});

test("malformed recovery journals are archived verbatim and a failed archive never overwrites the original", async () => {
  const source=fs.readFileSync(new URL("../../src/shared/storage/recoveryJournal.ts",import.meta.url),"utf8");
  const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ES2022,target:ts.ScriptTarget.ES2022}}).outputText;
  const {readRecoveryJournal, libraryStorageKey, setLibraryStorageScope}=await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
  const data=new Map([["journal","{invalid"]]);
  let fail=false;
  const store={getItem:key=>data.get(key)??null,setItem:(key,value)=>{if(fail)throw new Error("quota");data.set(key,value);},removeItem:key=>data.delete(key)};
  const result=readRecoveryJournal(()=>store,"journal",Array.isArray);
  assert.equal(result.archived,true);assert.equal(data.has("journal"),false);
  assert.equal([...data.values()][0],"{invalid");
  data.set("journal","bad");fail=true;
  assert.equal(readRecoveryJournal(()=>store,"journal",Array.isArray).blocked,true);
  assert.equal(data.get("journal"),"bad");
  assert.equal(readRecoveryJournal(()=>{throw new Error("blocked")},"journal",Array.isArray).blocked,true);
  data.set("journal","[]");
  assert.deepEqual(readRecoveryJournal(()=>store,"journal",Array.isArray).value,[]);
  fail=false;
  setLibraryStorageScope("desktop-a");
  store.setItem(libraryStorageKey("journal"), '["private draft"]');
  setLibraryStorageScope("desktop-b");
  assert.equal(readRecoveryJournal(()=>store,libraryStorageKey("journal"),Array.isArray).value,null);
  setLibraryStorageScope("desktop-a");
  assert.deepEqual(readRecoveryJournal(()=>store,libraryStorageKey("journal"),Array.isArray).value,["private draft"]);
});
