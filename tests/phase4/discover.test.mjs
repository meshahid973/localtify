import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createLastfmClient, bioText } = require("../../electron/discover/lastfm.cjs");
const { discover, withoutOwned, titleKey } = require("../../electron/discover/recommend.cjs");
const { registerDiscoverIpc } = require("../../electron/ipc/discover.cjs");
const KEY = "0123456789abcdef0123456789abcdef";

function fakeFetch(answers) {
  const calls = [];
  const fetch = async (url) => {
    const params = new URL(url).searchParams;
    calls.push(Object.fromEntries(params));
    const answer = answers(params);
    return { ok: true, status: 200, json: async () => answer };
  };
  return { fetch, calls };
}

test("the Last.fm client sends names only, caches answers on disk and spaces its requests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-lastfm-"));
  const cacheFile = path.join(dir, "cache.json");
  const waits = [];
  const { fetch, calls } = fakeFetch((params) => params.get("artist") === "Nobody" ? { error: 6, message: "not found" }
    : { similarartists: { artist: [{ name: "Similar One", match: "0.9", url: "https://last.fm/a" }, { name: "", match: "1" }] } });
  try {
    const client = createLastfmClient({ apiKey: KEY, cacheFile, fetch, wait: async (ms) => { waits.push(ms); } });
    assert.deepEqual(await client.similarArtists("Seed Artist"), [{ name: "Similar One", match: .9, url: "https://last.fm/a" }]);
    assert.deepEqual(await client.similarArtists("Nobody"), [], "unknown artists are a normal, empty answer");
    assert.deepEqual(Object.keys(calls[0]).sort(), ["api_key", "artist", "autocorrect", "format", "limit", "method"]);
    assert.equal(calls[0].method, "artist.getsimilar");
    assert.ok(waits.length >= 1 && waits.every((ms) => ms <= 220), "requests are spaced");
    client.flush();
    const again = createLastfmClient({ apiKey: "ffffffffffffffffffffffffffffffff", cacheFile, fetch });
    await again.similarArtists("Seed Artist");
    assert.equal(calls.length, 2, "a cached answer is reused, even after the key changes");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("provider status distinguishes configured credentials from a real Last.fm check", async () => {
  const handlers = new Map();
  const settings = { discoverEnabled: true, lastfmApiKey: KEY };
  let calls = 0;
  registerDiscoverIpc({ handle: (name, handler) => handlers.set(name, handler) }, {
    getSongs: () => [], getSettings: () => settings,
    fetch: async () => { calls++; return { ok: true, status: 200, json: async () => ({ track: { name: "One More Time" } }) }; }
  });
  const get = payload => handlers.get("discover:get")({}, payload);
  assert.deepEqual(await get({ configuration: true }), { status: "configuration", lastfmSource: "override" });
  assert.equal(calls, 0, "opening Settings must not contact Last.fm");
  assert.deepEqual(await get({ configuration: true, verify: true }),
    { status: "configuration", lastfmSource: "override", lastfmCheck: "ok" });
  assert.equal(calls, 1);
  settings.lastfmApiKey = "";
  const missing = await get({ configuration: true, verify: true });
  assert.deepEqual(missing, { status: "configuration", lastfmSource: "missing" });
  assert.equal(calls, 1);
});

test("a rejected key and rate limiting become readable errors", async () => {
  for (const [code, expected] of [[10, "bad-key"], [29, "rate-limited"]]) {
    const { fetch } = fakeFetch(() => ({ error: code, message: "nope" }));
    const client = createLastfmClient({ apiKey: KEY, cacheFile: "", fetch, wait: async () => {} });
    await assert.rejects(client.topTracks("Anyone"), (error) => error.code === expected);
  }
  const offline = createLastfmClient({ apiKey: KEY, cacheFile: "", fetch: async () => { throw new Error("offline"); }, wait: async () => {} });
  await assert.rejects(offline.topTracks("Anyone"), /Couldn't reach Last.fm/);
});

const day = 86_400_000;
const NOW = Date.parse("2026-10-22T12:00:00Z");
const songs = [
  { title: "Big Hit", artist: "Loved Band", playCount: 40, liked: true, lastPlayed: new Date(NOW - day).toISOString() },
  { title: "Deep Cut", artist: "Loved Band feat. Guest", playCount: 10 },
  { title: "Other Song", artist: "Second Act", playCount: 3 },
  { title: "Owned Track", artist: "Owned Artist" }
];
const fakeClient = (overrides = {}) => ({
  similarArtists: async (name) => ({
    "Loved Band": [{ name: "New Star", match: .9, url: "u1" }, { name: "Owned Artist", match: 1 }, { name: "Hated Act", match: .95 }, { name: "Shared Pick", match: .4 }],
    "Second Act": [{ name: "Shared Pick", match: .8 }],
    Guest: [{ name: "Guest Friend", match: .5 }]
  }[name] || []),
  topTracks: async (name, limit = 3) => (name === "Loved Band"
    ? [{ title: "Big Hit (2011 Remaster)", artist: name, url: "t" }, { title: "Missing Single", artist: name, url: "m" }]
    : [{ title: `${name} hit`, artist: name, url: "t" }]).slice(0, limit),
  ...overrides
});

test("suggestions skip artists and songs you own or marked, and say why", async () => {
  const result = await discover({ songs, hiddenArtists: ["hated act"], client: fakeClient(), now: NOW });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.seeds.slice(0, 2), ["Loved Band", "Second Act"]);
  assert.deepEqual(result.artists.map((artist) => artist.name), ["New Star", "Shared Pick", "Guest Friend"]);
  assert.deepEqual(result.artists[1].because, ["Loved Band", "Second Act"], "reasons are ordered by how much they count: your most-played artist first");
  assert.equal(result.artists[1].seedCount, 2);
  assert.deepEqual(result.artists[0].topTracks, [{ title: "New Star hit", artist: "New Star", url: "t" }]);
  assert.deepEqual(result.tracks.map((track) => [track.artist, track.title]),
    [["Loved Band", "Missing Single"], ["Second Act", "Second Act hit"], ["Guest", "Guest hit"], ["Owned Artist", "Owned Artist hit"]],
    "popular songs by artists you play that you don't have, even counting remasters as owned");
  assert.equal(titleKey("Song (feat. X) - 2011 Remaster"), "song");
});

test("one unknown artist doesn't sink the rest, but a bad key does, and an empty library asks for listening first", async () => {
  const flaky = fakeClient({ similarArtists: async (name) => { if (name === "Guest") throw new Error("boom"); return fakeClient().similarArtists(name); } });
  assert.equal((await discover({ songs, client: flaky, now: NOW })).status, "ready");
  const badKey = fakeClient({ similarArtists: async () => { throw Object.assign(new Error("bad key"), { code: "bad-key" }); } });
  await assert.rejects(discover({ songs, client: badKey, now: NOW }), /bad key/);
  assert.equal((await discover({ songs: [], client: fakeClient(), now: NOW })).status, "no-taste");
});

test("one favourite artist can't fill the page", async () => {
  const many = Array.from({ length: 8 }, (_, i) => ({ name: `Brakence-like ${i}`, match: .95 - i * .01 }));
  const client = fakeClient({ similarArtists: async (name) => name === "Loved Band" ? many : name === "Second Act" ? [{ name: "Other Lead", match: .9 }] : [] });
  const names = (await discover({ songs, client, now: NOW })).artists.map((artist) => artist.name);
  assert.ok(names.indexOf("Other Lead") < 4, names.join(", "));
});

test("a saved result drops what you've added or marked since", async () => {
  const result = await discover({ songs, client: fakeClient(), now: NOW });
  const later = withoutOwned(result, { songs: [...songs, { title: "Missing Single", artist: "Loved Band" }], hiddenArtists: ["Shared Pick", "Guest"] });
  assert.deepEqual(later.artists.map((artist) => artist.name), ["Hated Act", "New Star", "Guest Friend"]);
  assert.deepEqual(later.tracks.map((track) => track.title), ["Second Act hit", "Owned Artist hit"]);
});

test("Discover stays off until turned on, needs a valid key, and reuses today's result", async () => {
  const handlers = new Map();
  const router = { handle: (channel, handler) => handlers.set(channel, handler) };
  const settings = { discoverEnabled: false, lastfmApiKey: "" };
  let requests = 0;
  const fetch = async () => { requests += 1; return { ok: true, status: 200, json: async () => ({}) }; };
  let clock = NOW;
  registerDiscoverIpc(router, { getSongs: () => songs, getSettings: () => settings, cacheFile: "", fetch, now: () => clock });
  const get = (payload) => handlers.get("discover:get")({}, payload);
  assert.equal((await get()).status, "off");
  assert.deepEqual(await get({ configuration: true }), { status: "configuration", lastfmSource: "missing" },
    "the renderer receives only presence, not an API key");
  settings.lastfmApiKey = KEY;
  assert.deepEqual(await get({ configuration: true }), { status: "configuration", lastfmSource: "override" });
  settings.lastfmApiKey = "";
  settings.discoverEnabled = true;
  assert.equal((await get()).status, "needs-key");
  settings.lastfmApiKey = "not a key";
  assert.equal((await get()).status, "needs-key");
  settings.lastfmApiKey = KEY;
  assert.equal((await get()).status, "ready");
  const used = requests;
  assert.equal((await get()).status, "ready");
  assert.equal(requests, used, "the saved result is reused");
  clock += 13 * 60 * 60 * 1000;
  await get();
  assert.ok(requests > used, "and refreshed after half a day");
});

test("top tracks whose credited artist is hidden are never suggested", async () => {
  const client = fakeClient({ topTracks: async (name) => [
    { title: "Blocked song", artist: "Hidden Guest", url: "b" },
    { title: "Allowed song", artist: name, url: "a" }
  ] });
  const result = await discover({ songs, hiddenArtists: ["Hidden Guest"], client, now: NOW });
  assert.equal(result.status, "ready");
  assert.ok(result.artists.every((artist) => artist.topTracks.every((track) => track.artist !== "Hidden Guest")));
  assert.ok(result.tracks.every((track) => track.artist !== "Hidden Guest"));
  const cached = withoutOwned(
    { ...result, tracks: [...result.tracks, { title: "Cached hidden", artist: "Hidden Guest" }],
      artists: result.artists.map((artist) => ({ ...artist, topTracks: [...artist.topTracks, { title: "Cached hidden", artist: "Hidden Guest" }] })) },
    { songs, hiddenArtists: ["Hidden Guest"] }
  );
  assert.ok(cached.artists.every((artist) => artist.topTracks.every((track) => track.artist !== "Hidden Guest")));
  assert.ok(cached.tracks.every((track) => track.artist !== "Hidden Guest"));
});

test("Discover UI guards late responses and synchronizes dismissals", () => {
  const view = fs.readFileSync("src/features/discover/DiscoverView.tsx", "utf8");
  const ipc = fs.readFileSync("electron/ipc/discover.cjs", "utf8");
  assert.match(view, /requestVersionRef\.current/);
  assert.match(view, /const dismissArtist = /);
  assert.match(view, /setPicked\(\(current\) => new Map/);
  assert.match(ipc, /running\?\.apiKey === apiKey/);
  assert.match(ipc, /running\?\.promise === promise/);
});

test("artist biographies become plain text without Last.fm's link and license footer", async () => {
  assert.equal(bioText("Worked with A,    B."), "Worked with A, B.", "runs of spaces left by removed links collapse");
  assert.equal(bioText("Tom &amp; Jerry&#39;s band &#8212; formed in 1999.<br><br>Second <b>part</b>. <a href=\"https://www.last.fm/music/X\">Read more on Last.fm</a>. User-contributed text is available under the Creative Commons By-SA License; additional terms may apply."),
    "Tom & Jerry's band — formed in 1999.\n\nSecond part.");
  const { fetch, calls } = fakeFetch((params) => params.get("artist") === "Nobody" ? { artist: { name: "Nobody", bio: { summary: " <a href=\"x\">Read more on Last.fm</a>", content: "" } } }
    : { artist: { name: "Real Name", url: "https://www.last.fm/music/Real+Name", bio: { summary: "Short.", content: "Short.\n\nLonger story." } } });
  const client = createLastfmClient({ apiKey: KEY, cacheFile: "", fetch, wait: async () => {} });
  assert.deepEqual(await client.artistInfo("real name"), { name: "Real Name", url: "https://www.last.fm/music/Real+Name", summary: "Short.", content: "Short.\n\nLonger story." });
  assert.equal(bioText("&lt;script&gt;alert(1)&lt;/script&gt;"), "alert(1)", "encoded markup must never produce active tags");
  assert.equal(bioText("Collab <a title=\"1 > 0\" href=\"x\">Artist</a>"), "Collab Artist", "quoted angle brackets in attributes do not leak");
  assert.equal(bioText("2 < 3"), "2 < 3", "ordinary comparison text remains readable");
  assert.equal(calls[0].method, "artist.getinfo");
  assert.equal(await client.artistInfo("Nobody"), null, "an empty biography is no biography");
});

test("artist biographies follow the Discover opt-in, are saved on disk and still show when Last.fm can't be reached", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-bio-"));
  const bioFile = path.join(dir, "artist-bios.json");
  const handlers = new Map();
  const router = { handle: (channel, handler) => handlers.set(channel, handler) };
  const settings = { discoverEnabled: false, lastfmApiKey: KEY };
  let requests = 0;
  let online = true;
  const fetch = async () => {
    requests += 1;
    if (!online) throw new Error("offline");
    return { ok: true, status: 200, json: async () => ({ artist: { name: "Loved Band", url: "u", bio: { summary: "Hi.", content: "Hi. More." } } }) };
  };
  let clock = NOW;
  try {
    registerDiscoverIpc(router, { getSongs: () => songs, getSettings: () => settings, cacheFile: "", bioFile, fetch, now: () => clock });
    const bio = (artist) => handlers.get("discover:artist-bio")({}, { artist });
    assert.equal((await bio("Loved Band")).status, "off");
    assert.equal(requests, 0, "nothing is sent before Discover is turned on");
    settings.discoverEnabled = true;
    assert.deepEqual(await bio("Loved Band"), { status: "ready", name: "Loved Band", url: "u", summary: "Hi.", content: "Hi. More." });
    await Promise.all([bio("loved band"), bio("LOVED BAND")]);
    assert.equal(requests, 1, "a saved biography is reused");
    assert.ok(JSON.parse(fs.readFileSync(bioFile, "utf8"))["loved band"]);

    online = false;
    clock += 31 * day;
    const fresh = new Map();
    registerDiscoverIpc({ handle: (channel, handler) => fresh.set(channel, handler) }, { getSongs: () => songs, getSettings: () => settings, cacheFile: "", bioFile, fetch, now: () => clock });
    assert.equal((await fresh.get("discover:artist-bio")({}, { artist: "Loved Band" })).status, "ready", "an old biography beats none while offline");
    assert.equal((await fresh.get("discover:artist-bio")({}, { artist: "Second Act" })).status, "error");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("artist biography cache rejects malformed entries and keeps valid old data across failed atomic writes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-bio-validation-"));
  const bioFile = path.join(dir, "artist-bios.json");
  const legacyBio = { name: "Legacy", url: "u", summary: "Old.", content: "Old biography." };
  const initial = Object.fromEntries([
    ["legacy", { at: "bad timestamp", bio: legacyBio }],
    ["null entry", null], ["array entry", []], ["primitive entry", "bad"],
    ["malformed bio", { at: NOW, bio: { content: 22 } }],
    ["__proto__", { at: NOW, bio: { name: "__proto__", url: "u", summary: "Safe.", content: "Safe." } }]
  ]);
  fs.writeFileSync(bioFile, JSON.stringify(initial));
  const originalFile = fs.readFileSync(bioFile, "utf8");
  const settings = { discoverEnabled: true, lastfmApiKey: KEY };
  const handlers = new Map();
  let online = false;
  const fetch = async (url) => {
    if (!online) throw new Error("offline");
    const artist = new URL(url).searchParams.get("artist");
    return { ok: true, status: 200, json: async () => ({
      artist: { name: artist, url: "u", bio: { summary: "New.", content: "New biography." } }
    }) };
  };
  try {
    registerDiscoverIpc({ handle: (channel, handler) => handlers.set(channel, handler) },
      { getSongs: () => songs, getSettings: () => settings, cacheFile: "", bioFile, fetch, now: () => NOW });
    const bio = (artist) => handlers.get("discover:artist-bio")({}, { artist });
    assert.deepEqual(await bio("legacy"), { status: "ready", ...legacyBio },
      "invalid timestamps must still permit offline fallback");
    assert.equal((await bio("null entry")).status, "error", "null cache entries must not break the handler");
    assert.equal((await bio("__proto__")).status, "ready", "unusual artist names must not poison object prototypes");
    online = true;
    const originalRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === bioFile) throw new Error("simulated cache rename failure");
      return originalRename(from, to);
    };
    try {
      assert.equal((await bio("First new artist")).status, "ready");
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(fs.readFileSync(bioFile, "utf8"), originalFile,
      "failed rename must preserve the original complete cache");
    assert.deepEqual(fs.readdirSync(dir), ["artist-bios.json"], "failed writes must clean up temporary files");

    assert.equal((await bio("Second new artist")).status, "ready");
    const saved = JSON.parse(fs.readFileSync(bioFile, "utf8"));
    assert.equal(saved.legacy.bio.summary, legacyBio.summary);
    assert.equal(saved["first new artist"].bio.summary, "New.");
    assert.equal(saved["second new artist"].bio.summary, "New.");
    assert.ok(Object.hasOwn(saved, "__proto__"), "unusual artist names must persist as ordinary data");
    for (const bad of ["null entry", "array entry", "primitive entry", "malformed bio"]) {
      assert.equal(Object.hasOwn(saved, bad), false, bad + " must not be persisted");
    }
    assert.deepEqual(fs.readdirSync(dir), ["artist-bios.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("artist biography requests remain isolated when the API key or Discover setting changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-bio-key-"));
  const bioFile = path.join(dir, "artist-bios.json");
  const nextKey = "ffffffffffffffffffffffffffffffff";
  const settings = { discoverEnabled: true, lastfmApiKey: KEY };
  const handlers = new Map();
  const responders = new Map();
  const fetch = (url) => new Promise((resolve) => {
    responders.set(new URL(url).searchParams.get("api_key"), resolve);
  });
  try {
    registerDiscoverIpc({ handle: (channel, handler) => handlers.set(channel, handler) },
      { getSongs: () => songs, getSettings: () => settings, cacheFile: "", bioFile, fetch, now: () => NOW });
    const bio = (artist) => handlers.get("discover:artist-bio")({}, { artist });
    const oldRequest = bio("Switched Artist");
    settings.lastfmApiKey = nextKey;
    const newRequest = bio("Switched Artist");
    assert.equal(responders.size, 2, "a new API key must not reuse the old key's pending request");
    const respond = (apiKey, summary) => responders.get(apiKey)({
      ok: true, status: 200, json: async () => ({
        artist: { name: "Switched Artist", url: "u", bio: { summary, content: summary } }
      })
    });
    respond(nextKey, "New key biography");
    assert.equal((await newRequest).summary, "New key biography");
    respond(KEY, "Obsolete biography");
    assert.equal((await oldRequest).status, "needs-key");
    assert.equal(JSON.parse(fs.readFileSync(bioFile, "utf8"))["switched artist"].bio.summary, "New key biography");
    settings.discoverEnabled = false;
    assert.equal((await bio("Switched Artist")).status, "off");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("public catalog search requires opt-in but never a Last.fm key", async () => {
  const handlers = new Map();
  const settings = { discoverEnabled: false, lastfmApiKey: "" };
  const id = "12345678-1234-1234-1234-123456789abc";
  const calls = [];
  const client = { searchCatalog: async (kind, term) => {
    calls.push([kind, term]);
    return [{ id, title: "Track", name: "Artist", "artist-credit": [{ name: "Artist" }], url: "javascript:bad" }, { id, title: "Duplicate" }, { id: "invalid", title: "Unsafe" }];
  } };
  registerDiscoverIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, { getSongs: () => songs, getSettings: () => settings, musicBrainzClient: client });
  const search = (kind, term) => handlers.get("discover:get")({}, { catalog: { kind, term } });
  assert.equal((await search("recording", "Track")).status, "off");
  assert.equal(calls.length, 0);
  settings.discoverEnabled = true;
  assert.equal((await search("invalid", "Track")).status, "error");
  assert.equal((await search("album", "Track")).status, "error");
  assert.equal((await search("artist", "x".repeat(161))).status, "error");
  for (const [kind, endpoint] of [["recording", "recording"], ["artist", "artist"]]) {
    const result = await search(kind, " Track ");
    assert.equal(result.status, "catalog");
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].url, "https://musicbrainz.org/" + endpoint + "/" + id);
  }
  assert.deepEqual(calls, [["recording", "Track"], ["artist", "Track"]]);
});
test("catalog searches share an in-flight request and drop responses after opt-out", async () => {
  const handlers = new Map();
  const settings = { discoverEnabled: true };
  const releases = [];
  let calls = 0;
  const musicBrainzClient = { searchCatalog: () => { calls++; return new Promise(resolve => { releases.push(resolve); }); } };
  registerDiscoverIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, { getSongs: () => [], getSettings: () => settings, musicBrainzClient });
  const search = term => handlers.get("discover:get")({}, { catalog: { kind: "recording", term } });
  const first = search("Track");
  const second = search("track");
  const independent = ["Other","Third","Fourth"].map(search);
  assert.equal((await search("Fifth")).status, "error");
  assert.equal(calls, 4);
  settings.discoverEnabled = false;
  releases.forEach(release => release([]));
  for(const result of await Promise.all([first,second,...independent]))assert.equal(result.status,"off");
});

test("Discover permits opt-in with a blank key and sends explicit catalog searches", () => {
  const view = fs.readFileSync("src/features/discover/DiscoverView.tsx", "utf8");
  const android = fs.readFileSync("src/platform/android/bridge.ts", "utf8");
  const provider = fs.readFileSync("src/features/settings/categories/DiscoverSettings.tsx", "utf8");
  assert.match(provider, /disabled=\{saving \|\| !VALID_KEY.test\(keyDraft\)\}/);
  assert.match(view, /openDiscoverSettings/);
  assert.match(view, /getDiscoveries\(\{ catalog: \{ kind: catalogKind, term \} \}\)/);
  assert.match(view, /catalogRequestRef.current/);
  assert.match(android, /payload\?\.artwork \? cachedArtworkFromMac\(payload.artwork\) : payload\?\.verify \? fromMac<DiscoverResult>/);
  assert.match(android, /payload\?\.catalog \? fromMac<DiscoverResult>/);
});

test("artwork uses validated releases and rejects ambiguous tracks", async () => {
  const { catalogArtwork, createArtworkLookup } = require("../../electron/discover/artwork.cjs");
  const id = "12345678-1234-1234-1234-123456789abc";
  const item = { title:"Track",length:123000,"artist-credit":[{name:"Artist"}],releases:[{id,status:"Official"}] };
  assert.equal(catalogArtwork("recording",item).coverUrl,"https://coverartarchive.org/release/"+id+"/front-250");
  assert.equal(catalogArtwork("album",{id}).coverUrl,"https://coverartarchive.org/release-group/"+id+"/front-250");
  const wrong=createArtworkLookup({searchRecordings:async()=>[item]});
  const ambiguous=createArtworkLookup({searchRecordings:async()=>[item,item]});
  assert.deepEqual(await wrong("Other","Artist"),{});
  assert.deepEqual(await ambiguous("Track","Artist"),{});
  assert.equal(catalogArtwork("recording",{releases:[{id:"bad"}]}).coverUrl,undefined);
  let calls=0;
  const lookup=createArtworkLookup({searchRecordings:async()=>{calls++;return [item];}});
  const [a,b]=await Promise.all([lookup("Track","Artist"),lookup("track","artist")]);
  assert.deepEqual(a,b); assert.equal(a.durationMs,123000);
  await lookup("Track","Artist"); assert.equal(calls,1);
});
test("artwork lookup respects opt-in", async () => {
  const handlers=new Map(), settings={discoverEnabled:false};
  let calls=0,finish;
  registerDiscoverIpc({handle:(channel,handler)=>handlers.set(channel,handler)},{getSongs:()=>[],getSettings:()=>settings,musicBrainzClient:{searchRecordings:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}}});
  const request=()=>handlers.get("discover:get")({}, {artwork:{title:"Track",artist:"Artist"}});
  assert.equal((await request()).status,"off"); assert.equal(calls,0);
  settings.discoverEnabled=true; const pending=request(); for (let attempts=0; !finish && attempts<20; attempts++) await Promise.resolve(); assert.equal(typeof finish,"function");
  settings.discoverEnabled=false; finish([]);
  assert.equal((await pending).status,"off");
});

test("Discover lazy renderer modules parse as TSX", () => {
  const ts = require("typescript");
  for (const file of ["src/features/discover/DiscoverView.tsx", "src/features/discover/DiscoverArtwork.tsx"]) {
    const output = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      fileName: file, reportDiagnostics: true,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 }
    });
    const errors = (output.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error);
    assert.deepEqual(errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, " ")), [], file);
  }
});
test("external telemetry SDK stays removed and scripts remain restricted", () => {
  assert.equal(fs.existsSync("src/analytics.ts"), false);
  const entry = fs.readFileSync("src/main.tsx", "utf8");
  assert.doesNotMatch(entry, /posthog|["']\.\/analytics["']/i);
  const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  assert.ok(!manifest.dependencies?.["posthog-js"] && !manifest.devDependencies?.["posthog-js"]);
  assert.ok(!Object.keys(lock.packages).some(name => /(?:^|\/)posthog-js$|@posthog\//.test(name)));
  const html = fs.readFileSync("index.html", "utf8");
  assert.match(html, /script-src 'self';/);
});

test("Discover uses verified Last.fm track art and tries multiple valid releases", async () => {
  const { lastfmArtwork, catalogArtwork, createArtworkLookup } = require("../../electron/discover/artwork.cjs");
  const image="https://lastfm.freetls.fastly.net/i/u/300x300/123456789abcdef0123456789abcdef0.png";
  const track={name:"Song",artist:{name:"Artist"},album:{image:[{"#text":image}]}};
  assert.equal(lastfmArtwork(track,"song","artist").coverUrl,image);
  assert.deepEqual(lastfmArtwork(track,"wrong","artist"),{});
  assert.deepEqual(lastfmArtwork({...track,album:{image:[{"#text":image.replace("123456789abcdef0123456789abcdef0","2a96cbd8b46e442fc41c2b86b821562f")} ]}},"song","artist"),{});
  const lookup=createArtworkLookup({searchRecordings:async()=>{throw Error("unneeded");}},Date.now,async()=>track);
  assert.equal((await lookup("song","artist")).coverUrl,image);
  const art=catalogArtwork("recording",{releases:[{id:"12345678-1234-1234-1234-123456789abc"},{id:"22345678-1234-1234-1234-123456789abc"}]});
  assert.equal(art.coverAlternatives.length,2);
});


test("direct music catalog is explicit, preferred, and falls back after provider failure", async () => {
  const handlers = new Map(), settings = { discoverEnabled: false };
  const directItem = { id: "ytmusic:abcdefghijk", title: "Track", artist: "Artist", url: "https://www.youtube.com/watch?v=abcdefghijk" };
  const calls=[];
  let fail=false;
  registerDiscoverIpc({handle:(channel,handler)=>handlers.set(channel,handler)}, {
    getSongs:()=>[],getSettings:()=>settings,
    musicBrainzClient:{searchCatalog:async(kind,term)=>{calls.push(["fallback",kind,term]);return [{id:"12345678-1234-1234-1234-123456789abc",title:"Track","artist-credit":[{name:"Artist"}]}];}},
    searchYouTubeMusic:async(kind,term)=>{calls.push(["direct",kind,term]);if(fail)throw Error("offline");return [directItem];}
  });
  const get=payload=>handlers.get("discover:get")({},payload);
  assert.equal((await get({catalog:{kind:"recording",term:"Track"}})).status,"off");
  assert.equal(calls.length,0);
  settings.discoverEnabled=true;
  assert.equal((await get({})).status,"needs-key");
  assert.equal(calls.length,0,"opening discovery does not send local seeds to YouTube");
  assert.deepEqual((await get({catalog:{kind:"recording",term:"Track"}})).items,[directItem]);
  assert.deepEqual(calls,[["direct","recording","Track"]]);
  fail=true;
  assert.equal((await get({catalog:{kind:"recording",term:"Track"}})).items[0].title,"Track");
  assert.deepEqual(calls.slice(1),[["direct","recording","Track"],["fallback","recording","Track"]]);
});


test("irrelevant direct catalog hits fall back to structured MusicBrainz search", async () => {
  const handlers = new Map();
  const settings = { discoverEnabled: true };
  const calls = [];
  const direct = [{ id: "ytmusic:abcdefghijk", title: "Unrelated Tune", artist: "Unrelated", url: "https://www.youtube.com/watch?v=abcdefghijk" }];
  registerDiscoverIpc({ handle: (name, handler) => handlers.set(name, handler) }, {
    getSongs: () => [],
    getSettings: () => settings,
    searchYouTubeMusic: async (kind, term) => { calls.push(["direct", kind, term]); return direct; },
    musicBrainzClient: {
      searchCatalog: async (kind, term) => {
        calls.push(["fallback", kind, term]);
        return kind === "recording"
          ? [{ id: "12345678-1234-1234-1234-123456789abc", title: "Track", "artist-credit": [{ name: "Artist" }] }]
          : [{ id: "22345678-1234-1234-1234-123456789abc", name: "Artist" }];
      }
    }
  });
  const get = catalog => handlers.get("discover:get")({}, { catalog });
  const recording = await get({ kind: "recording", term: "Track" });
  assert.equal(recording.status, "catalog");
  assert.deepEqual(recording.items.map(item => item.title), ["Track"]);
  const artist = await get({ kind: "artist", term: "Artist" });
  assert.deepEqual(artist.items.map(item => item.title), ["Artist"]);
  assert.deepEqual(calls, [
    ["direct", "recording", "Track"], ["fallback", "recording", "Track"],
    ["direct", "artist", "Artist"], ["fallback", "artist", "Artist"]
  ]);
});

test("related music uses an explicit validated seed and observes discovery opt-out",async()=>{
 const handlers=new Map(),settings={discoverEnabled:false};let calls=0;
 registerDiscoverIpc({handle:(channel,handler)=>handlers.set(channel,handler)},{getSongs:()=>[],getSettings:()=>settings,musicBrainzClient:{},searchYouTubeMusicRadio:async seed=>{calls++;assert.equal(seed,"abcdefghijk");return [];}});
 const get=seed=>handlers.get("discover:get")({},{catalog:{kind:"recording",term:"seed",radioSeed:seed}});
 assert.equal((await get("abcdefghijk")).status,"off");assert.equal(calls,0);
 settings.discoverEnabled=true;assert.equal((await get("bad")).status,"error");assert.equal(calls,0);
 assert.equal((await get("abcdefghijk")).status,"catalog");assert.equal(calls,1);
});


test("recommendation artwork uses verified catalog metadata before slower providers",async()=>{
 const {createArtworkLookup,matchMusicArtwork}=require("../../electron/discover/artwork.cjs");
 const candidate={title:"Song",artist:"Artist",coverUrl:"https://lh3.googleusercontent.com/abc=w256-h256-l90-rj",durationMs:123000};
 let calls=0;
 const lookup=createArtworkLookup({searchRecordings:async()=>{throw Error("unneeded");}},Date.now,async()=>{throw Error("unneeded");},undefined,async()=>{calls++;return [candidate];});
 const results=await Promise.all([lookup("Song","Artist - Topic"),lookup("Song","Artist - Topic")]);
 assert.deepEqual(results[0],{coverUrl:candidate.coverUrl,durationMs:123000});assert.deepEqual(results[0],results[1]);assert.equal(calls,1);
 assert.deepEqual(matchMusicArtwork([candidate],"Wrong","Artist"),{});
 assert.deepEqual(matchMusicArtwork([candidate,{...candidate,coverUrl:"https://lh3.googleusercontent.com/other=w256-h256-l90-rj",durationMs:190000}],"Song","Artist"),{});
 assert.equal(matchMusicArtwork([candidate,{...candidate,coverUrl:"https://lh3.googleusercontent.com/other=w256-h256-l90-rj"}],"Song","Artist").coverAlternatives.length,2);
 assert.equal(matchMusicArtwork([candidate],"Artist - Song","Artist").coverUrl,candidate.coverUrl);
 assert.deepEqual(matchMusicArtwork([candidate],"Song (slowed)","Artist"),{});
 assert.equal(matchMusicArtwork([{...candidate,title:"Song (Official Music Video)"}],"Song","Artist").coverUrl,candidate.coverUrl);
 assert.deepEqual(matchMusicArtwork([{...candidate,title:"Song (Live)"}],"Song","Artist"),{});
 assert.deepEqual(matchMusicArtwork([{...candidate,coverUrl:"https://evil.test/cover.jpg"}],"Song","Artist"),{});
});


test("recommended artists request exact catalog portraits and cache them",async()=>{
 const handlers=new Map(),settings={discoverEnabled:false};let calls=0;
 const coverUrl="https://lh3.googleusercontent.com/portrait=w256-h256-l90-rj";
 registerDiscoverIpc({handle:(channel,handler)=>handlers.set(channel,handler)},{getSongs:()=>[],getSettings:()=>settings,searchYouTubeArtwork:async(kind,name)=>{calls++;assert.equal(kind,"artist");assert.equal(name,"Artist");return [{id:"ytmusic:UCabcdefghijklmnopqrstuv",title:"Artist",coverUrl}];}});
 const get=()=>handlers.get("discover:get")({},{artwork:{title:"Artist",artist:"",kind:"artist"}});
 assert.equal((await get()).status,"off");assert.equal(calls,0);
 settings.discoverEnabled=true;
 const result=await Promise.all([get(),get()]);assert.deepEqual(result,[{status:"artwork",coverUrl},{status:"artwork",coverUrl}]);assert.equal(calls,1);
 assert.deepEqual(await get(),{status:"artwork",coverUrl});assert.equal(calls,1);
 const {matchArtistArtwork}=require("../../electron/discover/artwork.cjs");
 assert.deepEqual(matchArtistArtwork([{id:"ytmusic:UCabcdefghijklmnopqrstuv",title:"Different",coverUrl}],"Artist"),{});
});


test("recommendation misses try video catalog, cool down and resolve after expiry",async()=>{
 const handlers=new Map(),settings={discoverEnabled:true};const calls=[];
 const coverUrl="https://lh3.googleusercontent.com/abc=w256-h256-l90-rj";
 let available=false, clock=1000;
 registerDiscoverIpc({handle:(name,handler)=>handlers.set(name,handler)},{getSongs:()=>[],getSettings:()=>settings,now:()=>clock,searchYouTubeArtwork:async(kind,query,options)=>{calls.push(kind);assert.equal(options.artwork,true);return available&&kind==="video"?[{title:"Indie Song (slowed)",artist:"Artist",coverUrl}]:[];}});
 const request=()=>handlers.get("discover:get")({},{artwork:{title:"Indie Song (slowed)",artist:"Artist"}});
 assert.equal((await request()).coverUrl,undefined);
 available=true;
 assert.equal((await request()).coverUrl,undefined);
 assert.equal(calls.length,2,"confirmed miss suppresses repeat provider requests");
 clock+=300001;
 assert.equal((await request()).coverUrl,coverUrl);
 assert.deepEqual(calls,["recording","video","recording","video"]);
 assert.equal((await request()).coverUrl,coverUrl);
 assert.equal(calls.length,4);
});
test("failed catalog image may request a separate provider fallback",async()=>{
 const {createArtworkLookup}=require("../../electron/discover/artwork.cjs");
 const yt="https://lh3.googleusercontent.com/abc=w256-h256-l90-rj";
 const alternate="https://www.theaudiodb.com/images/media/album/thumb/example.jpg";
 const lookup=createArtworkLookup(null,Date.now,undefined,async()=>({coverUrl:alternate}),async()=>[{title:"Song",artist:"Artist",coverUrl:yt}]);
 assert.equal((await lookup("Song","Artist")).coverUrl,yt);
 assert.equal((await lookup("Song","Artist",{fallback:true})).coverUrl,alternate);
});


test("persistent artwork cache separates entity types and preserves display-only restrictions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-artwork-cache-"));
  try {
    const cacheFile = path.join(dir, "discover.json");
    const artistCover = "https://lh3.googleusercontent.com/portrait=w256-h256-l90-rj";
    const trackCover = "https://lh3.googleusercontent.com/track=w256-h256-l90-rj";
    let calls = 0;
    const setup = () => {
      const handlers = new Map();
      const lifecycle=registerDiscoverIpc({ handle: (name, handler) => handlers.set(name, handler) }, {
        cacheFile, getSongs: () => [], getSettings: () => ({ discoverEnabled: true }),
        searchYouTubeArtwork: async (kind) => {
          calls++;
          return kind === "artist"
            ? [{ id: "ytmusic:UCabcdefghijklmnopqrstuv", title: "Same", coverUrl: artistCover }]
            : [{ title: "Same", artist: "Same", coverUrl: trackCover }];
        }
      });
      const get=(kind, artist) => handlers.get("discover:get")({}, { artwork: { kind, title: "Same", artist } });
      return {get,close:lifecycle.close};
    };
    const {get,close} = setup();
    assert.equal((await get("artist", "Same")).coverUrl, artistCover);
    assert.equal((await get("recording", "Same")).coverUrl, trackCover);
    close();
    const {get:restart,close:closeRestart} = setup();
    assert.equal((await restart("artist", "Same")).coverUrl, artistCover);
    assert.equal((await restart("recording", "Same")).coverUrl, trackCover);
    assert.equal(calls, 2);
    closeRestart();
    const { validArtworkResult, safeProviderCover } = require("../../electron/runtime/remote-cover.cjs");
    const displayOnly = "https://e-cdns-images.dzcdn.net/images/cover/123456789abcdef0123456789abcdef0/250x250-000000-80-0-0.jpg";
    assert.equal(validArtworkResult({ coverUrl: displayOnly }), true);
    assert.equal(safeProviderCover(displayOnly), "");
    assert.equal(validArtworkResult({ coverUrl: "https://evil.test/cover.jpg" }), false);
    assert.equal(validArtworkResult({ coverUrl: artistCover, coverAlternatives: ["file:///private"] }), false);
    assert.equal(validArtworkResult({ coverUrl: artistCover, status: "off" }), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("identified artwork never substitutes another catalog recording with the same title", async () => {
  const { matchMusicArtwork } = require("../../electron/discover/artwork.cjs");
  const same = {title:"Song",artist:"Artist",album:"Album",durationMs:123000};
  const first={...same,id:"ytmusic:abcdefghijk", coverUrl:"https://lh3.googleusercontent.com/first=w256-h256-l90-rj"};
  const second={...same,id:"ytmusic:lmnopqrstuv", coverUrl:"https://lh3.googleusercontent.com/second=w256-h256-l90-rj"};
  assert.equal(matchMusicArtwork([first,second],"Song","Artist",{providerId:second.id,album:"Album",durationMs:123000}).coverUrl,second.coverUrl);
  assert.deepEqual(matchMusicArtwork([first],"Song","Artist",{providerId:second.id}),{});
  assert.deepEqual(matchMusicArtwork([first],"Song","Artist",{providerId:first.id,durationMs:999000}),{});
  const handlers = new Map();
  registerDiscoverIpc({handle:(name,handler)=>handlers.set(name,handler)},{
    getSongs:()=>[],getSettings:()=>({discoverEnabled:true}),searchYouTubeArtwork:async()=>[first,second]
  });
  const get = providerId => handlers.get("discover:get")({}, {artwork:{title:"Song",artist:"Artist",providerId}});
  assert.equal((await get(first.id)).coverUrl,first.coverUrl);
  assert.equal((await get(second.id)).coverUrl,second.coverUrl);
  assert.equal((await get("ytmusic:12345678901")).coverUrl,undefined);
});

 test("artwork cache separates transient failures from confirmed misses and invalidates failures on credential change",async()=>{
  let clock=1000,calls=0,mode="offline";const settings={discoverEnabled:true,lastfmApiKey:""};
  const handlers=new Map();const coverUrl="https://lh3.googleusercontent.com/abc=w256-h256-l90-rj";
  registerDiscoverIpc({handle:(name,handler)=>handlers.set(name,handler)},{getSongs:()=>[],getSettings:()=>settings,now:()=>clock,
    searchYouTubeArtwork:async()=>{calls++;if(mode==="offline")throw Error("offline");return mode==="ready"?[{title:"Track",artist:"Artist",coverUrl}]:[];}});
  const get=()=>handlers.get("discover:get")({},{artwork:{title:"Track",artist:"Artist",primaryOnly:true}});
  assert.equal((await get()).outcome,"unavailable");const failedCalls=calls;
  await get();assert.equal(calls,failedCalls);
  clock+=15001;mode="missing";assert.equal((await get()).outcome,undefined);const missedCalls=calls;
  await get();assert.equal(calls,missedCalls);
  mode="ready";settings.lastfmApiKey=KEY;
  assert.equal((await get()).coverUrl,coverUrl);assert.ok(calls>missedCalls);
  const warmCalls=calls,start=performance.now();await get();assert.equal(calls,warmCalls);
  console.log("[artwork-cache] warm metadata ms="+(performance.now()-start).toFixed(3)+" providerRequests=0");
 });

 test("Last.fm album reuse requires verified recording and release identity",async()=>{
  const {createArtworkLookup}=require("../../electron/discover/artwork.cjs");
  const id="12345678-1234-1234-1234-123456789abc";
  const coverUrl="https://lastfm.freetls.fastly.net/i/u/300x300/0123456789abcdef0123456789abcdef.jpg";
  const lookup=createArtworkLookup(null,Date.now,async(title,artist)=>({name:title,artist:{name:artist},album:{mbid:title==="Live"?"22345678-1234-1234-1234-123456789abc":id,title:"Album",artist:"Artist",image:title==="First"?[{"#text":coverUrl}]:[]}}));
  assert.equal((await lookup("First","Artist")).coverUrl,coverUrl);
  assert.equal((await lookup("Second","Artist")).coverUrl,coverUrl);
  assert.notEqual((await lookup("Live","Artist")).coverUrl,coverUrl);
 });
 test("Last.fm migrates legacy public answers, batches writes and does not keep credential-scoped misses across changes",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"localtify-lastfm-cache-"));
  try{
    let clock=1000,calls=0;
    const file=path.join(dir,"cache.json");
    const key="track.getinfo?track=Song&artist=Artist&autocorrect=0";
    fs.writeFileSync(file,JSON.stringify({[key]:{at:clock,data:{track:{name:"Song"}}}}));
    const fetch=async()=>{calls++;return {ok:true,json:async()=>({error:6})};};
    const client=createLastfmClient({apiKey:KEY,cacheFile:file,fetch,now:()=>clock,wait:async()=>{}});
    assert.equal((await client.trackInfo("Song","Artist")).name,"Song");assert.equal(calls,0);
    await Promise.all([client.trackInfo("Missing","Artist"),client.trackInfo("Missing","Artist")]);assert.equal(calls,1);
    client.flush();
    const next=createLastfmClient({apiKey:"ffffffffffffffffffffffffffffffff",cacheFile:file,fetch,now:()=>clock,wait:async()=>{}});
    await next.trackInfo("Missing","Artist");assert.equal(calls,2);
    await next.trackInfo("Song","Artist");assert.equal(calls,2);
    next.flush();
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 });

test("catalog-first recommendations attach exact artwork with one artist query and publish before slower groups",async()=>{
  const coverUrl="https://lh3.googleusercontent.com/fixture=w256-h256-l90-rj";
  const calls=[],partials=[];
  let release;
  const client=fakeClient({
    similarArtists:async()=>[{name:"Fast Artist",match:.9},{name:"Slow Artist",match:.7}],
    topTracks:async name=>name==="Slow Artist"?new Promise(resolve=>{release=resolve;}):
      name==="Fast Artist"?["One","Two","Three","One (Live)"].map(title=>({title,artist:name,url:"https://www.last.fm/music/Fast+Artist"})):[]
  });
  let first;
  const initial=new Promise(resolve=>{first=resolve;});
  const pending=discover({songs:[{title:"Owned",artist:"Seed",playCount:10}],client,now:NOW,
    catalog:async name=>{calls.push(name);return ["One","Two","Three"].map((title,index)=>({id:"ytmusic:abcdefghij"+index,title,artist:name,album:"Album",durationMs:180000,coverUrl}));},
    onProgress:result=>{partials.push(result);first(result);}
  });
  const early=await initial;
  assert.equal(early.partial,true);assert.equal(early.artists[0].topTracks.filter(track=>track.coverUrl).length,3);
  assert.equal(early.artists[0].topTracks[3].coverUrl,undefined,"live recording must not receive studio artwork");
  assert.equal(early.artists[0].topTracks[0].providerId,"ytmusic:abcdefghij0");
  assert.deepEqual(calls,["Fast Artist"]);
  release([{title:"Slow Song",artist:"Slow Artist"}]);
  const final=await pending;
  assert.equal(final.partial,undefined);assert.equal(final.artists.length,2);assert.equal(partials.length,1);
  assert.deepEqual(calls,["Fast Artist","Slow Artist"]);
});
test("catalog enrichment rejects conflicting versions, artists and ambiguous catalog identities",()=>{
  const {enrichCatalogTrack}=require("../../electron/discover/artwork.cjs");
  const track={title:"Song",artist:"Artist",durationMs:180000};
  const candidate={id:"ytmusic:abcdefghijk",title:"Song",artist:"Artist",durationMs:180000,coverUrl:"https://lh3.googleusercontent.com/fixture=w256-h256-l90-rj"};
  assert.equal(enrichCatalogTrack(track,[candidate]).coverUrl,candidate.coverUrl);
  for(const rows of [[{...candidate,title:"Song (Remix)"}],[{...candidate,artist:"Other"}],[{...candidate,durationMs:220000}],[candidate,{...candidate,id:"ytmusic:abcdefghijl"}]])assert.deepEqual(enrichCatalogTrack(track,rows),track);
});

test("artist catalog batch reuses existing catalog results and only queries the documented grouped endpoint for missing tracks",async()=>{
  const {createMusicBrainzClient}=require("../../electron/musicbrainz/client.cjs");
  const calls=[];
  const client=createMusicBrainzClient({userAgent:"Localtify tests",minIntervalMs:0,fetchImpl:async url=>{calls.push(new URL(url));return {ok:true,headers:new Headers(),json:async()=>({recordings:[]})};}});
  await client.searchRecordingBatch("Artist",["Song","Song","Live (2019)"],{background:true});
  assert.equal(calls.length,1);
  assert.equal(calls[0].searchParams.get("query"),'artist:"Artist" AND (recording:"Live (2019)" OR recording:"Song")');
  const {enrichCatalogTrack}=require("../../electron/discover/artwork.cjs");
  const track={title:"Song",artist:"Artist"},id="12345678-1234-1234-1234-123456789abc",release="22345678-1234-1234-1234-123456789abc";
  const candidate={id,title:"Song","artist-credit":[{name:"Artist"}],releases:[{id:release,title:"Album","cover-art-archive":{front:true}}]};
  assert.equal(enrichCatalogTrack(track,[candidate]).providerId,id);
  assert.equal(enrichCatalogTrack(track,[candidate]).coverUrl,"https://coverartarchive.org/release/"+release+"/front-250");
  const provisional=enrichCatalogTrack(track,[{...candidate,releases:[{id:release,title:"Album"}]}]);
  assert.equal(provisional.recordingId,id);assert.equal(provisional.providerId,undefined);
  assert.equal(provisional.coverUrl,"https://coverartarchive.org/release/"+release+"/front-250");
  assert.deepEqual(enrichCatalogTrack(track,[{...candidate,releases:[{id:release,title:"Album","cover-art-archive":{front:false}}]}]),track);
  await client.searchRecordingBatch("Artist",[{title:"Song",recordingId:id},"Other"],{background:true});
  assert.ok(calls[1].searchParams.get("query").includes("rid:"+JSON.stringify(id)));
  await client.searchRecordingBatch("Artist",[{recordingId:id},{recordingId:release}],{background:true});
  assert.equal(calls[2].searchParams.get("query"),`(rid:"${id}" OR rid:"${release}")`);
  assert.equal(calls[2].searchParams.get("limit"),"10");
});

test("expired background catalog batch never starts another provider request",async()=>{
  const {createMusicBrainzClient}=require("../../electron/musicbrainz/client.cjs");let calls=0;
  const client=createMusicBrainzClient({userAgent:"Localtify tests",fetchImpl:async()=>{calls++;return {ok:true,headers:new Headers(),json:async()=>({recordings:[]})};}});
  await assert.rejects(client.searchRecordingBatch("Artist",["One","Two"],{background:true,deadlineAt:Date.now()-1}));
  assert.equal(calls,0);
});

test("queued batch expiry does not wait for unrelated metadata or issue an expired request",async()=>{
  const {createMusicBrainzClient}=require("../../electron/musicbrainz/client.cjs");let finish,calls=0;
  const client=createMusicBrainzClient({userAgent:"Localtify tests",minIntervalMs:0,fetchImpl:async()=>{calls++;return new Promise(resolve=>{finish=resolve;});}});
  const blocking=client.searchRecordings("Blocking","Artist");
  await assert.rejects(client.searchRecordingBatch("Artist",["One","Two"],{background:true,deadlineAt:Date.now()+20}));
  assert.equal(calls,1);finish({ok:true,headers:new Headers(),json:async()=>({recordings:[]})});await blocking;
});
test("recommendation refresh retains verified unchanged artwork but not conflicting identities",()=>{
  const {reuseRecommendationArtwork}=require("../../electron/discover/recommend.cjs");
  const coverUrl="https://lh3.googleusercontent.com/fixture=w256-h256-l90-rj",track={title:"Track",artist:"Artist",url:"https://last.fm/music/Artist",providerId:"ytmusic:abcdefghijk",durationMs:180000,coverUrl};
  const result={status:"ready",artists:[],tracks:[{title:track.title,artist:track.artist,url:track.url}]};
  const previous={...result,tracks:[track]};
  assert.equal(reuseRecommendationArtwork(result,previous).tracks[0].coverUrl,coverUrl);
  assert.equal(reuseRecommendationArtwork({...result,tracks:[{...result.tracks[0],durationMs:220000}]},previous).tracks[0].coverUrl,undefined);
});


test("primary public artwork avoids authenticated Last.fm requests",async()=>{
  const {createArtworkLookup}=require("../../electron/discover/artwork.cjs");
  let authenticated=0;
  const coverUrl="https://e-cdns-images.dzcdn.net/images/cover/0123456789abcdef0123456789abcdef/250x250-000000-80-0-0.jpg";
  const lookup=createArtworkLookup(null,Date.now,async()=>{authenticated++;return null;},undefined,undefined,async()=>({coverUrl}));
  assert.equal((await lookup("song","artist")).coverUrl,coverUrl);
  assert.equal(authenticated,0);
});
test("specialist catalog preserves aliases and distinct versions without importing third-party images",async()=>{
  const {createVocaDbSearch,suitableVocaDbQuery}=require("../../electron/discover/vocadb.cjs");
  let calls=0;
  const search=createVocaDbSearch({spacingMs:0,fetchImpl:async(url)=>{
    calls++;assert.equal(new URL(url).hostname,"vocadb.net");
    return new Response(JSON.stringify({items:[{id:1,name:"Override",defaultName:"オーバーライド",names:[{value:"Oobaarai do"}],artistString:"Yoshida Yasei feat. Kasane Teto",songType:"Original",lengthSeconds:130,mainPicture:{url:"https://example.invalid/cover"}},{id:2,name:"Override",artistString:"Yoshida Yasei feat. Kasane Teto",songType:"Remix"}]}));
  }});
  assert.ok(suitableVocaDbQuery("重音テト"));assert.equal(suitableVocaDbQuery("Daft Punk"),false);
  const rows=await search("recording","オーバーライド");
  assert.equal(rows.length,2);assert.equal(rows[0].title,"オーバーライド");assert.equal(rows[0].durationMs,130000);
  assert.equal(rows[0].url,"https://vocadb.net/S/1");assert.equal(rows[0].coverUrl,undefined);assert.notEqual(rows[0].id,rows[1].id);
  assert.deepEqual(await search("recording","オーバーライド"),rows);assert.equal(calls,1);
});

test("specialist fallback does not displace existing catalog results or query unrelated artists",async()=>{
  const handlers=new Map(),settings={discoverEnabled:false};let calls=0,ordinary=[];
  registerDiscoverIpc({handle:(name,fn)=>handlers.set(name,fn)},{getSongs:()=>[],getSettings:()=>settings,musicBrainzClient:{searchCatalog:async()=>ordinary},searchVocaDb:async()=>{calls++;return [{id:"vocadb:1",title:"重音テト",artist:"",url:"https://vocadb.net/Ar/1"}];}});
  const search=term=>handlers.get("discover:get")({},{catalog:{kind:"artist",term}});
  assert.equal((await search("重音テト")).status,"off");assert.equal(calls,0);
  settings.discoverEnabled=true;
  await search("Daft Punk");assert.equal(calls,0);
  ordinary=[{id:"12345678-1234-1234-1234-123456789abc",name:"重音テト"}];
  assert.equal((await search("重音テト")).items[0].id,ordinary[0].id);assert.equal(calls,0);
  ordinary=[];assert.equal((await search("重音テト")).items[0].id,"vocadb:1");assert.equal(calls,1);
});

test("Discover IPC enriches selected title-and-artist recommendations without recording IDs",async()=>{
  const handlers=new Map(),settings={discoverEnabled:true,lastfmApiKey:"1234567890abcdef1234567890abcdef"};
  const calls=[];const mbid="12345678-1234-1234-1234-123456789abc",release="22345678-1234-1234-1234-123456789abc";
  const fetch=async address=>{
    const u=new URL(address),method=u.searchParams.get("method"),artist=u.searchParams.get("artist");
    const result=method==="artist.getsimilar"?{similarartists:{artist:[{name:"Related Artist",match:"1",url:"https://www.last.fm/music/Related+Artist"}]}}:{toptracks:{track:artist==="Related Artist"?[{name:"Example",artist:{name:artist},url:"https://www.last.fm/music/Related+Artist/_/Example"}]:[]}};
    return new Response(JSON.stringify(result));
  };
  registerDiscoverIpc({handle:(name,fn)=>handlers.set(name,fn)},{getSongs:()=>[{title:"Owned",artist:"Seed Artist",playCount:10}],getSettings:()=>settings,fetch,musicBrainzClient:{searchRecordingBatch:async(name,tracks)=>{
    calls.push({name,tracks});return [{id:mbid,title:"Example","artist-credit":[{name:"Related Artist"}],releases:[{id:release,title:"Album","cover-art-archive":{front:true}}]}];
  }}});
  const result=await handlers.get("discover:get")({},{});
  assert.equal(result.status,"ready");assert.equal(calls.length,1);
  assert.equal(calls[0].tracks[0].recordingId,undefined);
  assert.equal(result.artists[0].topTracks[0].providerId,mbid);
  assert.equal(result.artists[0].topTracks[0].coverUrl,"https://coverartarchive.org/release/"+release+"/front-250");
});

test("resolved fallback artwork is reused on primary lookup and old misses expire",async()=>{
  const {createArtworkLookup}=require("../../electron/discover/artwork.cjs");
  let clock=1000,calls=0,ready=false;
  const coverUrl="https://lh3.googleusercontent.com/abc=w256-h256-l90-rj";
  const lookup=createArtworkLookup(null,()=>clock,undefined,undefined,async()=>{calls++;return ready?[{title:"Track",artist:"Artist",coverUrl}]:[];});
  assert.deepEqual(await lookup("Track","Artist",{primaryOnly:true}),{});
  const before=calls; await lookup("Track","Artist",{primaryOnly:true});assert.equal(calls,before);
  clock+=30001;ready=true;
  assert.equal((await lookup("Track","Artist",{fallback:true,retryPrimary:true})).coverUrl,coverUrl);
  const after=calls; assert.equal((await lookup("Track","Artist",{primaryOnly:true})).coverUrl,coverUrl);assert.equal(calls,after);
});

test("artwork title formatting tolerates verified artist prefixes and credit joiners, not different versions",()=>{
  const {matchMusicArtwork,enrichCatalogTrack}=require("../../electron/discover/artwork.cjs");
  const candidate={id:"ytmusic:abcdefghijk",title:"Artist — Song (Official Music Video)",artist:"Artist, Guest",coverUrl:"https://lh3.googleusercontent.com/abc=w256-h256-l90-rj"};
  const plain={...candidate,artist:"Artist"};
  assert.equal(matchMusicArtwork([plain],"Song","Artist").coverUrl,plain.coverUrl);
  assert.equal(enrichCatalogTrack({title:"Song",artist:"Artist"},[plain]).providerId,plain.id);
  assert.equal(matchMusicArtwork([{...candidate,title:"Song"}],"Song","Artist feat. Guest").coverUrl,candidate.coverUrl);
  assert.deepEqual(matchMusicArtwork([{...plain,title:"Song (slowed remix)"}],"Song (slowed)","Artist"),{});
  assert.deepEqual(matchMusicArtwork([plain],"Song","Artist, Guest"),{});
});

test("recording identity ranks verified credits, version, duration and release without arbitrary ties",()=>{
  const {evaluateRecording}=require("../../electron/discover/track-identity.cjs");
  const source={title:"Ｍｏｓｕ． (feat. KASANE TETO)",artist:"Shü",durationMs:180000};
  const correct={id:"ytmusic:abcdefghijk",title:"Mosu.",artist:"Shü, KASANE TETO",durationMs:180000};
  assert.equal(evaluateRecording(source,[correct]).status,"matched");
  assert.equal(evaluateRecording(source,[{...correct,title:"Mosu. (slowed)"}]).status,"unresolved");
  assert.equal(evaluateRecording(source,[{...correct,durationMs:200000}]).status,"unresolved");
  assert.equal(evaluateRecording(source,[correct,{...correct,id:"ytmusic:abcdefghij2"}]).status,"ambiguous");
  const known={...source,album:"Original Album"};
  assert.equal(evaluateRecording(known,[{...correct,album:"Other Album"},{...correct,id:"ytmusic:abcdefghij2",album:"Original Album"}]).candidate.id,"ytmusic:abcdefghij2");
});


test("recording matcher never drops featured credits",()=>{
  const {evaluateRecording}=require("../../electron/discover/track-identity.cjs");
  const source={title:"Song (feat. Guest)",artist:"Artist",durationMs:123000,artistCredits:[{name:"Artist",id:"ytmusic:UC1234567890123456789012"}]};
  const candidate={id:"ytmusic:abcdefghijk",title:"Song",artist:"Artist",durationMs:123000,artistCredits:source.artistCredits};
  assert.equal(evaluateRecording(source,[candidate]).status,"unresolved");
  assert.equal(evaluateRecording(source,[{...candidate,artist:"Artist, Guest",artistCredits:[...candidate.artistCredits,{name:"Guest"}]}]).status,"matched");
});


test("Discovery hide marks use complete structured or explicit credits without dropping unrelated bands", () => {
  const result={status:"ready",artists:[{name:"Aly & AJ",topTracks:[{title:"Duo Song",artist:"Aly & AJ"}]}],tracks:[
    {title:"Plain",artist:"Aly & AJ"},
    {title:"With Guest (feat. Guest)",artist:"Aly & AJ"},
    {title:"Real Guest",artist:"Public Duo",identity:{artistCredits:[{name:"Guest"},{name:"Other"}]}},
    {title:"Opaque",artist:"Aly & AJ; Guest",identity:{artistCredits:[{name:"Aly & AJ; Guest"}]}}
  ]};
  const visible=withoutOwned(result,{songs:[],hiddenArtists:["AJ","Guest"]});
  assert.equal(visible.artists.length,1);
  assert.deepEqual(visible.tracks.map(track=>track.title),["Plain","Opaque"]);
});

test("structured ownership and seeds honor original performer names, not ambiguous display strings", () => {
  const {libraryTaste}=require("../../electron/discover/recommend.cjs");
  const {notForMeTest}=require("../../electron/analysis/listening-signals.cjs");
  const own=[{artist:"A & B",title:"A song",artistCredits:[{name:"A"},{name:"B"}],playCount:12}];
  const taste=libraryTaste(own,notForMeTest([],["B"]));
  assert.deepEqual([...taste.ownedArtists],["a","b"]);
  assert.deepEqual(taste.seeds.map(seed=>seed.name),["A"]);
  const record={status:"ready",artists:[],tracks:[{title:"A song",artist:"A",identity:{artistCredits:[{name:"A"},{name:"B"}]}},{title:"Other",artist:"A & B"}]};
  assert.deepEqual(withoutOwned(record,{songs:own,hiddenArtists:[]}).tracks.map(t=>t.title),["Other"]);
});

test("cached shelves coalesce reads and refilter against the current library revision and preferences", async () => {
  let library = [{ title:"Seed Song", artist:"Seed", playCount:3 }], revision=1, reads=0, calls=0;
  let continueTracks, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const release = new Promise(resolve => { continueTracks = resolve; });
  const settings = { discoverEnabled:true, lastfmApiKey:KEY, notForMeArtists:[] };
  const handlers = new Map();
  const app = registerDiscoverIpc({handle:(name,fn)=>handlers.set(name,fn)},{
    getSettings:()=>settings, getSongsRevision:()=>revision, getSongs:()=>{ reads++; return library; },
    fetch:async url=>{
      calls++;
      if(new URL(url).searchParams.get("method")==="artist.getsimilar")return Response.json({similarartists:{artist:[]}});
      started();await release;
      return Response.json({toptracks:{track:[{name:"New purchase"},{name:"Unowned"}]}});
    }
  });
  try {
    const get = ()=>handlers.get("discover:get")({}, {});
    const pending = [get(),get()];
    await waiting;
    assert.equal(reads,1);
    library = [...library,{title:"New purchase",artist:"Seed"}];revision++;continueTracks();
    for(const result of await Promise.all(pending))assert.deepEqual(result.tracks.map(t=>t.title),["Unowned"]);
    assert.equal(reads,2,"two waiting consumers shared one refreshed ownership index");
    settings.notForMeArtists=["Seed"];
    assert.deepEqual((await get()).tracks,[]);
    settings.notForMeArtists=[];
    assert.deepEqual((await get()).tracks.map(t=>t.title),["Unowned"]);
    assert.equal(reads,2);assert.equal(calls,2);
  } finally { continueTracks();app.close(); }
});

test("ownership keeps substantive title suffixes and respects known recording IDs", () => {
  const mb="11234567-1234-1234-1234-123456789abc", other="21234567-1234-1234-1234-123456789abc";
  const result={status:"ready",artists:[],tracks:[
    {artist:"Example",title:"Prelude (Part I) [Official Audio]"},
    {artist:"Example",title:"Prelude (Part II)"},
    {artist:"Example",title:"Prelude (Live)"},
    {artist:"Example",title:"Alternate spelling",recordingId:mb},
    {artist:"Example",title:"Single",recordingId:other}
  ]};
  const songs=[{artist:"Example",title:"Prelude (Part I)"},{artist:"Example",title:"Single",sourceTrackId:"mb"+mb.replaceAll("-","")}];
  assert.deepEqual(withoutOwned(result,{songs}).tracks.map(t=>t.title),["Prelude (Part II)","Prelude (Live)","Single"]);
});

test("mixed successful, offline and bad-key lookups do not become a successful empty Discover result", async () => {
  const client=fakeClient({similarArtists:async name=>{
    if(name==="Loved Band")throw Error("offline");
    if(name==="Second Act")throw Object.assign(Error("Invalid key"),{code:"bad-key"});
    return [];
  },topTracks:async()=>[]});
  await assert.rejects(discover({songs,client,now:NOW}),{code:"bad-key"});
});

test("Last.fm shares Retry-After across artwork and foreground clients for one key without blocking cached hits", async()=>{
  const cooldowns=new Map();let clock=1000,calls=0;
  const fetch=async()=>{
    calls++;
    if(calls===2)return new Response("busy",{status:429,headers:{"Retry-After":"3600"}});
    return Response.json({similarartists:{artist:[{name:"Public Artist"}]}});
  };
  const options={apiKey:KEY,fetch,now:()=>clock,wait:async()=>{},cooldowns};
  const client=createLastfmClient(options), art=createLastfmClient({...options,artwork:true});
  assert.equal((await client.similarArtists("cached"))[0].name,"Public Artist");
  await assert.rejects(art.trackInfo("a","b"),{code:"rate-limited"});
  await assert.rejects(createLastfmClient(options).similarArtists("other"),{code:"rate-limited"});
  assert.equal((await client.similarArtists("cached"))[0].name,"Public Artist");
  assert.equal(calls,2);
  const independent=createLastfmClient({...options,apiKey:"ffffffffffffffffffffffffffffffff"});
  await independent.similarArtists("other");clock+=3599999;
  await assert.rejects(client.similarArtists("other"),{code:"rate-limited"});
  assert.equal(calls,3);clock++;await client.similarArtists("other");assert.equal(calls,4);
});
