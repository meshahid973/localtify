import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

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

test("artist credits use explicit delimiters and structured artist names, not guessed conjunctions", () => {
  const { splitArtistCredits: split, songArtistCredits } = loadCredits();
  const cases = [
    ["Kendrick Lamar ft. Blxst; Amanda Reifer", ["Kendrick Lamar", "Blxst", "Amanda Reifer"]],
    ["Kendrick Lamar featuring Dr. Dre", ["Kendrick Lamar", "Dr. Dre"]],
    ["Smino feat. Doechii; Crooklyn Clan", ["Smino", "Doechii", "Crooklyn Clan"]],
    ["Skrillex; Fred again..; Flowdan", ["Skrillex", "Fred again..", "Flowdan"]],
    ["Band (feat. Artist B)", ["Band", "Artist B"]],
    ["Earth, Wind & Fire feat. The Emotions", ["Earth, Wind & Fire", "The Emotions"]],
    ["Aly & AJ", ["Aly & AJ"]],
    ["Aly & AJ feat. Girl in Red", ["Aly & AJ", "Girl in Red"]],
    ["Man With a Mission", ["Man With a Mission"]],
    ["Tyler, The Creator", ["Tyler, The Creator"]],
    ["Now, Now", ["Now, Now"]],
    ["Simon & Garfunkel", ["Simon & Garfunkel"]],
    ["Florence + the Machine", ["Florence + the Machine"]],
    ["Coheed and Cambria", ["Coheed and Cambria"]],
    ["The xx", ["The xx"]],
    ["Some x Name", ["Some x Name"]],
    ["Whethan x Oliver Tree", ["Whethan x Oliver Tree"]],
    ["Charli XCX feat. Christine and the Queens", ["Charli XCX", "Christine and the Queens"]],
    ["A feat. B & C", ["A", "B & C"]],
    ["Act (Live)", ["Act (Live)"]]
  ];
  for (const [credit, expected] of cases) assert.deepEqual(Array.from(split(credit)), expected, credit);
  assert.deepEqual(Array.from(split(["Aly & AJ","Oliver Tree"])),["Aly & AJ","Oliver Tree"]);
  assert.deepEqual(Array.from(songArtistCredits({
    artist: "Act & Band; Hidden",
    title: "Song (feat. Formatting Fragment)",
    identity:{artistCredits:[{name:"Act & Band; Hidden",id:"provider-1"},{name:"Real Guest"},{name:"real guest"}]}
  })),["Act & Band; Hidden","Real Guest"],"verified artist names are opaque and take priority over guesses from display text");
});

test("songs credit guests named in the title, and albums use the lead credit", () => {
  const { songArtistCredits, titleGuestCredits, leadArtistCredit, primaryArtistCredit, preferredArtistSpelling } = loadCredits();
  assert.deepEqual(Array.from(songArtistCredits({ artist: "Yves", title: "Break it (feat. Lexie Liu)" })), ["Yves", "Lexie Liu"]);
  assert.deepEqual(Array.from(songArtistCredits({ artist: "Calvin Harris", title: "Ready Or Not [ft. Busta Rhymes; X]" })), ["Calvin Harris", "Busta Rhymes", "X"]);
  assert.deepEqual(Array.from(titleGuestCredits("Song (with the Ones That I Came With)")), []);
  assert.deepEqual(Array.from(titleGuestCredits("Song (Remix)")), []);
  assert.equal(leadArtistCredit("Baby Keem & Kendrick Lamar feat. Guest"), "Baby Keem & Kendrick Lamar");
  assert.equal(leadArtistCredit("underscores with henhouse!"), "underscores with henhouse!");
  assert.equal(primaryArtistCredit("Skrillex; Starrah; Four Tet"), "Skrillex");
  assert.equal(preferredArtistSpelling(new Map([["porter robinson", 1], ["Porter Robinson", 9]])), "Porter Robinson");
  assert.equal(preferredArtistSpelling(new Map([["yves", 2], ["Yves", 2]])), "Yves");
  assert.equal(preferredArtistSpelling(new Map([["underscores", 30]])), "underscores");
});

