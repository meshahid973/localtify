import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { runInNewContext } from "node:vm";

const read = (path) => fs.readFileSync(path, "utf8");
const playable = (song) => !!song && Boolean(song.filePath || song.url) && song.fileExists !== false;
const prettyTitle = (value) => String(value || "").toLowerCase().trim();
const exports = {};
const { outputText } = ts.transpileModule(read("src/features/albums/album.runtime.ts"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
});
const dependencies = {
  "../library/library.utils": { isPlayableSong: playable },
  "../../shared/storage/localStorage": { makeLocalId: () => "test" },
  "../search/search.utils": { prettyTitle, prettyMeta: (s) => s },
  "../covers/Cover": { getCardCoverUrl: () => "" },
  "../covers/cover.ambient": { getRendererSafeImageUrl: (s) => s || "" },
  "../artists/artistCredits": (() => {
    const credits = {};
    runInNewContext(ts.transpileModule(read("src/features/artists/artistCredits.ts"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText, { exports: credits });
    return credits;
  })()
};
runInNewContext(outputText, {
  exports,
  require(name) {
    if (!Object.hasOwn(dependencies, name)) throw new Error("Unexpected dependency: " + name);
    return dependencies[name];
  }
});

const song = (id, patch = {}) => ({
  id: String(id), title: "Track " + id, artist: "Artist " + (id % 23),
  album: "Album " + (id % 37), filePath: "/music/" + id + ".flac",
  dateAdded: "2026-10-01T00:00:00.000Z", duration: 90 + id % 130,
  playCount: 0, fileExists: true, ...patch
});
const ids = (items) => Array.from(items, (s) => s.id);

function reference(items, query, selectedIds, limit) {
  const selected = new Set(selectedIds);
  return items.filter(playable)
    .filter((entry) => exports.albumSongSearchMatches(entry, query))
    .sort((a, b) => (selected.has(a.id) ? 0 : 1) - (selected.has(b.id) ? 0 : 1)
      || prettyTitle(a.title).localeCompare(prettyTitle(b.title)))
    .slice(0, limit);
}

test("album editor bounded selection preserves title order, selected priority, and stable ties", () => {
  const songs = Array.from({ length: 12000 }, (_, id) =>
    song(id, { title: "Track " + id % 43, fileExists: id % 53 !== 0 })
  );
  const selected = ["77", "90", "13", "111", "11999"];
  for (const query of ["", "track", "artist 1", "album 9", "absent"]) {
    for (const limit of [0, 1, 10, 80, 140]) {
      assert.deepEqual(
        ids(exports.pickAlbumDraftSearchResults(songs, query, selected, limit)),
        ids(reference(songs, query, selected, limit)),
        "query " + query + " limit " + limit
      );
    }
  }
  assert.deepEqual(ids(exports.pickAlbumDraftSearchResults(songs, "track", selected, 80)),
    ids(exports.pickAlbumDraftSearchResults(songs, "track", selected, 80)));
});

test("manual album totals stay accurate without spread argument limits", () => {
  const songs = Array.from({ length: 6000 }, (_, id) => song(id, {
    dateAdded: id === 5999 ? "2026-10-17T00:00:00.000Z" : "2026-10-01T00:00:00.000Z"
  }));
  const byId = new Map(songs.map((entry) => [entry.id, entry]));
  const manual = [{
    id: "long-album", title: "Many tracks", artist: "Artist", year: null,
    songIds: songs.map((entry) => entry.id), createdAt: 0, updatedAt: 1,
    coverUrl: "", sourceType: "manual"
  }];
  const list = exports.buildManualAlbumEntries(manual, byId);
  assert.equal(list.length, 1);
  assert.equal(list[0].trackCount, songs.length);
  assert.equal(list[0].latestAdded, Date.parse("2026-10-17T00:00:00.000Z"));
  assert.equal(list[0].totalDuration, songs.reduce((sum, entry) => sum + entry.duration, 0));
  assert.equal(list[0].songs[0].id, "0");
});

test("album editor does not search and sort songs while closed", () => {
  const controller = read("src/features/albums/useAlbumsController.ts");
  assert.match(controller, /albumBuilderOpen \? pickAlbumDraftSearchResults\(songs, deferredAlbumDraftSearch, albumDraftSongIds\) : \[\]/);
  assert.match(controller, /\[albumBuilderOpen, songs, deferredAlbumDraftSearch, albumDraftSongIds\]/);
});

test("tagged albums group tracks and preserve track totals", () => {
  const songs = [
    song(1, {album:"First Record",artist:"Mika",coverPath:"/covers/one.jpg",duration:100}),
    song(2, {album:"First Record",artist:"Mika",duration:120}),
    song(3, {album:"Second Record",artist:"Mika",duration:130}),
    song(4, {album:"unknown album",artist:"Mika",duration:100})
  ];
  const records=exports.buildLocalAlbumEntries(songs);
  assert.equal(records.length,2);
  const first=records.find(record=>record.title==="First Record");
  assert.ok(first);
  assert.equal(first.trackCount,2);
  assert.equal(first.totalDuration,220);
  assert.deepEqual(ids(first.songs),["1","2"]);
  assert.equal(first.coverSong.id,"1");
});

test("compilation tracks in one folder form one album in track order", () => {
  const tracks = [
    song(1, { album: "Soundtrack", artist: "Singer A", filePath: "/music/Soundtrack/02 - Finale.flac", duration: 180 }),
    song(2, { album: "Soundtrack", artist: "Singer B", filePath: "/music/Soundtrack/01 - Opening.flac", duration: 120 }),
    song(3, { album: "Another", artist: "Singer C", filePath: "/music/Soundtrack/03 - Other.flac" })
  ];
  const albums = exports.buildLocalAlbumEntries(tracks);
  assert.equal(albums.length, 2);
  const soundtrack = albums.find(item => item.title === "Soundtrack");
  assert.ok(soundtrack);
  assert.equal(soundtrack.artist, "Various Artists");
  assert.equal(soundtrack.trackCount, 2);
  assert.deepEqual(ids(soundtrack.songs), ["2", "1"]);
});

test("same-title albums in separate artist folders stay distinct", () => {
  const tracks = [
    song(1, { album: "Greatest Hits", artist: "Singer A", filePath: "/music/A/01.flac" }),
    song(2, { album: "Greatest Hits", artist: "Singer B", filePath: "/music/B/01.flac" }),
    song(3, { album: "Greatest Hits", artist: "Singer A", filePath: "/music/A/02.flac" })
  ];
  const albums = exports.buildLocalAlbumEntries(tracks);
  assert.equal(albums.length, 2);
  assert.equal(albums.find(item => item.artist === "Singer A")?.trackCount, 2);
});

test("non-Latin album titles have distinct stable identities", () => {
  const albums = exports.buildLocalAlbumEntries([
    song(1, { artist: "A", album: "夜空" }),
    song(2, { artist: "A", album: "春風" })
  ]);
  assert.equal(albums.length, 2);
  assert.notEqual(albums[0].id, albums[1].id);
});

test("Unicode marks keep distinct albums and POSIX paths keep their case", () => {
  assert.notEqual(exports.albumKeyPart("दिन"), exports.albumKeyPart("दीन"));
  const albums = exports.buildLocalAlbumEntries([
    song(1, { artist: "Artist", album: "दिन" }),
    song(2, { artist: "Artist", album: "दीन" })
  ]);
  assert.equal(albums.length, 2);
  assert.notEqual(exports.normalizeFolderAlbumPathKey("/music/Record"), exports.normalizeFolderAlbumPathKey("/music/record"));
  assert.equal(exports.normalizeFolderAlbumPathKey("C:\\Music\\Record"), exports.normalizeFolderAlbumPathKey("c:\\music\\record"));
});

test("custom album artwork takes priority over embedded track artwork", () => {
  const track = song(1, { coverSource: "embedded", coverPath: "/music/embedded.png" });
  const selected = "https://example.com/custom.png";
  const cover = exports.pickManualAlbumCoverSong({
    id: "manual", title: "Album", artist: "Artist", songIds: [track.id],
    coverUrl: selected, coverPath: "/music/embedded.png", sourceType: "manual"
  }, [track]);
  assert.equal(cover.coverUrl, selected);
});

test("album edit preserves missing IDs and ignores stale cover picks", () => {
  const controller = read("src/features/albums/useAlbumsController.ts");
  assert.match(controller, /setAlbumDraftSongIds\(\[\.\.\.new Set\(manual\.songIds\)\]\)/);
  assert.match(controller, /albumBuilderMode === "edit" \? \[\.\.\.new Set\(albumDraftSongIds\)\] : playableSongIds/);
  assert.match(controller, /if \(request !== albumCoverRequestRef\.current\) return/);
  assert.match(controller, /function deleteEditingManualAlbum\(\)/);
});

test("guest credits keep album tracks on one album by the lead artist", () => {
  const tracks = [
    song(1, { album: "Wallsocket", artist: "underscores", filePath: "/music/ws/01.flac" }),
    song(2, { album: "Wallsocket", artist: "underscores feat. gabby start", filePath: "/music/ws/02.flac" }),
    song(3, { album: "Wallsocket", artist: "underscores feat. henhouse!", filePath: "/music/ws/03.flac" })
  ];
  const albums = exports.buildLocalAlbumEntries(tracks);
  assert.equal(albums.length, 1);
  assert.equal(albums[0].albumArtist, "underscores");
  assert.equal(albums[0].trackCount, 3);
});

test("one duet or untagged track does not turn an artist's album into Various Artists", () => {
  const dir = "/music/Kim Petras/Feed the Beast/";
  const tracks = [
    ...Array.from({ length: 12 }, (_, i) => song(100 + i, { album: "Feed the Beast", artist: "Kim Petras", filePath: dir + i + ".mp3" })),
    song(120, { album: "Feed the Beast", artist: "Kim Petras with Nicki Minaj", filePath: dir + "a.mp3" }),
    song(121, { album: "Feed the Beast", artist: "Sam Smith & Kim Petras", filePath: dir + "b.mp3" }),
    song(122, { album: "Feed the Beast", artist: "unknown artist", filePath: dir + "c.mp3" })
  ];
  const albums = exports.buildLocalAlbumEntries(tracks);
  assert.equal(albums.length, 1);
  assert.equal(albums[0].albumArtist, "Kim Petras");
  assert.equal(albums[0].trackCount, 15);

  const madvillainy = exports.buildLocalAlbumEntries([
    ...Array.from({ length: 5 }, (_, i) => song(200 + i, { album: "Madvillainy", artist: i ? "Madvillain" : "Madvillain feat. MED", filePath: "/music/mv/" + i + ".mp3" })),
    song(210, { album: "Madvillainy", artist: "Madlib & MF DOOM", filePath: "/music/mv/x.mp3" })
  ]);
  assert.deepEqual(Array.from(madvillainy, (album) => album.albumArtist), ["Madvillain"]);
});

test("a real compilation with no main artist stays Various Artists", () => {
  const artists = ["Artist A", "Artist B", "Artist C feat. Artist A", "Artist D", "Artist E"];
  const albums = exports.buildLocalAlbumEntries(artists.map((artist, i) =>
    song(300 + i, { album: "Soundtrack", artist, filePath: "/music/Soundtrack/" + i + ".mp3" })));
  assert.equal(albums.length, 1);
  assert.equal(albums[0].albumArtist, "Various Artists");
});


test("ambiguous band names neither credit phantom performers nor collapse same-title albums", () => {
  const tracks=[
    song(1,{album:"Shared title",artist:"Aly & AJ",filePath:"/music/duo/01.flac"}),
    song(2,{album:"Shared title",artist:"Aly & AJ feat. Guest",filePath:"/music/duo/02.flac"}),
    song(3,{album:"Shared title",artist:"Aly",filePath:"/music/solo/01.flac"}),
    song(4,{album:"Shared title",artist:"Aly & AJ",albumArtist:"Aly & AJ",filePath:"/music/duo/03.flac"})
  ];
  const list=exports.buildLocalAlbumEntries(tracks);
  assert.equal(list.length,2);
  assert.deepEqual(ids(list.find(a=>a.albumArtist==="Aly & AJ").songs),["1","2","4"]);
  assert.deepEqual(ids(list.find(a=>a.albumArtist==="Aly").songs),["3"]);
});

test("explicit album artist anchors partly tagged tracks in a dedicated release without rewriting credits", () => {
  const title = "A Soundtrack";
  const songs = [
    song(1,{album:title, artist:"Singer A", albumArtist:"Various Artists", disc:2, track:1, filePath:"/music/A Soundtrack/CD2/01.flac"}),
    song(2,{album:title, artist:"Verified guest", disc:1, track:2, filePath:"/music/A Soundtrack/CD1/02.flac"}),
    song(3,{album:title, artist:"Singer C", disc:1, track:1, filePath:"/music/A Soundtrack/CD1/01.flac"}),
    song(4,{album:title, artist:"Singer Z", albumArtist:"Various Artists", disc:1, track:1, filePath:"/other/A Soundtrack/01.flac"})
  ];
  const snapshot = structuredClone(songs);
  const albums = exports.buildLocalAlbumEntries(songs);
  assert.equal(albums.length,2);
  assert.deepEqual(ids(albums.find(album=>album.trackCount===3).songs),["3","2","1"]);
  assert.deepEqual(songs,snapshot);
});

test("same-title neighbors in a general folder or contradictory tagged releases cannot inherit an album artist", () => {
  const album = "Shared title";
  const a = song(1,{album,artist:"A",albumArtist:"A",year:"1999",filePath:"/downloads/one.flac"});
  const guest = song(2,{album,artist:"Independent guest",filePath:"/downloads/two.flac"});
  assert.equal(exports.buildLocalAlbumEntries([a,guest]).length,2);
  const anchored = {...a,filePath:"/music/Shared title/one.flac"};
  const b = song(3,{album,artist:"B",albumArtist:"B",year:"1999",filePath:"/music/Shared title/two.flac"});
  assert.equal(exports.buildLocalAlbumEntries([anchored,b,{...guest,filePath:"/music/Shared title/guest.flac"}]).length,3);
  const anotherEdition = {...guest,year:"2011",filePath:"/music/Shared title/guest.flac"};
  assert.equal(exports.buildLocalAlbumEntries([anchored,anotherEdition]).length,2);
  const names = exports.buildLocalAlbumEntries([a,{...a,id:"4",albumArtist:"A&B"},{...a,id:"5",albumArtist:"A and B"}]);
  assert.equal(new Set(names.map(group=>group.id)).size,3);
});

test("multi-disc compilation uses tagged album artist, disc and track independent of names or import order", () => {
  const track = (id, disc, track, artist, albumArtist) => song(id, { title:"Unnumbered "+id, filePath:"/music/Anthology/CD"+disc+"/Unnumbered "+id+".flac", album:"Anthology", artist, albumArtist, disc, track });
  const inputs=[track(4,2,2,"Fourth","The Ensemble"),track(2,1,2,"Second","The Ensemble"),track(3,2,1,"Third","The Ensemble"),track(1,1,1,"First","The Ensemble")];
  const albums=exports.buildLocalAlbumEntries(inputs);
  assert.equal(albums.length,1);assert.equal(albums[0].albumArtist,"The Ensemble");
  assert.deepEqual(ids(albums[0].songs),["1","2","3","4"]);
  const other=track(5,2,1,"Another singer","Different Ensemble");
  assert.equal(exports.buildLocalAlbumEntries([inputs[1],inputs[2],other]).length,2);
  const untagged=track(6,2,1,"Separate credit",null);
  assert.equal(exports.buildLocalAlbumEntries([inputs[1],inputs[2],untagged]).length,2,"unrelated unknown credits are not attributed to a nearby tagged album");
});

test("tagged editions in different folders stay separate without splitting an undated disc", () => {
  const track = (id, folder, year) => song(id, {
    album:"Live", albumArtist:"Artist", artist:"Artist", year, filePath:"/music/"+folder+"/"+id+".flac"
  });
  const tracks = [track(1,"1984/CD1","1984"),track(2,"1984/CD2",null),track(3,"2024","2024")];
  const albums = exports.buildLocalAlbumEntries(tracks);
  assert.equal(albums.length, 2);
  assert.deepEqual(ids(albums.find(a => a.year === "1984").songs), ["1","2"]);
  assert.deepEqual(ids(albums.find(a => a.year === "2024").songs), ["3"]);
  const sameRelease = exports.buildLocalAlbumEntries([tracks[0], track(4,"elsewhere","1984")]);
  assert.equal(sameRelease.length, 1);
});
