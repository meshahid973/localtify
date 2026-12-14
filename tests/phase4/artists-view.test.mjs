import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { runInNewContext } from "node:vm";

const source = fs.readFileSync("src/features/artists/ArtistsView.tsx", "utf8");
const creditsSource = fs.readFileSync("src/features/artists/artistCredits.ts", "utf8");
const navigation = fs.readFileSync("src/features/shell/navigation.constants.ts", "utf8");
const shell = fs.readFileSync("src/features/shell/AppShell.tsx", "utf8");

test("Artists is a lazy, feature-owned library destination", () => {
  assert.doesNotMatch(navigation, /id:\s*"artists"/);
  assert.match(shell, /lazy\(\(\) => import\("\.\.\/artists\/ArtistsView"\)\)/);
  assert.match(source, /data-page-section="artists"/);
  assert.match(source, /import "\.\/artists\.css"/);
});

test("artists group every credited name, including title guests, under their most used spelling", () => {
  assert.match(source, /for \(const name of songArtistCredits\(song\)\)/);
  assert.match(source, /name: preferredArtistSpelling\(group\.spellings\)/);
  assert.match(fs.readFileSync("src/features/pages/SongGroupPage.tsx", "utf8"), /collect\(props\.songs, props\.id, \(song\) => songArtistCredits\(song\)\)/);
});

test("artist search prefers an exact normalized name before partial matches", () => {
  assert.match(source, /artist\.name\.toLocaleLowerCase\(\) === needle/);
  assert.match(source, /if \(exactMatches\.length\) return exactMatches/);
  assert.match(source, /artist\.name\.toLocaleLowerCase\(\)\.includes\(needle\)/);
});

test("artist cards open the artist page, play from their button, and share the collection menu", () => {
  assert.match(source, /<MediaCard/);
  assert.match(source, /onOpen=\{\(\) => actions\.openCollection\(target\)\}/);
  assert.match(source, /onPlay=\{\(\) => actions\.playCollection\(target\)\}/);
  assert.match(source, /onContextMenu=\{\(event\) => actions\.openCollectionMenu\(event, target\)\}/);
  assert.doesNotMatch(source, /createPortal/, "no more side drawer");
  const page = fs.readFileSync("src/features/pages/SongGroupPage.tsx", "utf8");
  assert.match(page, /actions\.playCollection\(target, \{ shuffle: true \}\)/);
  assert.match(page, /actions\.queueCollection\(playbackTarget\)/);
  assert.match(page, /const playbackTarget = sort === "library" \? target : \{\.\.\.target,songs:sorted\}/);
  assert.doesNotMatch(page, /<AlbumShelf/);
});

