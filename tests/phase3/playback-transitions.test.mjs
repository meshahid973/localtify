import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const input = fs.readFileSync(path.join(root, "src/features/player/engine/playbackTransitionCoordinator.ts"), "utf8");
const js = ts.transpileModule(input, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", js)(mod, mod.exports);
const { PlaybackTransitionCoordinator } = mod.exports;

test("play/pause/seeking and generation ownership", () => {
  const m = new PlaybackTransitionCoordinator();
  const a = m.requestPlay("a");
  m.ready(); m.playing(); m.seekStarted();
  assert.equal(m.snapshot().phase, "seeking");
  m.seekFinished();
  assert.equal(m.snapshot().phase, "playing");
  m.requestPause();
  assert.equal(m.snapshot().phase, "paused");
  assert.equal(m.isCurrent(a, "a"), false, "pausing invalidates a pending play");
  m.requestPlay("b");
  assert.equal(m.isCurrent(a, "a"), false);
  m.failed();
  assert.equal(m.snapshot().phase, "error");
});

test("outgoing crossfade pause/end cannot skip or pause next track", () => {
  const m = new PlaybackTransitionCoordinator();
  m.requestPlay("a"); m.playing();
  const v = m.snapshot().generation;
  assert.equal(m.crossfadeStarted("b"), true);
  assert.equal(m.paused(), false);
  assert.equal(m.ended(), false);
  assert.equal(m.crossfadeStarted("c"), false);
  assert.equal(m.isCurrentCrossfade("b", v), true);
  assert.equal(m.crossfadeFinished("c"), false);
  assert.equal(m.crossfadeFinished("b"), true);
  assert.equal(m.crossfadeFinished("b"), false);
  assert.equal(m.snapshot().sourceId, "b");
  assert.equal(m.snapshot().phase, "playing");
});

test("cancelled handoff restores previous phase", () => {
  const m = new PlaybackTransitionCoordinator();
  m.requestPlay("a"); m.playing(); m.crossfadeStarted("b");
  m.crossfadeCancelled();
  assert.equal(m.snapshot().phase, "playing");
  assert.equal(m.ended(), true);
  m.reset();
  assert.equal(m.snapshot().phase, "idle");
});

test("pause, track change and errors invalidate outstanding play promises", () => {
  const m = new PlaybackTransitionCoordinator();
  const first = m.requestPlay("a");
  m.requestPause();
  assert.equal(m.isCurrent(first, "a"), false);
  const resumed = m.requestPlay("a");
  assert.notEqual(resumed, first);
  assert.equal(m.isCurrent(resumed, "a"), true);
  const next = m.requestPlay("b");
  assert.equal(m.isCurrent(resumed, "a"), false);
  assert.equal(m.isCurrent(next, "b"), true);
  m.failed();
  assert.equal(m.isCurrent(next, "b"), false);
  assert.equal(m.isCurrent(m.requestPlay("b"), "b"), true);
});

test("cancel crossfade before pausing so the hidden next track cannot keep playing", () => {
  const m = new PlaybackTransitionCoordinator();
  const current = m.requestPlay("a");
  m.playing();
  m.crossfadeStarted("b");
  m.crossfadeCancelled();
  m.requestPause();
  assert.equal(m.snapshot().phase, "paused");
  assert.equal(m.isCurrent(current, "a"), false);
  assert.equal(m.snapshot().targetId, "");
});

test("a retried crossfade cannot inherit the cancelled attempt's generation", () => {
  const m = new PlaybackTransitionCoordinator();
  m.requestPlay("a"); m.playing();
  m.crossfadeStarted("b");
  const first = m.snapshot().generation;
  m.crossfadeCancelled();
  m.crossfadeStarted("b");
  assert.equal(m.isCurrentCrossfade("b", first), false);
  assert.equal(m.isCurrentCrossfade("b", m.snapshot().generation), true);
});

test("crossfade target selection preserves queue and repeat priority", () => {
  const file = fs.readFileSync(path.join(root, "src/features/player/resolveAutoTransitionTarget.ts"), "utf8");
  const output = ts.transpileModule(file, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const loaded = { exports: {} };
  new Function("module", "exports", "require", output)(loaded, loaded.exports, name => {
    if (name === "../library/library.utils") return { isPlayableSong: song => !!song?.filePath };
    throw Error("Unexpected transition dependency: " + name);
  });
  const { resolveAutoTransitionTarget } = loaded.exports;
  const song = id => ({ id, title: id, filePath: "/music/" + id + ".mp3" });
  const songs = [song("a"), song("b"), song("c")];
  const byId = new Map(songs.map(item => [item.id, item]));
  const defaults = {
    playableSongs: songs, currentSong: songs[0], currentId: "a", repeatMode: "off",
    playQueue: [], songsById: byId, activePlaylist: null, activePlaylistSongs: [],
    isShuffle: false, repeatPlaylist: false,
    sourceLoopRestart: () => null, currentIndex: () => 0,
    buildShuffleQueue: (list, avoid) => ({ nextSong: list.find(item => item.id !== avoid) || null, queuedSongIds: ["shuffled-tail"] })
  };
  assert.equal(resolveAutoTransitionTarget({ ...defaults, repeatMode: "one" }), null);
  assert.equal(resolveAutoTransitionTarget({ ...defaults, playQueue: ["c"] }).song.id, "c");
  assert.equal(resolveAutoTransitionTarget({ ...defaults, playQueue: ["missing"], sourceLoopRestart: () => ({ song: songs[2], rest: [] }) }).kind, "source-loop");
  const playlist = { id: "playlist", name: "playlist", songIds: ["a","c"], createdAt: 1 };
  const inPlaylist = { ...defaults, activePlaylist: playlist, activePlaylistSongs: [songs[0], songs[2]] };
  assert.equal(resolveAutoTransitionTarget(inPlaylist).song.id, "c");
  assert.equal(resolveAutoTransitionTarget({ ...inPlaylist, isShuffle: true }).kind, "playlist-shuffle");
  assert.equal(resolveAutoTransitionTarget({ ...defaults, isShuffle: true }).kind, "library-shuffle");
  assert.equal(resolveAutoTransitionTarget({ ...defaults, currentSong: songs[2], currentId: "c", currentIndex: () => 2 }), null);
  assert.equal(resolveAutoTransitionTarget({ ...defaults, currentSong: songs[2], currentId: "c", currentIndex: () => 2, repeatMode: "all" }).song.id, "a");
});

test("previous restores the track next should replay, including an edited queue", () => {
  const load = name => {
    const output = ts.transpileModule(fs.readFileSync(path.join(root, "src/features/player/" + name + ".ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    const mod = { exports: {} };
    new Function("module", "exports", "require", output)(mod, mod.exports, () => ({ isPlayableSong: Boolean }));
    return mod.exports;
  };
  const { getPreviousStep, rewindQueue } = load("playbackSource");
  const { resolveAutoTransitionTarget } = load("resolveAutoTransitionTarget");
  const ids = ["a", "b", "c"];
  const songs = ids.map(id => ({id, filePath:id}));
  const options = {playableSongs:songs, currentSong:songs[0], currentId:"a", repeatMode:"off", playQueue:["b","c"],
    songsById:new Map(songs.map(s => [s.id,s])), activePlaylist:{id:"p",songIds:ids}, activePlaylistSongs:songs, isShuffle:false,
    repeatPlaylist:false, sourceLoopRestart:()=>null, currentIndex:()=>0};
  const firstNext = resolveAutoTransitionTarget(options, "advance");
  assert.equal(firstNext.song.id,"b");
  const previous = getPreviousStep(ids, ids.indexOf(firstNext.song.id), false);
  assert.equal(previous.songId, "a");
  const queue = rewindQueue(["missing","c"], firstNext.song.id, previous.queueChange);
  assert.deepEqual(queue, ["b","missing","c"]);
  assert.equal(resolveAutoTransitionTarget({...options, playQueue:queue}, "advance").song.id, "b");
  const singleton = {...options, playQueue:[], activePlaylistSongs:[songs[0]], repeatMode:"all"};
  assert.equal(resolveAutoTransitionTarget(singleton, "advance").song.id, "a");
  assert.equal(resolveAutoTransitionTarget(singleton), null, "no hidden self-crossfade");
  assert.equal(resolveAutoTransitionTarget({...singleton, repeatMode:"off"}, "advance"), null);
  assert.equal(resolveAutoTransitionTarget({...singleton, repeatMode:"off", repeatPlaylist:true}, "advance").song.id,"a");
  assert.deepEqual(rewindQueue(["b","c"], "a", getPreviousStep(ids, 0, true).queueChange), []);
});

test("crossfade handoff preserves intervening queue edits ahead of generated shuffle and playlist tails", () => {
  const file = fs.readFileSync(path.join(root, "src/features/player/resolveAutoTransitionTarget.ts"), "utf8");
  const module = {exports:{}};
  new Function("exports", "require", ts.transpileModule(file, { compilerOptions: {module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022} }).outputText)
    (module.exports, () => ({isPlayableSong:s => !!s?.filePath}));
  const {resolveAutoTransitionTarget, queueAfterTransition} = module.exports;
  const songs = ["a","b","c","x"].map(id => ({id, filePath:id}));
  const inputs = {playableSongs:songs, currentSong:songs[0], currentId:"a", repeatMode:"off",
    playQueue:["gone"], songsById:new Map(songs.map(s => [s.id,s])), activePlaylist:{id:"pl", songIds:["a","b","c"]},
    activePlaylistSongs:songs.slice(0,3), isShuffle:true, repeatPlaylist:false, sourceLoopRestart:()=>null,
    currentIndex:()=>0, buildShuffleQueue:()=>({nextSong:songs[1], queuedSongIds:["c","a"]})};
  const shuffled = resolveAutoTransitionTarget(inputs);
  assert.equal(shuffled.kind,"playlist-shuffle");
  assert.deepEqual(queueAfterTransition(inputs.playQueue, inputs.playQueue, shuffled), ["c","a"]);
  assert.deepEqual(queueAfterTransition(inputs.playQueue, ["x","gone","c"], shuffled), ["x","c","a"]);
  assert.deepEqual(queueAfterTransition(inputs.playQueue, [], shuffled), [], "explicit clear is preserved");
  const playlist = resolveAutoTransitionTarget({...inputs, isShuffle:false});
  assert.deepEqual(queueAfterTransition(inputs.playQueue, ["gone","x"], playlist), ["x","c"]);
  const selected = ["gone","b","c"], queued = resolveAutoTransitionTarget({...inputs, playQueue:selected});
  assert.deepEqual(queueAfterTransition(selected, ["newly-imported","gone","b","x","c"], queued), ["newly-imported","x","c"]);
  assert.deepEqual(queueAfterTransition(selected, ["x"], queued), ["x"], "removing incoming no longer consumes another track");
});

test("keyboard shortcuts yield to focused controls, handled events and repeats", () => {
  const m = {exports:{}};
  const file = fs.readFileSync(path.join(root,"src/features/player/playbackShortcut.ts"),"utf8");
  new Function("exports",ts.transpileModule(file,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText)(m.exports);
  const run = (code, tag, extras={}) => m.exports.playbackShortcut({code,target:{closest:selector=>selector.split(", ").includes(tag)}, ...extras});
  for (const tag of ["button","a[href]","select","input","[role=button]"])
    assert.equal(run("Space",tag),null);
  for (const flags of [{defaultPrevented:true},{repeat:true},{isComposing:true},{ctrlKey:true}])
    assert.equal(run("Space","div",flags),null);
  assert.equal(run("Space","div"),"toggle");
  assert.equal(run("ArrowLeft","div",{metaKey:true}),"prev");
  assert.equal(run("ArrowRight","div",{ctrlKey:true}),"next");
  assert.equal(run("KeyM","div",{metaKey:true}),null);
});
