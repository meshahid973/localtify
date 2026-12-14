import type { Song } from "../library/song.types";
import { albumKeyPart, isUsefulAlbumName } from "../albums/album.runtime";

export const PLAYLIST_COLLAGE_TILES = 4;

function coverSourceKey(song: Song) {
  const source = String(song.coverPath || song.coverUrl || song.coverFullUrl || song.coverThumbUrl || song.coverThumbnailUrl || song.thumbnailUrl || "").trim();
  return source ? `cover:${source}` : "";
}

function albumCoverKey(song: Song) {
  // Album name only: track artists vary within an album ("x with y", "x feat. z"), and a false
  // merge of two same-named albums only hides one cover, while a split shows the same art twice.
  return isUsefulAlbumName(song.album) ? `album:${albumKeyPart(song.album)}` : "";
}

function hasCoverSource(song: Song) {
  return Boolean(coverSourceKey(song));
}

/**
 * Picks the songs whose covers fill a playlist collage, one song per distinct cover.
 *
 * Two songs share a cover when they share an album name (embedded art is cached per file, so album
 * tracks rarely share a cover path) or the same cover source. With at least four distinct covers
 * this returns the first four in playlist order; with fewer it returns only the most common cover
 * (ties go to the one that appears first), so the collage never repeats an image.
 */
export function pickPlaylistCollageSongs(songs: readonly Song[]): Song[] {
  type Group = { song: Song; count: number; order: number };
  const groups: Group[] = [];
  const groupByKey = new Map<string, Group>();

  for (const song of songs) {
    if (!song) continue;
    const keys = [albumCoverKey(song), coverSourceKey(song)].filter(Boolean);
    if (!keys.length) keys.push(`song:${song.id}`);

    let group = keys.map((key) => groupByKey.get(key)).find(Boolean);
    if (group) {
      group.count += 1;
      // Show the album's real art rather than a pixel-art fallback when a later track has it.
      if (!hasCoverSource(group.song) && hasCoverSource(song)) group.song = song;
    } else {
      group = { song, count: 1, order: groups.length };
      groups.push(group);
    }
    for (const key of keys) if (!groupByKey.has(key)) groupByKey.set(key, group);
  }

  if (groups.length >= PLAYLIST_COLLAGE_TILES) {
    return groups.slice(0, PLAYLIST_COLLAGE_TILES).map((group) => group.song);
  }

  const mostCommon = groups.reduce<Group | null>(
    (best, group) => (!best || group.count > best.count ? group : best),
    null
  );
  return mostCommon ? [mostCommon.song] : [];
}
