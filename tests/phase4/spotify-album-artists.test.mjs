import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { albumArtistFromMates, planAlbumArtistRepairs, createSpotifyAlbumArtistRepair } = require("../../electron/runtime/spotify-album-artists.cjs");

const dir = "/music/downloads";
const spotify = (id, title, artist, album = "Currents") => ({
  id, title, artist, album, filePath: `${dir}/spotify_${id} - ${title}.mp3`,
  sourceTrackId: id, sourceUrl: `https://open.spotify.com/track/${id}`
});
const local = (id, title, artist, album) => ({ id, title, artist, album, filePath: `${dir}/${title}.mp3` });

const currents = [
  spotify("a", "Nangs", "Tame Impala"), spotify("b", "Eventually", "Tame Impala"), spotify("c", "Past Life", "Tame Impala"),
  spotify("d", "Gossip", "Gossip Music Official"), spotify("e", "Let It Happen", "unknown artist")
];

test("Spotify imports that disagree with their album get the album's artist", () => {
  const plan = planAlbumArtistRepairs([
    ...currents,
    local("y1", "HALO", "Yves", "NAIL"), local("y2", "birth", "Yves", "NAIL"), local("y3", "It", "Yves", "NAIL"),
    spotify("x", "It", "CHASE ATLANTIC", "NAIL")
  ]);
  assert.deepEqual(plan.map((item) => [item.id, item.artist]).sort(), [["d", "Tame Impala"], ["e", "Tame Impala"], ["x", "Yves"]]);
});

test("real collaborations, local files and albums without a clear artist are left alone", () => {
  const feedTheBeast = [
    spotify("k1", "uhoh", "Kim Petras", "Feed the Beast"), spotify("k2", "Claws", "Kim Petras", "Feed the Beast"),
    spotify("k3", "Unholy", "Sam Smith & Kim Petras", "Feed the Beast"),
    local("k4", "Odd", "Someone Else", "Feed the Beast")
  ];
  const soundtrack = [spotify("s1", "One", "Artist A", "OST"), spotify("s2", "Two", "Artist B", "OST"), spotify("s3", "Three", "Artist C", "OST")];
  assert.deepEqual(planAlbumArtistRepairs([...feedTheBeast, ...soundtrack]), []);
});

test("a download whose Spotify page has no artist borrows it from its album-mates", () => {
  const tracks = [
    { albumName: "Currents", artist: "Tame Impala" }, { albumName: "Currents", artist: "Tame Impala" },
    { albumName: "Currents", artist: "" }, { albumName: "Other", artist: "Someone" }
  ];
  assert.equal(albumArtistFromMates({ album: "Currents", filePath: `${dir}/x.mp3`, tracks, songs: [] }), "Tame Impala");
  assert.equal(albumArtistFromMates({ album: "Currents", filePath: `${dir}/x.mp3`, tracks: [], songs: currents }), "Tame Impala");
  assert.equal(albumArtistFromMates({ album: "Lonely", filePath: `${dir}/x.mp3`, tracks: [{ albumName: "Lonely", artist: "One" }], songs: [] }), "");
});

test("the library repair runs once and skips songs edited since it was planned", () => {
  const songs = new Map(currents.map((song) => [song.id, { ...song }]));
  let settings = {};
  const patched = [];
  const run = createSpotifyAlbumArtistRepair({
    getSettings: () => settings, saveSettings: (patch) => { settings = { ...settings, ...patch }; },
    getSongs: () => [...songs.values()], getSong: (id) => songs.get(id),
    patchSong: (id, patch) => { patched.push([id, patch.artist]); Object.assign(songs.get(id), patch); return true; },
    logger: { log() {} }
  });
  assert.equal(run(), 2);
  assert.deepEqual(patched.sort(), [["d", "Tame Impala"], ["e", "Tame Impala"]]);
  songs.get("d").artist = "My Own Edit";
  assert.equal(run(), 0, "a finished repair never overrides later edits");
  assert.equal(songs.get("d").artist, "My Own Edit");
});