// Exercise the real parser; source-pattern checks alone miss metadata bugs.
test("artist credits ignore empty separators and keep the first spelling", () => {
  const compiled = ts.transpileModule(creditsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const exports = {};
  runInNewContext(compiled, { exports });
  const split = exports.splitArtistCredits;
  assert.deepEqual(Array.from(split("Aimer;")), ["Aimer"]);
  assert.deepEqual(Array.from(split("Aimer;;YOASOBI")), ["Aimer", "YOASOBI"]);
  assert.deepEqual(Array.from(split("Aimer; aimer")), ["Aimer"]);
  assert.deepEqual(Array.from(split("Aimer feat. YOASOBI")), ["Aimer", "YOASOBI"]);
  assert.deepEqual(Array.from(split("")), ["unknown artist"]);
});

function loadCredits() {
  const compiled = ts.transpileModule(creditsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const exports = {};
  runInNewContext(compiled, { exports });
  return exports;
}

test("artist credits split every collaboration style found in real tags", () => {
  const { splitArtistCredits: split } = loadCredits();
  const cases = [
    ["Kendrick Lamar ft. Blxst & Amanda Reifer", ["Kendrick Lamar", "Blxst", "Amanda Reifer"]],
    ["Kendrick Lamar featuring Dr. Dre", ["Kendrick Lamar", "Dr. Dre"]],
    ["underscores with gabby start", ["underscores", "gabby start"]],
    ["Smino with Doechii & Crooklyn Clan", ["Smino", "Doechii", "Crooklyn Clan"]],
    ["Whethan vs Oliver Tree", ["Whethan", "Oliver Tree"]],
    ["Skrillex, Fred again.. & Flowdan", ["Skrillex", "Fred again..", "Flowdan"]],
    ["Charli XCX feat. Clairo and Yaeji", ["Charli XCX", "Clairo", "Yaeji"]],
    ["ODESZA feat. WYNNE + Mansionair", ["ODESZA", "WYNNE", "Mansionair"]],
    ["porter robinson & ninajirachi (live)", ["porter robinson", "ninajirachi"]],
    ["Madlib & MF DOOM", ["Madlib", "MF DOOM"]]
  ];
  for (const [credit, expected] of cases) assert.deepEqual(Array.from(split(credit)), expected, credit);
});

test("artist credits keep names that contain a separator whole", () => {
  const { splitArtistCredits: split } = loadCredits();
  const cases = [
    ["Tyler, The Creator", ["Tyler, The Creator"]],
    ["Tyler, The Creator feat. Frank Ocean & Steve Lacy", ["Tyler, The Creator", "Frank Ocean", "Steve Lacy"]],
    ["Charli XCX & Christine and the Queens", ["Charli XCX", "Christine and the Queens"]],
    ["Charli XCX feat. Christine and the Queens and Caroline Polachek", ["Charli XCX", "Christine and the Queens", "Caroline Polachek"]],
    ["Jai Wolf feat. Now, Now", ["Jai Wolf", "Now, Now"]],
    ["Simon & Garfunkel", ["Simon & Garfunkel"]],
    ["Earth, Wind & Fire feat. The Emotions", ["Earth, Wind & Fire", "The Emotions"]],
    ["Florence + the Machine", ["Florence + the Machine"]],
    ["Coheed and Cambria", ["Coheed and Cambria"]],
    ["Dance with the Dead", ["Dance with the Dead"]],
    ["Malcolm X feat. Guest", ["Malcolm X", "Guest"]],
    ["Whethan x Oliver Tree", ["Whethan", "Oliver Tree"]]
  ];
  for (const [credit, expected] of cases) assert.deepEqual(Array.from(split(credit)), expected, credit);
});

test("songs credit guests named in the title, and albums use the lead credit", () => {
  const { songArtistCredits, titleGuestCredits, leadArtistCredit, primaryArtistCredit, preferredArtistSpelling } = loadCredits();
  assert.deepEqual(Array.from(songArtistCredits({ artist: "Yves", title: "Break it (feat. Lexie Liu)" })), ["Yves", "Lexie Liu"]);
  assert.deepEqual(Array.from(songArtistCredits({ artist: "Calvin Harris", title: "Ready Or Not [ft. Busta Rhymes & X]" })), ["Calvin Harris", "Busta Rhymes", "X"]);
  assert.deepEqual(Array.from(titleGuestCredits("Song (with the Ones That I Came With)")), []);
  assert.deepEqual(Array.from(titleGuestCredits("Song (Remix)")), []);
  assert.equal(leadArtistCredit("Baby Keem & Kendrick Lamar feat. Guest"), "Baby Keem & Kendrick Lamar");
  assert.equal(leadArtistCredit("underscores with henhouse!"), "underscores");
  assert.equal(primaryArtistCredit("Skrillex, Starrah & Four Tet"), "Skrillex");
  assert.equal(preferredArtistSpelling(new Map([["porter robinson", 1], ["Porter Robinson", 9]])), "Porter Robinson");
  assert.equal(preferredArtistSpelling(new Map([["yves", 2], ["Yves", 2]])), "Yves");
  assert.equal(preferredArtistSpelling(new Map([["underscores", 30]])), "underscores");
});
