import { makeLocalId } from "../../shared/storage/localStorage";
import { cleanSongOrderIds } from "../library/library.utils";
import type { Playlist } from "./playlist.types";
import { cleanSmartRules } from "./smartPlaylist";

export function cleanPlaylistArtwork(value: unknown): string | null { return typeof value === "string" && value.length <= 24576 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(value) ? value : null; }

export function cleanPlaylistList(value: unknown, validIds?: Pick<ReadonlySet<string>, "has">, previous?: Playlist[]): Playlist[] {
  if (!Array.isArray(value)) return [];
  const byId = !validIds && previous ? new Map(previous.map(item => [item.id, item])) : null;
  const seen = new Set<string>();
  const output: Playlist[] = [];

  value.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const source = item as Partial<Playlist>;
    const id = String(source.id || makeLocalId("playlist")).trim();
    const name = String(source.name || `playlist ${index + 1}`).trim().slice(0, 120) || `playlist ${index + 1}`;
    if (!id || seen.has(id)) return;
    seen.add(id);
    const prior = byId?.get(id);
    if (source === prior) { output.push(prior); return; }
    const rules = cleanSmartRules(source.rules);
    if (source.rules != null && !rules) throw new TypeError("Invalid smart playlist rules");
    const coverArtwork = cleanPlaylistArtwork(source.coverArtwork);
    output.push({
      id,
      name,
      songIds: prior && prior.songIds === source.songIds ? prior.songIds : cleanSongOrderIds(source.songIds, validIds),
      createdAt: Number.isFinite(Number(source.createdAt)) && Number(source.createdAt) > 0
        ? Number(source.createdAt)
        : Date.now(),
      ...(rules ? { rules } : {}),
      ...(coverArtwork ? { coverArtwork } : {})
    });
  });

  return output;
}
