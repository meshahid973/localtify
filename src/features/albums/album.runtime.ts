import type { Song } from "../library/song.types";
import type { LocalAlbumEntry, ManualLocalAlbum } from "./album.types";
import { isPlayableSong } from "../library/library.utils";
import { makeLocalId } from "../../shared/storage/localStorage";
import { prettyMeta, prettyTitle } from "../search/search.utils";
import { getCardCoverUrl } from "../covers/Cover";
import { getRendererSafeImageUrl } from "../covers/cover.ambient";
import { leadArtistCredit, preferredArtistSpelling, songArtistCredits } from "../artists/artistCredits";


const UNKNOWN_ALBUM_NAMES = new Set([
  "",
  "local files",
  "unknown",
  "unknown album",
  "untitled",
  "untitled album",
  "downloads",
  "downloaded music"
]);

export function normalizeAlbumValue(value: unknown) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ");
}

export function albumKeyPart(value: unknown) {
  return normalizeAlbumValue(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

export function isUsefulAlbumName(value: unknown) {
  const normalized = normalizeAlbumValue(value).toLowerCase();
  return normalized.length > 0 && !UNKNOWN_ALBUM_NAMES.has(normalized);
}

/** The album artist tag, or else the track credit without its guests ("x feat. y" → "x"). */
export function getAlbumArtist(song: Song) {
  return explicitAlbumArtist(song) || normalizeAlbumValue(leadArtistCredit(song.artist)) || "unknown artist";
}

export function getAlbumYear(song: Song) {
  const raw = String(song.year || (song as {date?: string}).date || "").trim();
  const match = raw.match(/(?:19|20)\d{2}/);
  return match?.[0] ?? null;
}

export function getSongAddedTime(song: Song) {
  const addedAt = Date.parse(String(song.dateAdded || ""));
  return Number.isFinite(addedAt) ? addedAt : 0;
}

export function pickAlbumCoverSong(songs: Song[]) {
  return songs.find((song) => Boolean(getCardCoverUrl(song) || getRendererSafeImageUrl(song.coverPath))) || songs[0] || null;
}

export function makeAlbumCoverSong(coverUrl: string, title: string, artist: string, seedSong?: Song | null): Song {
  const safeCoverUrl = getRendererSafeImageUrl(coverUrl);
  const base = seedSong || null;

  return {
    id: `album-cover-${albumKeyPart(title)}-${albumKeyPart(artist)}-${safeCoverUrl.slice(0, 24)}`,
    title: title || base?.title || "custom album",
    artist: artist || base?.artist || "local album",
    album: title || base?.album || "custom album",
    filePath: base?.filePath || "",
    url: base?.url || "",
    fileExists: true,
    coverPath: null,
    coverUrl: safeCoverUrl,
    liked: false,
    playCount: 0,
    duration: 0,
    dateAdded: base?.dateAdded || new Date().toISOString()
  } as Song;
}

export function normalizeStoredPathForCompare(value: unknown) {
  return normalizeFolderAlbumPathKey(value);
}

export function pickManualAlbumCoverSong(album: ManualLocalAlbum, albumSongs: Song[]) {
  const safeCoverUrl = getRendererSafeImageUrl(album.coverUrl);
  if (safeCoverUrl) return makeAlbumCoverSong(safeCoverUrl, album.title, album.artist, albumSongs[0] || null);

  const storedCoverPath = normalizeStoredPathForCompare(album.coverPath || album.folderCoverPath || album.embeddedCoverPath || "");
  const preferredByPath = storedCoverPath
    ? albumSongs.find((song) => normalizeStoredPathForCompare(song.coverPath) === storedCoverPath)
    : null;

  if (preferredByPath) return preferredByPath;

  const preferredBySource = albumSongs.find((song) =>
    ["custom", "folder", "embedded"].includes(String((song as any).coverSource || "")) &&
    Boolean(getCardCoverUrl(song) || getRendererSafeImageUrl(song.coverPath))
  );

  if (preferredBySource) return preferredBySource;

  return pickAlbumCoverSong(albumSongs);
}

export function resizeAlbumCoverFile(file: File, size = 640): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file || !String(file.type || "").startsWith("image/")) {
      reject(new Error("Please choose an image file."));
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const image = new Image();

    image.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Could not prepare cover canvas.");

        const sourceSize = Math.min(image.naturalWidth || image.width, image.naturalHeight || image.height);
        const sourceX = ((image.naturalWidth || image.width) - sourceSize) / 2;
        const sourceY = ((image.naturalHeight || image.height) - sourceSize) / 2;

        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(image, sourceX, sourceY, sourceSize, sourceSize, 0, 0, size, size);

        let dataUrl = canvas.toDataURL("image/webp", 0.84);
        if (!dataUrl.startsWith("data:image/webp")) {
          dataUrl = canvas.toDataURL("image/jpeg", 0.86);
        }

        URL.revokeObjectURL(objectUrl);
        resolve(dataUrl);
      } catch (error) {
        URL.revokeObjectURL(objectUrl);
        reject(error);
      }
    };

    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Could not read that image."));
    };

    image.src = objectUrl;
  });
}

