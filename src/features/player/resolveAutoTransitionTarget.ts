import { isPlayableSong } from "../library/library.utils";
import type { Song } from "../library/song.types";
import type { Playlist } from "../playlists/playlist.types";
import type { RepeatMode } from "./player.types";

/** Preserve the original queue > source loop > playlist > library priority. */
export type AutoTransitionInputs = {
  playableSongs: Song[];
  currentSong: Song | null;
  repeatMode: RepeatMode;
  playQueue: string[];
  songsById: Map<string, Song>;
  activePlaylist: Playlist | null;
  activePlaylistSongs: Song[];
  isShuffle: boolean;
  repeatPlaylist: boolean;
  currentId: string;
  sourceLoopRestart: () => { song: Song; rest: string[] } | null;
  currentIndex: () => number;
  buildShuffleQueue: (songs: Song[], avoidFirstSongId?: string) => { nextSong: Song | null; queuedSongIds: string[] };
};

export function resolveAutoTransitionTarget({
  playableSongs, currentSong, repeatMode, playQueue, songsById,
  activePlaylist, activePlaylistSongs, isShuffle, repeatPlaylist, currentId,
  sourceLoopRestart, currentIndex, buildShuffleQueue
}: AutoTransitionInputs, intent: "anticipate" | "advance" = "anticipate") {
    if (!playableSongs.length || (!currentSong && intent === "anticipate")) return null;

    if (repeatMode === "one" && intent === "anticipate") {
      // Single-song loop must not use hidden crossfade/preload audio.
      // The ended handler restarts the same track directly, which prevents
      // repeat-one from accidentally advancing to another song.
      return null;
    }

    const queuedIndex = playQueue.findIndex((songId) => isPlayableSong(songsById.get(songId)));
    if (queuedIndex !== -1) {
      const queuedSong = songsById.get(playQueue[queuedIndex]);
      if (queuedSong) {
        return {
          song: queuedSong,
          playlistId: activePlaylist?.songIds.includes(queuedSong.id) ? activePlaylist.id : null,
          kind: "queue" as const,
          queuedIndex
        };
      }
    }

    const sourceLoop = sourceLoopRestart();
    if (sourceLoop) {
      // A one-song loop restarts through the ended handler instead of crossfading into itself.
      return intent === "anticipate" && sourceLoop.song.id === currentSong?.id
        ? null
        : { song: sourceLoop.song, playlistId: null, kind: "source-loop" as const, rest: sourceLoop.rest };
    }

    if (activePlaylist && currentSong) {
      const playlistIndex = activePlaylistSongs.findIndex((song) => song.id === currentSong.id);

      if (playlistIndex !== -1) {
        if (isShuffle && activePlaylistSongs.length > 1) {
          const { nextSong, queuedSongIds } = buildShuffleQueue(activePlaylistSongs, currentSong.id);

          if (nextSong) {
            return {
              song: nextSong,
              playlistId: activePlaylist.id,
              kind: "playlist-shuffle" as const, rest: queuedSongIds
            };
          }
        }

        const playlistNext = activePlaylistSongs[playlistIndex + 1] || (repeatPlaylist || repeatMode === "all" ? activePlaylistSongs[0] : null);

        if (playlistNext && (intent === "advance" || playlistNext.id !== currentSong.id)) {
          return {
            song: playlistNext,
            playlistId: activePlaylist.id,
            kind: "playlist" as const,
            rest: activePlaylistSongs.slice(activePlaylistSongs.findIndex((song) => song.id === playlistNext.id) + 1).map(song => song.id)
          };
        }

        return null;
      }
    }

    if (isShuffle && playableSongs.length > 1) {
      const { nextSong, queuedSongIds } = buildShuffleQueue(playableSongs, currentId);

      if (nextSong) {
        return {
          song: nextSong,
          playlistId: null,
          kind: "library-shuffle" as const, rest: queuedSongIds
        };
      }
    }

    const index = currentIndex();

    if (index === -1) {
      const firstSong = playableSongs[0];
      return firstSong ? { song: firstSong, playlistId: null, kind: "library" as const } : null;
    }

    const nextSong = playableSongs[index + 1] || (repeatMode === "all" ? playableSongs[0] : null);

    return nextSong
      ? {
          song: nextSong,
          playlistId: null,
          kind: "library" as const
        }
      : null;
  }



// A fade can outlive its React render. Resolve against the live queue: drop only
// entries the selection already skipped, never a later user's "Play next".
export function queueAfterTransition(selectedQueue: string[], liveQueue: string[], target: NonNullable<ReturnType<typeof resolveAutoTransitionTarget>>) {
  if (target.kind === "queue") {
    const incoming = liveQueue.indexOf(target.song.id);
    if (incoming < 0) return liveQueue;
    const skipped = new Set(selectedQueue.slice(0, target.queuedIndex));
    return [...liveQueue.slice(0, incoming).filter(id => !skipped.has(id)), ...liveQueue.slice(incoming + 1)];
  }
  // No playable item existed in selectedQueue for any automatically generated target.
  const rest = "rest" in target ? target.rest ?? [] : [];
  if (selectedQueue === liveQueue) return !rest.length && !liveQueue.length ? liveQueue : rest;
  if (!liveQueue.length) return liveQueue;
  const skipped = new Set(selectedQueue);
  const explicit = liveQueue.filter(id => !skipped.has(id));
  const alreadyQueued = new Set(explicit);
  return [...explicit, ...rest.filter(id => !alreadyQueued.has(id))];
}
