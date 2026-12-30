import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("playlist covers share one component across all three places", () => {
  const app = read("src/App.tsx");
  const view = read("src/features/playlists/PlaylistsView.tsx");
  const picker = read("src/features/playlists/components/PlaylistPickerModal.tsx");
  const collage = read("src/features/playlists/components/PlaylistCoverCollage.tsx");
  assert.doesNotMatch(app, /renderPlaylistCollage/);
  assert.doesNotMatch(view, /renderPlaylistCollage/);
  assert.doesNotMatch(picker, /renderPlaylistCollage/);
  assert.match(view, /<PlaylistCoverCollage songs=\{detailCoverSongs\}/);
  assert.match(view, /detailCoverSongs = detailSummary\?\.coverSongs/);
  assert.match(view, /<PlaylistCoverCollage songs=\{coverSongs\}/);
  assert.match(picker, /<PlaylistCoverCollage songs=\{coverSongs\}/);
  assert.doesNotMatch(picker, /songIds\.slice\(0, 4\)/);
  assert.match(collage, /songs.length \? songs.slice\(0, 4\) : \[null\]/);
  assert.match(collage, /playlistCoverTile/);
});

function loadPicker() {
  const compiled = ts.transpileModule(read("src/features/playlists/playlistCollage.ts"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const load = (file, dependencies = {}) => {
    const exports = {};
    runInNewContext(ts.transpileModule(read(file), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText, { exports, require: (name) => dependencies[name] ?? {} });
    return exports;
  };
  const credits = load("src/features/artists/artistCredits.ts");
  const deps = {
    "../albums/album.runtime": load("src/features/albums/album.runtime.ts", {
      "../artists/artistCredits": credits,
      "../library/library.utils": { isPlayableSong: song => Boolean(song?.filePath && song.fileExists !== false) }
    })
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: (name) => deps[name] });
  return exports.pickPlaylistCollageSongs;
}

const song = (id, album, coverPath = "", artist = "artist") => ({ id, album, artist, coverPath, filePath: `/music/${artist}/${album}/${id}.mp3` });
const ids = (songs) => Array.from(songs, (item) => item.id);

test("collage avoids duplicate covers when there are at least four", () => {
  const pick = loadPicker();
  const songs = [
    song("a1", "A", "/covers/a1.jpg"), song("a2", "A", "/covers/a2.jpg"),
    song("b1", "B", "/covers/b.jpg"), song("a3", "A"),
    song("c1", "C", "/covers/c.jpg"), song("d1", "D", "/covers/d.jpg"), song("e1", "E", "/covers/e.jpg")
  ];
  assert.deepEqual(ids(pick(songs)), ["a1", "b1", "c1", "d1"]);
});

test("collage shows only the most common cover when fewer than four are distinct", () => {
  const pick = loadPicker();
  assert.deepEqual(ids(pick([song("a1", "A", "/a.jpg"), song("b1", "B", "/b.jpg"), song("b2", "B", "/b2.jpg"), song("c1", "C", "/c.jpg")])), ["b1"]);
  assert.deepEqual(ids(pick([song("a1", "A", "/a.jpg"), song("b1", "B", "/b.jpg")])), ["a1"], "ties go to the first cover");
  assert.deepEqual(ids(pick([song("x", "A", "/a.jpg"), song("y", "A", "/a.jpg"), song("z", "A", "/a.jpg"), song("w", "A", "/a.jpg")])), ["x"]);
  assert.equal(pick([]).length, 0);
});

test("collage groups by shared cover source and prefers real art within an album", () => {
  const pick = loadPicker();
  // Different album tags but the same folder cover file count as one cover.
  assert.deepEqual(ids(pick([song("s1", "Single 1", "/folder.jpg"), song("s2", "Single 2", "/folder.jpg"), song("o", "Other", "/o.jpg")])), ["s1"]);
  // A track without art yields to a later track of the same album that has it.
  assert.deepEqual(ids(pick([song("n", "A"), song("y", "A", "/a.jpg")])), ["y"]);
  // Untagged, coverless songs are each their own cover.
  assert.equal(pick([song("u1", ""), song("u2", ""), song("u3", ""), song("u4", "")]).length, 4);
});

test("guest artists on album tracks do not split the album's cover", () => {
  const pick = loadPicker();
  const songs = [
    song("u1", "U", "/embedded/u1.jpg", "underscores"), song("u2", "U", "/embedded/u2.jpg", "underscores"),
    song("w1", "Wallsocket (Director's Cut)", "/folder/w1.jpg", "underscores"),
    {...song("w2", "Wallsocket (Director's Cut)", "/folder/w2.jpg", "underscores with gabby start"), albumArtist:"underscores"},
    {...song("w3", "Wallsocket (Director's Cut)", "/folder/w3.jpg", "underscores with henhouse!"), albumArtist:"underscores"},
    song("b1", "boneyard aka fearmonger", "/folder/b1.jpg", "underscores"),
    song("b2", "boneyard aka fearmonger", "/folder/b2.jpg", "underscores feat. gabby start"),
    song("l1", "Unlimited Love", "/mb/l1.jpg", "underscores")
  ];
  assert.deepEqual(ids(pick(songs)), ["u1", "w1", "b1", "l1"]);
});

test("a later track joining two existing groups never produces duplicate tiles", () => {
  const pick = loadPicker();
  const songs = [
    song("no-art", "A"), song("b", "B", "/b.jpg"),
    {...song("bridge", "A", "/cached/b.jpg"), coverThumbUrl:"/b.jpg"},
    song("d","D","/d.jpg"), song("e","E","/e.jpg"), song("f","F","/f.jpg")
  ];
  assert.deepEqual(ids(pick(songs)), ["b","d","e","f"]);
  assert.deepEqual(ids(pick(songs.slice(0,-1))), ["b"], "connected tracks count toward one most-common cover");
});

test("same album title does not collapse unrelated artists, and an explicit album artist identifies compilations", () => {
  const pick = loadPicker();
  const tracks = [
    song("r", "Greatest Hits", "/r.jpg", "Red"),
    song("b", "Greatest Hits", "/b.jpg", "Blue"),
    {...song("one", "Collection", "/one.jpg", "First performer"), albumArtist:"Various artists", filePath:"/music/Collection/one.mp3"},
    {...song("two", "Collection", "/two.jpg", "Second performer"), albumArtist:"Various artists", filePath:"/music/Collection/two.mp3"},
    song("g", "Green", "/g.jpg", "Green")
  ];
  assert.deepEqual(ids(pick(tracks)), ["r","b","one","g"]);
  const bands = [song("a","Live","/a.jpg","Sleeping With Sirens"),song("b","Live","/b.jpg","Sleeping With Ghosts"),...tracks.slice(2)];
  assert.deepEqual(ids(pick(bands)), ["a","b","one","g"]);
});

test("opaque artist names and punctuation remain distinct even beside matching prefixes", () => {
  const pick = loadPicker();
  for (const [first, second] of [
    ["Dance", "Dance with the Dead"], ["A.B", "A B"], ["Artist", "Artist & Band"], ["Artist", "Artist x Band"]
  ]) {
    const songs = [
      song("a", "Live", "/a.jpg", first), song("b", "Live", "/b.jpg", second),
      song("c", "Live", "/c.jpg", "Other C"), song("d", "Live", "/d.jpg", "Other D")
    ];
    assert.deepEqual(ids(pick(songs)), ["a", "b", "c", "d"], `${first} / ${second}`);
  }
  assert.deepEqual(ids(pick([
    song("a", "Álbum", "/a.jpg", "Artist"),
    song("b", " ÁLBUM ", "/b.jpg", " artist "),
    song("c", "A.B", "/c.jpg"),
    song("d", "A B", "/d.jpg"),
    song("e", "Album", "/e.jpg")
  ])), ["a", "c", "d", "e"], "canonical whitespace and case aliases merge, punctuation and accents do not");
});

test("canonical compilation folders and tagged year editions preserve different album covers", () => {
  const pick = loadPicker();
  const songs = [
    {...song("old", "Collection", "/old.jpg"), albumArtist:"Various Artists", filePath:"/music/Edition 1/Collection/01.mp3"},
    {...song("old2", "Collection", "/old-alt.jpg"), albumArtist:"Various Artists", filePath:"/music/Edition 1/Collection/CD2/01.mp3"},
    {...song("new", "Collection", "/new.jpg"), albumArtist:"Various Artists", filePath:"/music/Edition 2/Collection/01.mp3"},
    {...song("1970", "Live", "/1970.jpg"), albumArtist:"Artist", year:"1970", filePath:"/music/Live/01.mp3"},
    {...song("1980", "Live", "/1980.jpg"), albumArtist:"Artist", year:"1980", filePath:"/music/Live/02.mp3"}
  ];
  assert.deepEqual(ids(pick(songs, new Map([["old", "album1"], ["old2", "album1"], ["new", "album2"], ["1970", "album3"], ["1980", "album4"]]))), ["old","new","1970","1980"], "existing library album IDs give the same exact selection");
  assert.deepEqual(ids(pick(songs)), ["old", "new", "1970", "1980"], "same release across disc folders groups, separate compilations and known editions do not");
  assert.deepEqual(ids(pick(songs.map(song => song.id === "new" ? {...song, coverThumbUrl:"/old.jpg"} : song))), ["old"], "an actual shared artwork source still joins distinct album identities");
});

test("mix artwork counts all member tracks before choosing real covers", () => {
  const pick = loadPicker();
  const songs = [song("a", "A", "/a.jpg"), song("a2", "A"), song("a3", "A"),
    song("b", "B", "/b.jpg"), song("b2", "B", "/b.jpg")];
  const exports = {};
  const compiled = ts.transpileModule(read("src/features/covers/MixCoverArtwork.tsx"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const modules = {
    react: { memo: component => component, useMemo: get => get() },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }) },
    "../playlists/components/PlaylistCoverCollage": { default: () => null },
    "../playlists/playlistCollage": { pickPlaylistCollageSongs: pick }
  };
  runInNewContext(compiled, { exports, require: name => modules[name] });
  assert.deepEqual(ids(exports.MixCoverArtwork({ songs }).props.songs), ["a"]);
});

test("daily mix and similar-songs covers use the same no-duplicates picker", () => {
  const mix = read("src/features/covers/MixCoverArtwork.tsx");
  assert.match(mix, /pickPlaylistCollageSongs\(/);
  assert.doesNotMatch(mix, /pickHomeMixArtwork/);
  const similar = read("src/features/analysis/SimilarSongsDialog.tsx");
  assert.match(similar, /<MixCoverArtwork songs=\{seed.songs\}/);
  assert.doesNotMatch(similar, /<PlaylistCoverCollage/);
});

test("different year editions retain their own tiles across release folders", () => {
  const pick = loadPicker();
  const songs = ["1984","2024"].map(year => ({
    ...song(year,"Live","/"+year+".jpg"), albumArtist:"Artist", year, filePath:"/music/"+year+"/01.flac"
  }));
  assert.deepEqual(ids(pick([...songs,song("b","B","/b.jpg"),song("c","C","/c.jpg")])), ["1984","2024","b","c"]);
});

test("a shared runtime pixel fallback is not proof that two albums share a cover", () => {
  const pick = loadPicker();
  const fallback = (id, album) => ({...song(id,album,"/missing/"+id+".jpg"), coverUrl:"media://art/shared", usesFallbackCover:true, coverSource:"fallback"});
  const tracks = [fallback("a0","A"),fallback("b0","B"),song("a","A","/a.jpg"),song("b","B","/b.jpg"),song("c","C","/c.jpg"),song("d","D","/d.jpg")];
  assert.deepEqual(ids(pick(tracks)), ["a","b","c","d"]);
  assert.deepEqual(ids(pick([tracks[0],tracks[3]], undefined, true)), ["b"]);
  assert.deepEqual(ids(pick(["A","B","C","D"].map(id => fallback(id,id)))), ["A"]);
  const custom = {...song("custom","Other","/custom.png"), coverUrl:"media://art/shared", coverSource:"custom"};
  assert.deepEqual(ids(pick([tracks[0],custom,...tracks.slice(3)])), ["custom","b","c","d"]);
});
