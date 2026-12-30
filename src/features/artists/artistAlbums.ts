import type { LocalAlbumEntry } from "../albums/album.types";
import type { Song } from "../library/song.types";
import { splitArtistCredits } from "./artistCredits";

export function selectArtistAlbums(albums: readonly LocalAlbumEntry[], members: readonly Song[], artistId: string): LocalAlbumEntry[] {
  const memberIds = new Set(members.map((song) => song.id));
  const seen = new Set<string>();
  const ranked: { album: LocalAlbumEntry; own: number }[] = [];
  for (const album of albums) {
    if (seen.has(album.id) || !album.songs.some((song) => memberIds.has(song.id))) continue;
    seen.add(album.id);
    const own = splitArtistCredits(album.albumArtist || album.artist).some((credit) => credit.toLocaleLowerCase() === artistId) ? 0 : 1;
    ranked.push({ album, own });
  }
  return ranked.sort((a, b) => a.own - b.own ||
    String(b.album.year || "").localeCompare(String(a.album.year || "")) ||
    a.album.title.localeCompare(b.album.title) || a.album.id.localeCompare(b.album.id)).map(({ album }) => album);
}
