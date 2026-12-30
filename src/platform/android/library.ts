import { addPendingListeningCounts, cleanSmartRules } from "../../features/playlists/smartPlaylist";
import type { Song } from "../../features/library/song.types";
import type { Settings } from "../../features/settings/settings.types";
import type { PlayEvent } from "../../features/player/listeningHistory";
import { LocaltifyNative } from "./native";
import { readValue, writeValues, writeFileEntry } from "./store";
import type { SyncPlaylist, SyncSongFields } from "./syncMerge";
import type { SyncBatch } from "./syncExchange";

export type FileInfo = { size: number; mtimeMs: number; ext: string };
/** A song as the Mac sends it: library fields plus the versions of its audio and cover files. */
export type RemoteSong = SyncSongFields & Record<string, unknown> & { file: FileInfo; cover: FileInfo | null };
/** `platform` is the computer's process.platform ("darwin", "win32", "linux"), for calling it a Mac or a PC. */
export type Pairing = { url: string; token: string; name: string; platform?: string; sequence?: number; libraryId?: string };
export type SyncRecord = { at: number; ok: boolean; message: string };
type Saved = "owner" | "recoveryArchives" | "detachedPairing" | "remoteSongs" | "edits" | "base" | "playlists" | "settings" | "macFeatures" | "pendingEvents" | "listeningCounts" | "files" | "pairing" | "lastSync" | "pendingSync" | "likeClock" | "clockOffset";

type LocalFiles = Record<string, { audio?: string; audioExt?: string; cover?: string; coverExt?: string; retired?: string[] }>;

type RecoveryArchive = { at: number; computer: Omit<Pairing, "token">; batch?: Omit<SyncBatch, "pairingToken">; remoteSongs: RemoteSong[]; edits: Record<string, Partial<Song>>; base: PhoneLibrary["base"]; playlists: SyncPlaylist[]; pendingEvents: PlayEvent[] };

export const fileKey = (info: FileInfo | null | undefined) => (info ? `${info.size}-${info.mtimeMs}` : "");

/** The phone's copy of the library. Everything persists in IndexedDB; audio and covers live in app storage. */
export class PhoneLibrary {
  paths = { files: "", mediaPrefix: "https://localhost/_localtify_media_/", deviceName: "Android phone" };
  remoteSongs: RemoteSong[] = [];
  /** Phone-side values of the editable fields, keyed by song ID. */
  edits: Record<string, Partial<Song>> = {};
  base: { songs: Record<string, SyncSongFields>; playlists: SyncPlaylist[] } = { songs: {}, playlists: [] };
  playlists: SyncPlaylist[] = [];
  settings: Partial<Settings> = {};
  /** Feature switches set on the Mac (lyrics, analysis, discover); they win over the phone's own settings. */
  macFeatures: Partial<Settings> = {};
  pendingEvents: PlayEvent[] = [];
  listeningCounts: Array<[string, number, number]> | null = null;
  files: LocalFiles = {};
  pairing: Pairing | null = null;
  owner: { libraryId?: string; name: string; rendererScope?: string } | null = null;
  switchingLibrary = false;
  detachedPairing: { pairing: Pairing; batch: SyncBatch } | null = null;
  recoveryArchives: RecoveryArchive[] = [];
  lastSync: SyncRecord | null = null;
  pendingSync: SyncBatch | null = null;
  /** When each song's like last changed (Mac clock): a tap here, or one adopted from the Mac. The newest wins. */
  likeClock: Record<string, number> = {};
  /** Mac clock minus phone clock, measured on the live connection; used for likes tapped while away. */
  clockOffset = 0;
  /** Bumped by every local edit, so a sync can tell whether the phone changed while it was running. */
  revision = 0;
  private loading: Promise<void> | null = null;
  private checkpointDirty = false;
  private pendingWrite: Promise<void> = Promise.resolve();
  private dirtyKeys = new Set<Saved>();
  private indexedSongs: RemoteSong[] | null = null;
  private songsById = new Map<string, RemoteSong>();
  private indexedEvents: PlayEvent[] | null = null;
  private eventIndexById = new Map<string, number>();
  private indexedArchives: RecoveryArchive[] | null = null;
  private archivedEventIds = new Set<string>();
  private finalizedEventVersion = 0;
  private countsCache: { base: PhoneLibrary["listeningCounts"]; events: PlayEvent[]; songs: RemoteSong[]; version: number; result: PhoneLibrary["listeningCounts"] } | null = null;

