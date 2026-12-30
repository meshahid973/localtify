import type { Song } from "../library/song.types";
import { albumIdentityKeys } from "../albums/album.runtime";

export const PLAYLIST_COLLAGE_TILES = 4;

/** Group actual artwork aliases and known album identities, then choose the earliest real cover in each group. */
export function pickPlaylistCollageSongs(songs: readonly Song[], albumIds?: ReadonlyMap<string, string>, preferArtwork = false): Song[] {
  const parents: number[] = [], size: number[] = [];
  const byKey = new Map<string, number>();
  const hasArt = new Set<number>();
  const placeholder = new Map<number, string>();
  const albums = albumIds ?? albumIdentityKeys(songs);
  function root(i: number) {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]];
      i = parents[i];
    }
    return i;
  }
  function addKey(key: string, i: number) {
    const prior = byKey.get(key);
    if (prior === undefined) { byKey.set(key, i); return; }
    let a = root(i), b = root(prior);
    if (a === b) return;
    if (size[a] < size[b]) [a, b] = [b, a];
    parents[b] = a;
    size[a] += size[b];
  }
  songs.forEach((song, i) => {
    if (!song) return;
    parents[i] = i;
    size[i] = 1;
    const album = albums.get(song.id);
    if (album) addKey("album:" + album, i);
    addKey("song:" + song.id, i);
    if (song.usesFallbackCover || song.coverSource === "fallback" || song.coverSource === "none") {
      const visible = song.coverUrl || song.coverThumbUrl || song.coverThumbnailUrl || song.thumbnailUrl;
      if (visible) placeholder.set(i, visible);
      return;
    }
    for (const source of [song.coverPath, song.coverUrl, song.coverFullUrl, song.coverThumbUrl, song.coverThumbnailUrl, song.thumbnailUrl]) {
      if (!source?.trim()) continue;
      addKey("cover:" + source.trim(), i);
      hasArt.add(i);
    }
  });
  const groups = new Map<number, { index: number; count: number }>();
  songs.forEach((song, i) => {
    if (!song) return;
    const id = root(i), group = groups.get(id);
    if (!group) { groups.set(id, { index: i, count: 1 }); return; }
    group.count++;
    if (!hasArt.has(group.index) && hasArt.has(i)) group.index = i;
  });
  // Deduplicate displayed placeholders only after selecting each album's real cover.
  const seenPlaceholders = new Map<string, { index: number; count: number }>();
  const all = [...groups.values()].filter(group => {
    const source = placeholder.get(group.index);
    if (!source) return true;
    const real = byKey.get("cover:" + source);
    const prior = real === undefined ? seenPlaceholders.get(source) : groups.get(root(real));
    if (!prior) { seenPlaceholders.set(source, group); return true; }
    prior.count += group.count;
    return false;
  });
  const withArt = preferArtwork ? all.filter(group => hasArt.has(group.index)) : all;
  const ordered = withArt.length ? withArt : all;
  if (ordered.length >= PLAYLIST_COLLAGE_TILES) return ordered.slice(0, PLAYLIST_COLLAGE_TILES).map(group => songs[group.index]);
  const best = ordered.reduce<(typeof ordered)[number] | undefined>((best, group) => !best || group.count > best.count ? group : best, undefined);
  return best ? [songs[best.index]] : [];
}
