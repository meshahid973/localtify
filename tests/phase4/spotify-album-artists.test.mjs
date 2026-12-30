import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { shapeSpotifyTrack } = require("../../electron/runtime/spotify-normalize.cjs");
const { createLibraryImportRuntime } = require("../../electron/runtime/library-import.cjs");
const { createBootstrapHandler } = require("../../electron/runtime/bootstrap.cjs");
const { normalizeRequest } = require("../../electron/download-jobs.cjs");
const id = "0123456789abcdefghijkl";
const release = { name: "One album", album_type: "album", artists: [{ name: "A" }] };
const track = (artist, album = release) => shapeSpotifyTrack({ id, name: "Track", artists: artist ? [{name:artist}] : [], album });

test("opening a library does not rewrite minority guests, manual edits, or listening history", async () => {
  const songs = ["A", "A", "Verified guest", "My edited credit", "unknown artist"].map((artist, i) => ({
    id: String(i), artist, album: release.name, filePath: "/synthetic/spotify_" + i + ".mp3",
    sourceTrackId: String(i), sourceUrl: "https://open.spotify.com/track/" + i, playCount: i + 1
  }));
  const before = structuredClone(songs);
  const bootstrap = createBootstrapHandler({yieldToMainLoop:async()=>{}, backfillGenres:()=>{}, scheduleCoverWarmup:()=>{},
    listSongs:()=>songs, getSettings:()=>({}), getPlaylists:()=>[], getDiagnostics:()=>({}),
    repairImportedArtists:()=>assert.fail("Bootstrap must not rewrite existing credits")});
  assert.deepEqual((await bootstrap({}, {includeDiagnostics:false})).songs, before);
});

test("only the current release's single, explicit artist can supply a missing credit", () => {
  assert.equal(track("").albumArtist, "A");
  assert.equal(shapeSpotifyTrack({ id, name:"Inside", artists:[] }, release).albumArtist, "A");
  for (const album of [
    { ...release, album_type:"compilation" }, { ...release, album_type:"" }, { ...release, artists:[] },
    { ...release, artists:[{name:"Various Artists"}] }, { ...release, artists:[{name:"A"},{name:"B"}] }
  ]) {
    assert.equal(track("",album).albumArtist,"");
    assert.equal(shapeSpotifyTrack({ id, name:"Inside", artists:[], album },release).albumArtist,"");
  }
  const shaped = track("");
  const request = normalizeRequest({source:"spotify", url:shaped.spotifyUrl, track:shaped, folder:os.tmpdir()});
  assert.equal(request.track.albumArtist, "A");
});

test("new imports never use neighboring songs, filename prefixes or uploader aliases as recording credits", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"localtify-credit-"));
  const importer = createLibraryImportRuntime({getSongs:()=>assert.fail("Neighbors are not credit evidence"), cacheSpotifyCoverImage:async()=>""});
  const importTrack = (file, shaped) => importer.makeSongFromFileWithExactSpotifyTrack(path.join(dir,file), shaped, [], new Set(), { matchedArtist:"Uploader Official" });
  try {
    assert.equal((await importTrack("spotify_" + id + " - Track.flac", track("Verified guest"))).artist,"Verified guest");
    assert.equal((await importTrack("spotify_" + id + " - Track.flac", track(""))).artist,"A");
    assert.equal((await importTrack("Unrelated person - Track.flac", track("",{...release,artists:[]}))).artist, "unknown artist");

    // FLAC metadata only, no audio. A real file-level performer outranks an album fallback.
    const info = Buffer.alloc(34); info.writeUInt16BE(4096); info.writeUInt16BE(4096,2);
    info.writeBigUInt64BE((44100n<<44n) | (15n<<36n) | 44100n, 10);
    const le = n => { const value = Buffer.alloc(4); value.writeUInt32LE(n); return value; };
    const values = ["ARTIST=Tagged guest","ALBUMARTIST=Tagged release","TRACKNUMBER=7","DISCNUMBER=2","DATE=2021"].map(value => Buffer.from(value));
    const tags = Buffer.concat([le(0),le(values.length),...values.flatMap(value=>[le(value.length),value])]);
    const header = Buffer.alloc(4); header[0]=0x84; header.writeUIntBE(tags.length, 1, 3);
    fs.writeFileSync(path.join(dir,"tagged.flac"), Buffer.concat([Buffer.from("fLaC"),Buffer.from([0,0,0,34]),info,header,tags]));
    const tagged = await importTrack("tagged.flac",track(""));
    assert.deepEqual([tagged.artist,tagged.albumArtist,tagged.track,tagged.disc,tagged.year],["Tagged guest","Tagged release",7,2,"2021"]);
    assert.equal((await importTrack("tagged.flac",track("Verified guest"))).artist,"Verified guest");
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