  private isArchivedEvent(id: string) {
    if (this.indexedArchives !== this.recoveryArchives) {
      this.indexedArchives = this.recoveryArchives;
      const ids = new Set<string>();
      for (const archive of this.recoveryArchives) {
        for (const event of archive.pendingEvents) ids.add(event.id);
        for (const event of archive.batch?.playEvents ?? []) ids.add(event.id);
      }
      this.archivedEventIds = ids;
    }
    return this.archivedEventIds.has(id);
  }

  private pendingEventIndex() {
    // The sync acknowledgement replaces pendingEvents with a filtered array.
    // Invalidate on replacement, while checkpoints reuse the existing index.
    if (this.indexedEvents !== this.pendingEvents ||
        this.eventIndexById.size !== this.pendingEvents.length) {
      this.indexedEvents = this.pendingEvents;
      this.eventIndexById = new Map(this.pendingEvents.map((event, index) => [event.id, index]));
    }
    return this.eventIndexById;
  }

  private remoteSong(id: string) {
    // Sync adopts a new snapshot array; property-only like changes keep the
    // indexed object identity. Never rebuild the map for each playback edit.
    if (this.indexedSongs !== this.remoteSongs) {
      this.indexedSongs = this.remoteSongs;
      this.songsById = new Map(this.remoteSongs.map(song => [song.id, song]));
    }
    return this.songsById.get(id);
  }

  load() {
    this.loading ??= (async () => {
      try { this.paths = await LocaltifyNative.getPaths(); } catch { /* keep defaults outside the app */ }
      const [remoteSongs, edits, base, playlists, settings, macFeatures, pendingEvents, listeningCounts, files, pairing, lastSync, pendingSync, likeClock, clockOffset, detachedPairing, recoveryArchives, owner] = await Promise.all([
        readValue<RemoteSong[]>("remoteSongs", []),
        readValue<Record<string, Partial<Song>>>("edits", {}),
        readValue("base", this.base),
        readValue<SyncPlaylist[]>("playlists", []),
        // Phone defaults: no idle screensaver, no desktop window behaviour.
        readValue<Partial<Settings>>("settings", { idleScreensaverEnabled: false, minimizeToTray: false, startWithWindows: false }),
        readValue<Partial<Settings>>("macFeatures", {}),
        readValue<PlayEvent[]>("pendingEvents", []),
        readValue<Array<[string, number, number]> | null>("listeningCounts", null),
        readValue<LocalFiles>("files", {}),
        readValue<Pairing | null>("pairing", null),
        readValue<SyncRecord | null>("lastSync", null),
        readValue<SyncBatch | null>("pendingSync", null),
        readValue<Record<string, number>>("likeClock", {}),
        readValue<number>("clockOffset", 0),
        readValue<PhoneLibrary["detachedPairing"]>("detachedPairing", null),
        readValue<RecoveryArchive[]>("recoveryArchives", []),
        readValue<PhoneLibrary["owner"]>("owner", null)
      ]);
      Object.assign(this, { remoteSongs, edits, base, playlists, settings, macFeatures, pendingEvents, listeningCounts, files, pairing, lastSync, pendingSync, likeClock, clockOffset, detachedPairing, recoveryArchives, owner });
    })().catch(error => {
      // A transient IndexedDB open or read failure must not permanently
      // poison the boot promise for the lifetime of the WebView.
      this.loading = null;
      throw error;
    });
    return this.loading;
  }

  save(keys: Saved[]) {
    const selected = this.checkpointDirty ? [...new Set([...keys, ...this.checkpointKeys])] : keys;
    for (const key of selected) this.dirtyKeys.add(key);
    const write = this.pendingWrite.catch(() => undefined).then(async () => {
      const snapshot = [...this.dirtyKeys];
      if (!snapshot.length) return;
      this.dirtyKeys.clear();
      try { await writeValues(Object.fromEntries(snapshot.map(key => [key, this[key]]))); }
      catch (error) {
        for (const key of snapshot) this.dirtyKeys.add(key);
        throw error;
      }
    });
    this.pendingWrite = write;
    void write.catch(() => undefined);
    return write;
  }