function songAlbumDirectory(song: Song) {
  const file = normalizeFolderAlbumPathKey(song.filePath);
  const directory = file.slice(0, Math.max(0, file.lastIndexOf("/")));
  return directory.replace(/\/(?:cd|disc|disk)[ ._-]*0*[1-9]\d{0,2}$/i, "");
}

function albumDirectoryId(directory: string) {
  let hash = 2166136261;
  for (let i = 0; i < directory.length; i++) hash = Math.imul(hash ^ directory.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

function albumDiscNumber(song: Song) {
  const tagged = song.disc;
  if (typeof tagged === "number" && Number.isInteger(tagged) && tagged > 0) return tagged;
  const label = /(?:^|[\\/])(?:cd|disc|disk)[ ._-]*0*([1-9]\d{0,2})(?:[\\/][^\\/]*$|[ ._-]+[^\\/]*$)/i.exec(song.filePath || "");
  return label ? Number(label[1]) : 1;
}

function albumTrackNumber(song: Song) {
  const tagged = Number(song.track ?? (song as { trackNumber?: number | string }).trackNumber);
  if (Number.isInteger(tagged) && tagged > 0 && tagged <= 999) return tagged;
  const filename = String(song.filePath || "").replace(/\\/g, "/").split("/").pop() || "";
  const prefix = /^(?:disc[\s._-]*\d+[\s._-]*)?0*(\d{1,3})[\s._-]+/i.exec(filename);
  return prefix ? Number(prefix[1]) : 0;
}

type CreditTally = Map<string, { count: number; spellings: Map<string, number> }>;
type AlbumFolderStats = { tracks: number; leads: CreditTally; credits: CreditTally; tagged: Map<string, string>; taggedSlots: Set<string>; years: Set<string> };
const exactAlbumPart = (value: unknown) => normalizeAlbumValue(value).normalize("NFC").toLowerCase();
function albumFolderKey(title: string, directory: string) {
  return exactAlbumPart(title) + "\0" + directory;
}
function explicitAlbumArtist(song: Song) {
  const value = normalizeAlbumValue(song.albumArtist);
  return /^(?:unknown|unknown artist|n\/a|untitled)$/i.test(value) ? "" : value;
}
function albumAnchor(stats: AlbumFolderStats | undefined, title: string, directory: string, song: Song) {
  // A generic download directory can include unrelated albums with the same title.
  // Only use a sole explicit album-level tag from a dedicated same-title release folder.
  if (!stats || stats.tagged.size !== 1 || stats.years.size > 1) return "";
  const folder = directory.split("/").at(-1);
  const name = stats.tagged.values().next().value || "";
  if (exactAlbumPart(name) === exactAlbumPart(leadArtistCredit(song.artist))) return name;
  const track = albumTrackNumber(song);
  // A different performer claiming an already occupied position is not a proven
  // track of this release. Avoid absorbing alternate versions or mismatches.
  if (track && stats.taggedSlots.has(albumDiscNumber(song) + ":" + track)) return "";
  return exactAlbumPart(folder) === exactAlbumPart(title) ? name : "";
}

function tallyCredit(tally: CreditTally, name: string) {
  if (!name || name.toLocaleLowerCase() === "unknown artist") return;
  const key = exactAlbumPart(name);
  const entry = tally.get(key) || { count: 0, spellings: new Map<string, number>() };
  entry.count += 1;
  entry.spellings.set(name, (entry.spellings.get(name) || 0) + 1);
  tally.set(key, entry);
}

function mostCredited(tally: CreditTally) {
  let best: { count: number; spellings: Map<string, number> } | null = null;
  for (const entry of tally.values()) if (!best || entry.count > best.count) best = entry;
  return best;
}

/**
 * Who an untagged album folder belongs to. A whole lead credit on most of the tracks wins
 * ("Madvillain" over three "Madlib & MF DOOM" tracks), then any single artist on most of them
 * (an explicitly credited guest shared across tracks). Only folders with no such artist are compilations, so one
 * stray duet, mis-tagged download or "unknown artist" track no longer turns an album into Various Artists.
 */
function albumFolderArtist(stats: AlbumFolderStats): string | null {
  for (const tally of [stats.leads, stats.credits]) {
    const best = mostCredited(tally);
    if (best && best.count * 2 > stats.tracks) return preferredArtistSpelling(best.spellings);
  }
  return stats.leads.size > 1 ? null : "";
}

type AlbumIdentity = {
  title: string;
  albumArtist: string;
  groupKey: string;
  directory: string;
  compilation: boolean;
  distinctYear: string;
  ambiguous: boolean;
};

function visitAlbumIdentities(inputSongs: readonly Song[], visit: (song: Song, identity: AlbumIdentity) => void) {
  const folders = new Map<string, AlbumFolderStats>();
  const taggedReleaseYears = new Map<string, string | null>();
  const releaseKey = (title: string, artist: string) => JSON.stringify([exactAlbumPart(title), exactAlbumPart(artist)]);

  for (const song of inputSongs) {
    if (!isPlayableSong(song) || !isUsefulAlbumName(song.album)) continue;
    const tag = explicitAlbumArtist(song);
    const year = getAlbumYear(song);
    if (tag && year && exactAlbumPart(tag) !== "various artists") {
      const key = releaseKey(song.album, tag);
      const prior = taggedReleaseYears.get(key);
      taggedReleaseYears.set(key, prior === undefined || prior === year ? year : null);
    }
    const directory = songAlbumDirectory(song);
    if (!directory) continue;
    const group = albumFolderKey(song.album, directory);
    let stats = folders.get(group);
    if (!stats) { stats = { tracks: 0, leads: new Map(), credits: new Map(), tagged: new Map(), taggedSlots: new Set(), years: new Set() }; folders.set(group, stats); }
    if (year) stats.years.add(year);
    if (tag) {
      stats.tagged.set(exactAlbumPart(tag), tag);
      const track = albumTrackNumber(song);
      if (track) stats.taggedSlots.add(albumDiscNumber(song) + ":" + track);
      continue;
    }
    stats.tracks += 1;
    tallyCredit(stats.leads, leadArtistCredit(song.artist));
    for (const name of songArtistCredits(song)) tallyCredit(stats.credits, name);
  }
  const folderArtists = new Map<string, string | null>();
  for (const [group, stats] of folders) folderArtists.set(group, albumFolderArtist(stats));

  inputSongs.forEach((song) => {
    if (!isPlayableSong(song) || !isUsefulAlbumName(song.album)) return;

    const title = normalizeAlbumValue(song.album);
    const directory = songAlbumDirectory(song);
    const folderKey = albumFolderKey(title, directory);
    const tagged = explicitAlbumArtist(song);
    const stats = folders.get(folderKey);
    const anchor = tagged ? "" : albumAnchor(stats, title, directory, song);
    // Ambiguous tagged albums and editions must not absorb untagged neighbors.
    const ambiguous = !tagged && Boolean(stats?.tagged.size && !anchor);
    const folderArtist = !tagged && !anchor && directory ? folderArtists.get(folderKey) : undefined;
    const albumArtist = tagged || anchor || (folderArtist === null ? "Various Artists" : folderArtist || getAlbumArtist(song));
    const compilation = folderArtist === null || exactAlbumPart(albumArtist) === "various artists";
    const conflictingYears = (stats?.years.size ?? 0) > 1 ||
      (!compilation && !ambiguous && taggedReleaseYears.get(releaseKey(title, albumArtist)) === null);
    const folderYear = stats?.tagged.size === 1 && stats.tagged.has(exactAlbumPart(albumArtist)) && stats.years.size === 1
      ? stats.years.values().next().value : undefined;
    const distinctYear = conflictingYears ? "__edition_" + (getAlbumYear(song) || folderYear || "unknown") : "";
    const groupKey = JSON.stringify([exactAlbumPart(title), exactAlbumPart(albumArtist), compilation || ambiguous ? directory : "", distinctYear, ambiguous]);
    visit(song, { title, albumArtist, groupKey, directory, compilation, distinctYear, ambiguous });
  });
}

export function albumIdentityKeys(inputSongs: readonly Song[]) {
  const bySong = new Map<string, string>();
  visitAlbumIdentities(inputSongs, (song, { albumArtist, groupKey }) => {
    if (exactAlbumPart(albumArtist) !== "unknown artist") bySong.set(song.id, groupKey);
  });
  return bySong;
}

export function buildLocalAlbumEntries(inputSongs: Song[]): LocalAlbumEntry[] {
  const groups = new Map<string, LocalAlbumEntry>();
  visitAlbumIdentities(inputSongs, (song, { title, albumArtist, groupKey, directory, compilation, distinctYear, ambiguous }) => {
    const existing = groups.get(groupKey);

    if (existing) {
      existing.songs.push(song);
      existing.trackCount += 1;
      existing.totalDuration += Math.max(0, Number(song.duration) || 0);
      existing.latestAdded = Math.max(existing.latestAdded, getSongAddedTime(song));
      if (!existing.year) existing.year = getAlbumYear(song);
      if (!existing.coverSong ||
          (!getCardCoverUrl(existing.coverSong) && !getRendererSafeImageUrl(existing.coverSong.coverPath) &&
           (getCardCoverUrl(song) || getRendererSafeImageUrl(song.coverPath)))) {
        existing.coverSong = song;
      }
      return;
    }

    const key = compilation ? albumKeyPart(title) + "__various_" + albumDirectoryId(directory)
      : albumKeyPart(title) + "__" + albumKeyPart(albumArtist);
    const displayId = key + distinctYear + (ambiguous ? "__unassigned_" + albumDirectoryId(directory) : "");
    groups.set(groupKey, {
      id: displayId,
      title,
      artist: prettyMeta(albumArtist),
      albumArtist,
      year: getAlbumYear(song),
      coverSong: song,
      songs: [song],
      trackCount: 1,
      totalDuration: Math.max(0, Number(song.duration) || 0),
      latestAdded: getSongAddedTime(song)
    });
  });

  const idCounts = new Map<string, number>();
  for (const album of groups.values()) idCounts.set(album.id, (idCounts.get(album.id) || 0) + 1);
  return [...groups.entries()].map(([groupKey, album]) => ({
    ...album,
    id: (idCounts.get(album.id) || 0) > 1 ? album.id + "__" + encodeURIComponent(groupKey) : album.id,
    coverSong: pickAlbumCoverSong(album.songs),
    songs: album.songs.map(song => ({song, disc: albumDiscNumber(song), track: albumTrackNumber(song), added: getSongAddedTime(song)}))
      .sort((a,b) => a.disc - b.disc || (a.track || Infinity) - (b.track || Infinity) || a.added - b.added)
      .map(entry => entry.song)
  })).sort((a, b) => b.latestAdded - a.latestAdded || a.title.localeCompare(b.title));
}

export function filterAndSortAlbums(albums: LocalAlbumEntry[], query: string, sortMode: string) {
  const cleanedQuery = normalizeAlbumValue(query).toLowerCase();
  const filtered = cleanedQuery
    ? albums.filter((album) => `${album.title} ${album.artist} ${album.year || ""}`.toLowerCase().includes(cleanedQuery))
    : albums;

  return [...filtered].sort((a, b) => {
    if (sortMode === "title") return a.title.localeCompare(b.title) || a.artist.localeCompare(b.artist);
    if (sortMode === "artist") return a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title);
    if (sortMode === "year") return String(b.year || "0000").localeCompare(String(a.year || "0000")) || a.title.localeCompare(b.title);
    return b.latestAdded - a.latestAdded || a.title.localeCompare(b.title);
  });
}

export function albumTrackIds(album: LocalAlbumEntry | null) {
  return album?.songs.map((song) => song.id).filter(Boolean) ?? [];
}


export const MANUAL_LOCAL_ALBUMS_STORAGE_KEY = "localitfy.manualAlbums.v1";

export function cleanManualAlbumTitle(value: unknown) {
  return normalizeAlbumValue(value).slice(0, 90);
}

export function cleanManualAlbumArtist(value: unknown) {
  return normalizeAlbumValue(value).slice(0, 90);
}

export function cleanManualAlbumYear(value: unknown) {
  const match = String(value || "").match(/(?:19|20)\d{2}/);
  return match?.[0] ?? "";
}

export function normalizeManualLocalAlbums(value: unknown): ManualLocalAlbum[] {
  if (!Array.isArray(value)) return [];

  return value
    .map((item) => {
      const raw = item && typeof item === "object" ? item as any : null;
      if (!raw) return null;

      const title = cleanManualAlbumTitle(raw.title || raw.name);
      const artist = cleanManualAlbumArtist(raw.artist || raw.albumArtist || "local album");
      const songIds: string[] = Array.isArray(raw.songIds)
        ? [...new Set<string>(raw.songIds.map((id: unknown) => String(id || "").trim()).filter((id: string) => Boolean(id)))]
        : [];
      const coverUrl = getRendererSafeImageUrl(raw.coverUrl || raw.coverDataUrl || raw.customCoverUrl || "");

      if (!title || !songIds.length) return null;

      const createdAt = Number(raw.createdAt) || Date.now();
      const updatedAt = Number(raw.updatedAt) || createdAt;

      return {
        id: String(raw.id || makeLocalId("album")).trim() || makeLocalId("album"),
        title,
        artist: artist || "local album",
        year: cleanManualAlbumYear(raw.year),
        coverUrl,
        coverPath: String(raw.coverPath || ""),
        coverSource: String(raw.coverSource || ""),
        embeddedCoverPath: String(raw.embeddedCoverPath || ""),
        songIds,
        createdAt,
        updatedAt,
        sourceType: raw.sourceType === "folder" ? "folder" : "manual",
        sourcePath: typeof raw.sourcePath === "string" ? raw.sourcePath : "",
        folderCoverPath: typeof raw.folderCoverPath === "string" ? raw.folderCoverPath : "",
        importedAt: Number(raw.importedAt) || 0
      } satisfies ManualLocalAlbum;
    })
    .filter(Boolean) as ManualLocalAlbum[];
}

export function normalizeFolderAlbumPathKey(value: unknown) {
  const raw = String(value || "").trim();
  const normalized = raw.replace(/\\+/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
  return /^[A-Za-z]:\//.test(normalized) || /^\\\\/.test(raw) ? normalized.toLowerCase() : normalized;
}

export function folderAlbumPathContains(parentPath: unknown, childPath: unknown) {
  const parent = normalizeFolderAlbumPathKey(parentPath);
  const child = normalizeFolderAlbumPathKey(childPath);
  return Boolean(parent && child && (child === parent || child.startsWith(`${parent}/`)));
}

export function buildManualAlbumSongIdSet(manualAlbums: ManualLocalAlbum[]) {
  const ids = new Set<string>();

  manualAlbums.forEach((album) => {
    if (!Array.isArray(album.songIds)) return;
    album.songIds.forEach((songId) => {
      const cleaned = String(songId || "").trim();
      if (cleaned) ids.add(cleaned);
    });
  });

  return ids;
}

export function buildManualAlbumEntries(manualAlbums: ManualLocalAlbum[], songsById: Map<string, Song>): LocalAlbumEntry[] {
  return manualAlbums
    .map((album) => {
      const albumSongs = album.songIds
        .map((songId) => songsById.get(songId))
        .filter(isPlayableSong);

      if (!albumSongs.length) return null;

      let latestAdded = album.updatedAt || 0;
      let totalDuration = 0;
      for (const song of albumSongs) {
        latestAdded = Math.max(latestAdded, getSongAddedTime(song));
        totalDuration += Math.max(0, Number(song.duration) || 0);
      }

      const customCoverUrl = getRendererSafeImageUrl(album.coverUrl);

      return {
        id: `manual_${album.id}`,
        title: album.title,
        artist: album.artist || "local album",
        albumArtist: album.artist || "local album",
        year: album.year || null,
        customCoverUrl: customCoverUrl || null,
        coverSong: pickManualAlbumCoverSong(album, albumSongs),
        songs: albumSongs,
        trackCount: albumSongs.length,
        totalDuration,
        latestAdded,
        source: "manual",
        sourceType: album.sourceType === "folder" ? "folder" : "manual",
        sourcePath: album.sourcePath || "",
        folderCoverPath: album.folderCoverPath || "",
        importedAt: album.importedAt || 0,
        manualAlbumId: album.id,
        createdAt: album.createdAt,
        updatedAt: album.updatedAt
      } as LocalAlbumEntry & { source: "manual"; sourceType?: "manual" | "folder"; sourcePath?: string; folderCoverPath?: string; importedAt?: number; manualAlbumId: string; createdAt: number; updatedAt: number };
    })
    .filter(Boolean) as LocalAlbumEntry[];
}

/**
 * Select only the eighty songs the album editor displays. Selected songs lead,
 * followed by their cleaned title; stable ties keep the original library order.
 * Sorting all matching songs was unnecessary on larger libraries.
 */
export function pickAlbumDraftSearchResults(
  songs: readonly Song[],
  query: string,
  selectedIds: readonly string[],
  limit = 80
): Song[] {
  const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (!count) return [];
  const selected = new Set(selectedIds);
  type Candidate = { song: Song; selectedRank: number; title: string };
  const best: Candidate[] = [];
  const compare = (a: Candidate, b: Candidate) =>
    a.selectedRank - b.selectedRank || a.title.localeCompare(b.title);

  for (const song of songs) {
    if (!isPlayableSong(song) || !albumSongSearchMatches(song, query)) continue;
    const candidate: Candidate = {
      song,
      selectedRank: selected.has(song.id) ? 0 : 1,
      title: prettyTitle(song.title, 20)
    };
    if (best.length === count && compare(candidate, best[count - 1]) >= 0) continue;

    // Upper bound insertion maintains stable order for equal song titles.
    let left = 0;
    let right = best.length;
    while (left < right) {
      const middle = (left + right) >>> 1;
      if (compare(candidate, best[middle]) >= 0) left = middle + 1;
      else right = middle;
    }
    best.splice(left, 0, candidate);
    if (best.length > count) best.pop();
  }
  return best.map(({ song }) => song);
}

export function albumSongSearchMatches(song: Song, query: string) {
  const cleaned = normalizeAlbumValue(query).toLowerCase();
  if (!cleaned) return true;
  return `${song.title} ${song.artist} ${song.album || ""}`.toLowerCase().includes(cleaned);
}

export function uniquePlayableSongIds(songIds: string[], songsById: Map<string, Song>) {
  const seen = new Set<string>();
  return songIds.filter((songId) => {
    const song = songsById.get(songId);
    if (!isPlayableSong(song) || seen.has(song.id)) return false;
    seen.add(song.id);
    return true;
  });
}

export function uniqueCleanArtistsFromSongs(inputSongs: Song[]) {
  const seen = new Set<string>();
  return inputSongs
    .map((song) => prettyMeta(song.artist || ""))
    .map((artist) => artist.trim())
    .filter((artist) => artist && artist.toLowerCase() !== "unknown artist")
    .filter((artist) => {
      const key = artist.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function suggestAlbumArtistFromSongs(inputSongs: Song[]) {
  const artists = uniqueCleanArtistsFromSongs(inputSongs);
  if (artists.length === 0) return "local album";
  if (artists.length === 1) return artists[0];
  return "various artists";
}