test("artist details display the exact owned and guest albums from the library and cards retain collection identity", () => {
  const load = (file, modules = {}) => {
    const exports = {};
    const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }
    }).outputText;
    runInNewContext(compiled, { exports, require: (id) => modules[id] ?? require(id), window: {} });
    return exports;
  };
  const credits = load("src/features/artists/artistCredits.ts");
  const { selectArtistAlbums } = load("src/features/artists/artistAlbums.ts", { "./artistCredits": credits });
  const songs = [
    { id: "s1", title: "Solo A", artist: "Aimer", duration: 120 },
    { id: "s2", title: "Solo B", artist: "AIMER", duration: 130 },
    { id: "s3", title: "Guest track", artist: "Guest feat. Aimer", duration: 140 },
    { id: "s4", title: "Unrelated", artist: "Aimer Jr", duration: 150 },
    { id: "s5", title: "Solo C", artist: "Aimer", duration: 100 },
    { id: "s6", title: "Solo D", artist: "Aimer", duration: 90 }
  ];
  const album = (id, title, year, artist, songs, extra = {}) =>
    ({ id, title, year, artist, songs, coverSong: songs[0], trackCount: songs.length, ...extra });
  const entries = [
    album("guest", "Recent guest album", "2026", "Guest", [songs[2], songs[3]]),
    album("unknown", "Older release", null, "Aimer", [songs[5]]),
    album("owned-z", "Tied year", "2025", "Aimer", [songs[1]]),
    album("unrelated", "Unrelated", "2026", "Aimer Jr", [songs[3]]),
    album("owned-a", "Tied year", "2025", "Aimer", [songs[4]]),
    album("manual_1", "Collection", "2026", "Other", [songs[0], songs[1]], { albumArtist: "AIMER" })
  ];
  // A repeated reference is not a second card, but two genuine records sharing a title are distinct.
  const albums = [...entries, entries[0]];
  const members = songs.filter(song => ["s1", "s2", "s3", "s5", "s6"].includes(song.id));
  const ordered = selectArtistAlbums(albums, members, "aimer");
  assert.deepEqual(Array.from(ordered, entry => entry.id), ["manual_1", "owned-a", "owned-z", "unknown", "guest"]);
  assert.ok(ordered.every(entry => entries.includes(entry)), "shelf reuses the existing album entry including tracks, artwork and ID");
  assert.equal(selectArtistAlbums(albums, [], "aimer").length, 0);
  assert.equal(albums.length, 7, "selection does not mutate the library");

  const history = load("src/features/shell/navigationHistory.ts");
  const actionsModule = load("src/features/shell/appActions.ts", {
    "./useNavigationHistory": history
  });
  const mediaCard = load("src/shared/ui/MediaCard.tsx", {
    "./media-card.css": {}, "./SolidIcon": { SolidIcon: () => null }, "./contextMenuPosition": { openContextMenuFromKeyboard() {} }
  });
  let state = { entries: [{ view: "artists", detail: { kind: "artist", id: "aimer" }, scrollTop: 0 }], index: 0 };
  const played = [];
  const menus = [];
  const actions = {
    openCollection: target => { state = history.pushHistory(state, history.DETAIL_VIEWS[target.kind], { kind: target.kind, id: target.id }, 220); },
    playCollection: target => played.push(target),
    openCollectionMenu: (event, target) => menus.push(target)
  };
  const shelf = load("src/features/pages/AlbumShelf.tsx", {
    "../../shared/ui/collection-layout.css": {}, "../../shared/ui/MediaCard": mediaCard, "../covers/Cover": { Cover: () => null },
    "../search/search.utils": { prettyMeta: String, prettyTitle: String },
    "../shell/appActions": { ...actionsModule, useAppActions: () => actions }
  });
  const page = load("src/features/pages/SongGroupPage.tsx", {
    "./pages.css": {}, react: { useMemo: fn => fn() },
    "lucide-react": { Radio: () => null }, "../covers/Cover": { Cover: () => null },
    "../covers/CollectionArtwork": {}, "../../shared/ui/LocaltifyViewUi": {}, "../../shared/utils/format": {},
    "../artists/artistCredits": credits, "../artists/artistAlbums": { selectArtistAlbums },
    "../genres/genreCredits": {}, "../genres/useGenreTaggedSongs": {}, "../library/librarySort": {},
    "../shell/appActions": actionsModule, "../covers/pageAtmosphere": {},
    "./CollectionHero": {}, "./TrackList": {}, "./AlbumShelf": shelf
  });
  const body = page.ArtistPage({ id: "aimer", songs, albums });
  assert.deepEqual(Array.from(body.props.members, song => song.id), Array.from(members, song => song.id));
  assert.deepEqual(Array.from(body.props.albums, entry => entry.id), Array.from(ordered, entry => entry.id));

  const root = shelf.default({ title: "Albums", albums: body.props.albums });
  const cards = root.props.children[1].props.children;
  assert.equal(cards.length, 5);
  assert.deepEqual(Array.from(cards, card => card.key), Array.from(ordered, entry => entry.id));
  const guest = mediaCard.MediaCard(cards.at(-1).props);
  const cover = guest.props.children[0];
  const open = cover.props.children[1];
  const play = cover.props.children[2];
  let stopped = 0;
  const event = { stopPropagation: () => stopped++ };
  play.props.onClick(event);
  assert.equal(played[0].album, entries[0]);
  assert.deepEqual(Array.from(played[0].songs, song => song.id), ["s3", "s4"], "play the full guest album, not just the credited artist's tracks");
  assert.equal(state.index, 0, "playing does not navigate");
  open.props.onClick(event);
  assert.equal(stopped, 2);
  assert.equal(state.entries[state.index].view, "albums");
  assert.equal(state.entries[state.index].detail.id, "guest");
  assert.equal(history.stepHistory(state, -1, 10).entries[0].scrollTop, 220);
  guest.props.onContextMenu(event);
  assert.equal(menus[0].album, entries[0]);
});


test("artist shelf ownership is exact for punctuation-bearing artist names and explicit guests", () => {
  const credits = loadCredits();
  const compiled = ts.transpileModule(fs.readFileSync("src/features/artists/artistAlbums.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const exports = {};
  runInNewContext(compiled, { exports, require: () => credits });
  const tracks = [
    {id:"one",artist:"Aly & AJ",title:"Track"},
    {id:"two",artist:"Guest",title:"Track (feat. Aly & AJ)"},
    {id:"three",artist:"AJ",title:"Unrelated"}
  ];
  const albums = [
    {id:"solo",title:"Same name",artist:"AJ",songs:[tracks[2]],year:"2026"},
    {id:"duo",title:"Same name",artist:"Aly & AJ",albumArtist:"Aly & AJ",songs:[tracks[0]],year:"2019"},
    {id:"guest",title:"Appearance",artist:"Guest",songs:[tracks[1]],year:"2026"}
  ];
  const members=tracks.filter(track=>credits.songArtistCredits(track).some(name=>name.toLowerCase()==="aly & aj"));
  assert.deepEqual(Array.from(exports.selectArtistAlbums(albums,members,"aly & aj"),album=>album.id),["duo","guest"]);
  assert.deepEqual(Array.from(exports.selectArtistAlbums(albums,tracks.slice(2),"aj"),album=>album.id),["solo"]);
});