  async flushWrites(retry = false) {
    for (;;) {
      const pending = this.pendingWrite;
      try { await pending; } catch {
        if (this.pendingWrite === pending) {
          if (!retry || !this.dirtyKeys.size) throw new Error("Could not save phone library. Retry the change or sync again.");
          retry = false;
          await this.save([...this.dirtyKeys]);
        }
      }
      if (this.pendingWrite !== pending) continue;
      if (!this.dirtyKeys.size) return;
      await this.save([...this.dirtyKeys]);
    }
  }

  private readonly checkpointKeys = ["remoteSongs", "playlists", "listeningCounts", "base", "edits", "pendingEvents", "macFeatures", "pairing", "owner", "pendingSync", "likeClock"] as const;

  async saveSyncCheckpoint() {
    // Until this commit succeeds, concurrent edit saves must carry the same baseline/acknowledgement with them.
    // Otherwise a failed checkpoint followed by a successful edit write could persist edits against an older baseline.
    this.checkpointDirty = true;
    await this.save([...this.checkpointKeys]);
    this.checkpointDirty = false;
  }

  async replaceLibrary(pairing: Pairing, owner: NonNullable<PhoneLibrary["owner"]>) {
    const previous = this.owner ?? this.pairing;
    const archive = { at: Date.now(), computer: {name: previous?.name || "Previous library", url: "", libraryId: previous?.libraryId},
      remoteSongs: this.remoteSongs, edits: this.edits, base: this.base, playlists: this.playlists, pendingEvents: this.pendingEvents };
    // Keep paths for cleanup but invalidate file versions, even if two libraries reuse a song ID.
    const files = Object.fromEntries(Object.entries(this.files).map(([id, row]) => [id, {...row, audio: undefined, cover: undefined}]));
    const state = {recoveryArchives: [...this.recoveryArchives, archive], pairing, owner, files,
      remoteSongs: [], edits: {}, base: {songs: {}, playlists: []}, playlists: [], pendingEvents: [], likeClock: {}, clockOffset: 0,
      listeningCounts: null, lastSync: null, macFeatures: {}, settings: {...this.settings, playlistMigrationCompleted: true}};
    await writeValues(state);
    Object.assign(this, state);
  }

  async saveFile(id: string, entry: LocalFiles[string] | null) {
    await writeFileEntry(id, entry);
    if (entry) this.files[id] = entry; else delete this.files[id];
  }

  effectiveSettings(): Partial<Settings> {
    return { ...this.settings, ...this.macFeatures };
  }

  audioPath(id: string, ext: string) {
    return `library/${id}.${ext}`;
  }

  coverPath(id: string, ext: string) {
    return `covers/${id}.${ext}`;
  }

  /** Songs shaped like the Mac's bootstrap payload, pointing at local files. */
  songs(): Song[] {
    return this.remoteSongs.map((remote) => this.toSong(remote));
  }

  private toSong(remote: RemoteSong): Song {
    const local = this.files[remote.id] || {};
    const hasAudio = Boolean(local.audio);
    const cover = local.cover && local.coverExt ? this.coverPath(remote.id, local.coverExt) : "";
    const coverUrl = cover ? `${this.paths.mediaPrefix}${cover}?v=${local.cover}` : "";
    const { file: _file, cover: _cover, ...fields } = remote;
    return {
      ...(fields as unknown as Song),
      ...this.edits[remote.id],
      filePath: hasAudio ? `${this.paths.files}/${this.audioPath(remote.id, local.audioExt || remote.file.ext)}` : "",
      url: "",
      fileExists: hasAudio,
      coverPath: cover ? `${this.paths.files}/${cover}` : "",
      coverUrl,
      coverThumbUrl: coverUrl,
      coverThumbnailUrl: coverUrl,
      thumbnailUrl: coverUrl,
      coverFullUrl: coverUrl,
      fileSizeBytes: remote.file.size
    } as Song;
  }

  /** Current phone values for merging: Mac fields with phone edits on top. */
  phoneSongFields(): SyncSongFields[] {
    return this.remoteSongs.map((remote) => ({ ...remote, ...this.edits[remote.id] } as SyncSongFields));
  }

