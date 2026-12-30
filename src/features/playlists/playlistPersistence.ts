import type { Playlist } from "./playlist.types";
import { rebasePlaylists, sameStoredPlaylist } from "./playlistMerge";

export const samePlaylists = (a: Playlist[], b: Playlist[]) => a === b || (a.length === b.length && a.every((item, i) => sameStoredPlaylist(item, b[i])));

export function createPlaylistPersistence({ read, save, publish, journal, failed }: {
  read: () => Promise<Playlist[]>;
  save: (next: Playlist[], expected: Playlist[]) => Promise<Playlist[]>;
  publish: (next: Playlist[]) => void;
  journal: (base: Playlist[], draft: Playlist[]) => void;
  failed: (error: unknown, recoveryDurable: boolean, databaseSaved: boolean) => void;
}) {
  let base: Playlist[] = [], draft: Playlist[] = [], initialized = false, remoteChanged = false;
  let pending: Promise<boolean> | null = null;
  let journalError: unknown;
  let lastJournal: {base: Playlist[]; draft: Playlist[]} | undefined;
  const persistDraft = () => {
    if (lastJournal?.base === base && lastJournal.draft === draft && journalError === undefined) return true;
    try { journal(base, draft); lastJournal = {base, draft}; journalError = undefined; return true; }
    catch (error) { journalError = error; return false; }
  };
  const adopt = (remote: Playlist[]) => {
    draft = samePlaylists(base, draft) ? remote : rebasePlaylists(base, draft, remote).playlists;
    base = remote;
    persistDraft();
    publish(draft);
  };
  const finish = () => {
    if (persistDraft()) return true;
    failed(journalError, false, true);
    return false;
  };
  async function drain() {
    try {
      for (let retry = 0; retry < 8; retry++) {
        if (remoteChanged) {
          remoteChanged = false;
          let remote: Playlist[];
          try { remote = await read(); }
          catch (error) { remoteChanged = true; throw error; }
          if (!samePlaylists(base, remote)) adopt(remote);
        }
        if (samePlaylists(base, draft)) {
          if (remoteChanged) continue;
          return finish();
        }
        const sent = draft;
        let saved: Playlist[];
        try { saved = await save(sent, base); }
        catch (error) {
          if (/playlist conflict/i.test(String(error))) { remoteChanged = true; continue; }
          throw error;
        }
        draft = sent === draft ? saved : rebasePlaylists(sent, draft, saved).playlists;
        base = saved;
        persistDraft();
        publish(draft);
        if (!remoteChanged && samePlaylists(base, draft)) return finish();
      }
      throw new Error("Playlist changes are still pending. Retry to save.");
    } catch (error) {
      const durable = persistDraft();
      failed(error, durable, false);
      return false;
    }
  }
  function flush(): Promise<boolean> {
    if (!initialized) return Promise.resolve(true);
    if (pending) return pending;
    pending = Promise.resolve().then(drain).then(ok => {
      pending = null;
      // An edit or remote notification can arrive after drain's final check.
      return ok && (remoteChanged || !samePlaylists(base, draft)) ? flush() : ok;
    }, error => { pending = null; throw error; });
    return pending;
  }
  return {
    initialize(remote: Playlist[], recovery?: { base: Playlist[]; draft: Playlist[] }) {
      lastJournal = undefined;
      base = remote;
      draft = recovery ? rebasePlaylists(recovery.base, recovery.draft, remote).playlists : remote;
      initialized = true;
      persistDraft();
      publish(draft);
    },
    current: () => draft,
    committed: () => base,
    set(next: Playlist[]) {
      if (samePlaylists(draft, next)) return;
      draft = next;
      persistDraft();
      publish(draft);
      if (initialized) void flush();
    },
    remote(next: Playlist[]) {
      // The bootstrap snapshot may predate this notification. Read the latest
      // state after initialization instead of overwriting it with that snapshot.
      if (!initialized || pending) { remoteChanged = true; return; }
      adopt(next);
      if (!samePlaylists(base, draft) || journalError !== undefined) void flush();
    },
    flush
  };
}
