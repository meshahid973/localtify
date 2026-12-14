"use strict";

const path = require("node:path");

/**
 * Spotify imports take the album from Spotify, but when the public Spotify page leaves out a track's
 * artist the importer used to fall back to whoever uploaded the matched YouTube video ("Gossip Music
 * Official") or "unknown artist". The album is the reliable part, so the album's other tracks say who
 * the artist is. These helpers find that artist and correct the imports that disagree with it.
 */

const REPAIR_VERSION = 1;
const UNKNOWN = new Set(["", "unknown", "unknown artist"]);
const UNUSEFUL_ALBUMS = new Set(["", "local files", "unknown", "unknown album", "untitled", "untitled album", "downloads", "downloaded music"]);
const GUEST_SEPARATOR = /\s*;\s*|\s+(?:feat\.?|ft\.?|featuring|vs\.?)\s+|\s+with\s+(?!the\s)/i;

const clean = (value) => String(value ?? "").trim().replace(/\s+/g, " ");
const key = (value) => clean(value).toLocaleLowerCase();

/** The credit without its guests: "Tame Impala feat. X" → "Tame Impala". */
function leadCredit(artist) {
  return clean(clean(artist).split(GUEST_SEPARATOR)[0]);
}

function isUsefulAlbum(album) {
  return !UNUSEFUL_ALBUMS.has(key(album));
}

function isUnknownArtist(artist) {
  return UNKNOWN.has(key(artist));
}

function isSpotifyImport(song) {
  return Boolean(song?.sourceTrackId) && /open\.spotify\.com\//i.test(String(song?.sourceUrl || ""));
}

function albumGroupKey(album, filePath) {
  return key(album) + "\0" + (filePath ? path.dirname(String(filePath)) : "");
}

/** A tally of lead credits for one album, ignoring unknown artists. */
function createAlbumTally() {
  return { tracks: 0, leads: new Map() };
}

function tallyArtist(tally, artist) {
  tally.tracks += 1;
  const lead = leadCredit(artist);
  if (isUnknownArtist(lead)) return;
  const entry = tally.leads.get(key(lead)) || { count: 0, spellings: new Map() };
  entry.count += 1;
  entry.spellings.set(lead, (entry.spellings.get(lead) || 0) + 1);
  tally.leads.set(key(lead), entry);
}

/** The artist credited on most of an album's tracks (strict majority of at least two), or "". */
function majorityArtist(tally) {
  let best = null;
  for (const entry of tally.leads.values()) if (!best || entry.count > best.count) best = entry;
  if (!best || best.count < 2 || best.count * 2 <= tally.tracks) return "";
  let name = "";
  let count = -1;
  for (const [spelling, uses] of best.spellings) if (uses > count) { name = spelling; count = uses; }
  return name;
}

/** Whether an artist field already credits the album artist ("Sam Smith & Kim Petras" credits Kim Petras). */
function creditsArtist(artist, albumArtist) {
  const haystack = ` ${key(artist)} `;
  const needle = key(albumArtist);
  return Boolean(needle) && (haystack.includes(` ${needle} `) || haystack.includes(` ${needle},`) || haystack.includes(` ${needle};`));
}

/**
 * The artist for a Spotify track whose page left the artist out, taken from its album-mates in the same
 * download batch and the library folder it lands in. "" when the album has no clear artist.
 */
function albumArtistFromMates({ album, filePath, tracks = [], songs = [] }) {
  if (!isUsefulAlbum(album)) return "";
  const tally = createAlbumTally();
  for (const track of tracks) {
    if (key(track?.albumName || track?.album) !== key(album)) continue;
    const artist = clean(track?.artist || track?.artists);
    if (artist) tallyArtist(tally, artist);
  }
  const directory = filePath ? path.dirname(String(filePath)) : "";
  for (const song of songs) {
    if (key(song?.album) !== key(album) || (directory && path.dirname(String(song?.filePath || "")) !== directory)) continue;
    tallyArtist(tally, song.artist);
  }
  return majorityArtist(tally);
}

/** Patches for Spotify imports whose artist disagrees with the rest of their album. */
function planAlbumArtistRepairs(songs) {
  const tallies = new Map();
  for (const song of songs) {
    if (!song?.filePath || !isUsefulAlbum(song.album)) continue;
    const group = albumGroupKey(song.album, song.filePath);
    const tally = tallies.get(group) || createAlbumTally();
    tallyArtist(tally, song.artist);
    tallies.set(group, tally);
  }
  const repairs = [];
  for (const song of songs) {
    if (!isSpotifyImport(song) || !song.filePath || !isUsefulAlbum(song.album)) continue;
    const albumArtist = majorityArtist(tallies.get(albumGroupKey(song.album, song.filePath)) || createAlbumTally());
    if (!albumArtist || creditsArtist(song.artist, albumArtist)) continue;
    repairs.push({ id: song.id, from: clean(song.artist), artist: albumArtist });
  }
  return repairs;
}

/** One-time repair of Spotify imports saved before the importer learned to use album-mates. */
function createSpotifyAlbumArtistRepair({ getSettings, saveSettings, getSongs, getSong, patchSong, logger = console }) {
  return function run() {
    try {
      if (Number(getSettings()?.spotifyAlbumArtistRepairVersion || 0) >= REPAIR_VERSION) return 0;
      let changed = 0;
      for (const repair of planAlbumArtistRepairs(getSongs())) {
        const current = getSong ? getSong(repair.id) : null;
        if (getSong && clean(current?.artist) !== repair.from) continue;
        if (patchSong(repair.id, { artist: repair.artist })) changed += 1;
      }
      saveSettings({ spotifyAlbumArtistRepairVersion: REPAIR_VERSION });
      if (changed) logger.log(`[localtify spotify album artists] corrected ${changed} imported song artist(s)`);
      return changed;
    } catch (error) {
      logger.log("[localtify spotify album artists error]", error?.message || error);
      return 0;
    }
  };
}

module.exports = { albumArtistFromMates, planAlbumArtistRepairs, createSpotifyAlbumArtistRepair, leadCredit };