  patchSong(id: string, patch: Partial<Song>) {
    const remote = this.remoteSong(id);
    if (!remote || this.switchingLibrary) return null;
    const previous = this.edits[id] || {};
    if (Object.keys(patch).length && Object.entries(patch).every(([key, value]) =>
        Object.prototype.hasOwnProperty.call(previous, key) &&
        Object.is((previous as Record<string, unknown>)[key], value))) return this.toSong(remote);
    this.edits[id] = { ...previous, ...patch };
    if (typeof patch.liked === "boolean") this.likeClock[id] = Date.now() + this.clockOffset;
    this.revision += 1;
    void this.save(typeof patch.liked === "boolean" ? ["edits", "likeClock"] : ["edits"]).catch(() => undefined);
    return this.toSong(remote);
  }

  /**
   * A like the Mac has: one it just confirmed from this phone, or one made on the Mac or another phone. It becomes
   * part of the Mac's copy, so the next batch sync doesn't send it again. A newer tap here that is still on its
   * way keeps its place. Returns whether the song's like changed.
   */
  adoptMacLike(id: string, liked: boolean, changedAt: number) {
    const remote = this.remoteSong(id);
    if (!remote || this.switchingLibrary || (this.likeClock[id] || 0) > changedAt) return false;
    const before = this.edits[id]?.liked ?? remote.liked;
    remote.liked = liked;
    if (this.base.songs[id]) this.base.songs[id] = { ...this.base.songs[id], liked };
    if (this.edits[id] && "liked" in this.edits[id]) {
      const { liked: _liked, ...rest } = this.edits[id];
      if (Object.keys(rest).length) this.edits[id] = rest;
      else delete this.edits[id];
    }
    this.likeClock[id] = changedAt;
    void this.save(["remoteSongs", "base", "edits", "likeClock"]).catch(() => undefined);
    return before !== liked;
  }

  savePlaylists(playlists: SyncPlaylist[], finishMigration = false) {
    if (this.switchingLibrary) throw new Error("Library is changing. Please retry after sync.");
    this.playlists = playlists.map(({ id, name, songIds, createdAt, rules, coverArtwork }) => {
      const cleaned = cleanSmartRules(rules);
      if (rules != null && !cleaned) throw new TypeError("Invalid smart playlist rules");
      return { id, name, songIds: [...songIds], createdAt, ...(cleaned ? { rules: cleaned } : {}), ...(coverArtwork ? { coverArtwork } : {}) };
    });
    this.revision += 1;
    if (finishMigration) this.settings = {...this.settings, playlistMigrationCompleted: true};
    void this.save(finishMigration ? ["playlists", "settings"] : ["playlists"]).catch(() => undefined);
    return this.playlists;
  }

  getListeningCounts() {
    const cached = this.countsCache;
    if (cached && cached.base === this.listeningCounts && cached.events === this.pendingEvents &&
        cached.songs === this.remoteSongs && cached.version === this.finalizedEventVersion) return cached.result;
    const result = addPendingListeningCounts(this.listeningCounts, this.pendingEvents, id => {
      const song = this.remoteSong(id);
      return song ? Number(song.durationMs) || (Number(song.duration) || 0) * 1000 : null;
    });
    this.countsCache = {base:this.listeningCounts,events:this.pendingEvents,songs:this.remoteSongs,version:this.finalizedEventVersion,result};
    return result;
  }

  recordPlayEvent(event: PlayEvent) {
    // A still-running playback session must not replay an archived event on another computer.
    if (this.switchingLibrary) throw new Error("Library is changing; keep the listening recovery journal.");
    if (this.isArchivedEvent(event.id)) return true;
    const indices = this.pendingEventIndex();
    const index = indices.get(event.id);
    if (index !== undefined) {
      const previous = this.pendingEvents[index];
      if (previous.updatedAt > event.updatedAt || (previous.outcome !== "active" && event.outcome === "active")) return true;
      if (event.outcome !== "active" || previous.outcome !== "active") this.finalizedEventVersion++;
      this.pendingEvents[index] = event;
    }
    else {
      indices.set(event.id, this.pendingEvents.length);
      this.pendingEvents.push(event);
      if (event.outcome !== "active") this.finalizedEventVersion++;
    }
    this.revision += 1;
    void this.save(["pendingEvents"]).catch(() => undefined);
    return true;
  }
}

export const phoneLibrary = new PhoneLibrary();
