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
  assert.match(view, /pickPlaylistCollageSongs\(detailSongs\)/);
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
  const albumKeyPart = (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
  const deps = {
    "../albums/album.runtime": {
      albumKeyPart,
      isUsefulAlbumName: (value) => Boolean(String(value || "").trim()) && !["unknown album", "unknown"].includes(String(value).trim().toLowerCase())
    }
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: (name) => deps[name] });
  return exports.pickPlaylistCollageSongs;
}

const song = (id, album, coverPath = "", artist = "artist") => ({ id, album, artist, coverPath });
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
    song("w2", "Wallsocket (Director's Cut)", "/folder/w2.jpg", "underscores with gabby start"),
    song("w3", "Wallsocket (Director's Cut)", "/folder/w3.jpg", "underscores with henhouse!"),
    song("b1", "boneyard aka fearmonger", "/folder/b1.jpg", "underscores"),
    song("b2", "boneyard aka fearmonger", "/folder/b2.jpg", "underscores feat. gabby start"),
    song("l1", "Unlimited Love", "/mb/l1.jpg", "underscores")
  ];
  assert.deepEqual(ids(pick(songs)), ["u1", "w1", "b1", "l1"]);
});

test("daily mix and similar-songs covers use the same no-duplicates picker", () => {
  const mix = read("src/features/covers/MixCoverArtwork.tsx");
  assert.match(mix, /pickPlaylistCollageSongs\(/);
  assert.doesNotMatch(mix, /pickHomeMixArtwork/);
  const similar = read("src/features/analysis/SimilarSongsDialog.tsx");
  assert.match(similar, /<MixCoverArtwork songs=\{seed.songs\}/);
  assert.doesNotMatch(similar, /<PlaylistCoverCollage/);
});
