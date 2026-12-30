import type { Playlist } from "./playlist.types";
import { sameStoredPlaylist } from "./playlistMerge";
import { cleanSmartRules } from "./smartPlaylist";

export type PlaylistRecovery = {base: Playlist[]; draft: Playlist[]};
type Edit = {
  id: string; name?: string; createdAt?: number; rules?: Playlist["rules"] | null;
  coverArtwork?: string | null; members?: [number, number, string[]];
};

function editBetween(base: Playlist, next: Playlist): Edit {
  const edit: Edit = {id: next.id};
  if (base.name !== next.name) edit.name = next.name;
  if (base.createdAt !== next.createdAt) edit.createdAt = next.createdAt;
  if (base.coverArtwork !== next.coverArtwork) edit.coverArtwork = next.coverArtwork ?? null;
  if (base.rules !== next.rules && JSON.stringify(base.rules) !== JSON.stringify(next.rules)) edit.rules = next.rules ?? null;
  const a = base.songIds, b = next.songIds;
  if (a !== b) {
    const min = Math.min(a.length, b.length);
    let start = 0, end = 0;
    while (start < min && a[start] === b[start]) start++;
    while (end < min - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
    if (start !== a.length || start !== b.length) edit.members = [start, a.length - start - end, b.slice(start, b.length - end)];
  }
  return edit;
}

// Retain the touched base record: recovery can restore an edited playlist even if another device deleted it.
export function encodePlaylistRecovery(base: Playlist[], next: Playlist[]) {
  const previous = new Map(base.map(item => [item.id, item]));
  const retained: Playlist[] = [], draft: (Playlist | Edit)[] = [];
  for (const item of next) {
    const before = previous.get(item.id);
    if (!before) { draft.push(item); continue; }
    previous.delete(item.id);
    if (!sameStoredPlaylist(before, item)) {
      retained.push(before);
      draft.push(editBetween(before, item));
    }
  }
  return {version: 3, base: retained.concat([...previous.values()]), draft};
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validPlaylist(value: unknown): value is Playlist {
  return record(value) && typeof value.id === "string" && !!value.id && typeof value.name === "string" &&
    typeof value.createdAt === "number" && Number.isFinite(value.createdAt) &&
    Array.isArray(value.songIds) && value.songIds.every(id => typeof id === "string") &&
    (value.coverArtwork === undefined || typeof value.coverArtwork === "string") &&
    (value.rules == null || !!cleanSmartRules(value.rules));
}
function validSnapshot(value: unknown): value is Playlist[] {
  return Array.isArray(value) && value.every(validPlaylist) && new Set(value.map(item => item.id)).size === value.length;
}

function applyEdit(before: Playlist, value: Record<string, unknown>): Playlist | null {
  if (Object.keys(value).some(key => !["id", "name", "createdAt", "rules", "coverArtwork", "members"].includes(key))) return null;
  const {members, coverArtwork, rules, ...meta} = value;
  let songIds = before.songIds;
  if (members !== undefined) {
    if (!Array.isArray(members) || members.length !== 3) return null;
    const [start, count, add] = members;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count < 0 || start + count > songIds.length ||
        !Array.isArray(add) || !add.every(id => typeof id === "string")) return null;
    songIds = songIds.slice(0, start).concat(add, songIds.slice(start + count));
  }
  const next = {...before, ...meta, songIds,
    ...(coverArtwork !== undefined ? {coverArtwork: coverArtwork ?? undefined} : {}),
    ...(rules !== undefined ? {rules: rules ?? undefined} : {})};
  return validPlaylist(next) ? next : null;
}

export function decodePlaylistRecovery(value: unknown): PlaylistRecovery | null {
  if (!record(value) || !validSnapshot(value.base)) return null;
  if (value.version === undefined) return validSnapshot(value.draft) ? {base: value.base, draft: value.draft} : null;
  if (value.version !== 3 || !Array.isArray(value.draft)) return null;
  const previous = new Map(value.base.map(item => [item.id, item]));
  const seen = new Set<string>(), draft: Playlist[] = [];
  for (const entry of value.draft) {
    if (!record(entry) || typeof entry.id !== "string" || seen.has(entry.id)) return null;
    const before = previous.get(entry.id);
    const item = before ? applyEdit(before, entry) : validPlaylist(entry) ? entry : null;
    if (!item) return null;
    seen.add(item.id);
    draft.push(item);
  }
  return {base: value.base, draft};
}
