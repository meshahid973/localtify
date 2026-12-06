import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync("src/features/covers/Cover.tsx", "utf8");

test("cover readiness follows the URL that actually loaded", () => {
  assert.match(source, /const \[loadedSrc, setLoadedSrc\] = useState\(""\)/);
  assert.match(source, /const imageReady = hasCover && loadedSrc === coverSrc;/);
  assert.match(source, /onLoad=\{\(\) => setLoadedSrc\(coverSrc\)\}/);
});

test("song updates cannot hide an image that already loaded", () => {
  // Resetting readiness in an effect hid the art whenever the playing song object was refreshed with
  // the same cover URL: the mounted <img> never fires load again, leaving only the letter placeholder.
  assert.doesNotMatch(source, /setImageReady/);
  const resetEffect = source.slice(source.indexOf("useEffect(() => {"), source.indexOf("return ("));
  assert.doesNotMatch(resetEffect, /setLoadedSrc\(\s*["']{2}\s*\)/);
});

test("a visible cover stays up while a newer source for the same song loads", () => {
  // After launch the sized thumbnail arrives after the first image has shown; replacing the <img>
  // outright blanked every cover to the placeholder for a moment.
  assert.match(source, /loadedFor\.current\.songId === \(songId \|\| ""\)/, "only the same song's art is carried over");
  assert.match(source, /<img key=\{previousSrc\} className="coverImage isLoaded"/);
  assert.match(source, /\$\{showsArt \? "coverReady" : "coverLoading"\}/);
  assert.match(source, /\{\[\s*previousSrc \?/, "both images sit in one keyed list so the decoded node is reused");
  const css = fs.readFileSync("src/App.css", "utf8");
  assert.match(css, /\.coverAura > img\.coverImageInstant\{\s*transition: none !important;/, "the replacement does not fade in from transparent");
});
