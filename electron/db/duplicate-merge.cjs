"use strict";

function createSongRedirectsTable(database) {
  database.exec(`CREATE TABLE IF NOT EXISTS song_redirects (
    removedId TEXT PRIMARY KEY,
    keptId TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    CHECK (removedId <> keptId)
  );
  CREATE INDEX IF NOT EXISTS idx_song_redirects_kept ON song_redirects(keptId);`);
}

function listSongRedirects(database) {
  return database.prepare(`SELECT removedId, keptId FROM song_redirects
    WHERE NOT EXISTS (SELECT 1 FROM songs WHERE id=removedId)`).all().map(row => [row.removedId,row.keptId]);
}

function resolveSongRedirect(database, id) {
  return database.prepare(`SELECT keptId FROM song_redirects WHERE removedId=? AND NOT EXISTS (SELECT 1 FROM songs WHERE id=removedId)`).get(id)?.keptId ?? null;
}

/**
 * Fold each removed duplicate into the copy being kept, in one transaction: likes, play counts,
 * last played, playlist positions, listening history and a lyrics choice move over before the
 * removed rows are deleted. Audio files are not touched here.
 */
function mergeDuplicateSongs(database, merges) {
  const song = database.prepare("SELECT id, liked, playCount, lastPlayed FROM songs WHERE id = ?");
  const updateKept = database.prepare("UPDATE songs SET liked = ?, playCount = ?, lastPlayed = ? WHERE id = ?");
  const dropPlaylistDuplicate = database.prepare(`DELETE FROM playlist_songs WHERE songId = @remove
    AND playlistId IN (SELECT playlistId FROM playlist_songs WHERE songId = @keep)`);
  const movePlaylistRows = database.prepare("UPDATE playlist_songs SET songId = @keep WHERE songId = @remove");
  const moveHistory = database.prepare("UPDATE play_events SET songId = @keep WHERE songId = @remove");
  const moveLyrics = database.prepare(`UPDATE lyrics_selections SET songId = @keep WHERE songId = @remove
    AND NOT EXISTS (SELECT 1 FROM lyrics_selections WHERE songId = @keep)`);
  const remove = database.prepare("DELETE FROM songs WHERE id = ?");
  const updateRedirects = database.prepare("UPDATE song_redirects SET keptId=@keep WHERE keptId=@remove AND removedId<>@keep");
  const removeSelf = database.prepare("DELETE FROM song_redirects WHERE removedId=@keep AND keptId=@remove");
  const insertRedirect = database.prepare(`INSERT INTO song_redirects (removedId,keptId) VALUES (@remove,@keep)
    ON CONFLICT(removedId) DO UPDATE SET keptId=excluded.keptId`);
  const moveLikeClock = database.prepare(`INSERT INTO phone_like_clock (songId,changedAt)
      SELECT @keep,changedAt FROM phone_like_clock WHERE songId=@remove
    ON CONFLICT(songId) DO UPDATE SET changedAt=MAX(changedAt,excluded.changedAt)`);
  const removeClock = database.prepare("DELETE FROM phone_like_clock WHERE songId=?");
  return database.transaction((items) => {
    const removed = [];
    for (const { keepId, removeIds } of items) {
      const kept = song.get(keepId);
      if (!kept) throw new Error("A song to keep is no longer in the library. Scan again.");
      let liked = Number(kept.liked) ? 1 : 0; let playCount = Number(kept.playCount) || 0; let lastPlayed = kept.lastPlayed || null;
      for (const removeId of removeIds) {
        const other = song.get(removeId);
        if (!other) throw new Error("A duplicate is no longer in the library. Scan again.");
        liked = liked || (Number(other.liked) ? 1 : 0);
        playCount += Number(other.playCount) || 0;
        if (other.lastPlayed && (!lastPlayed || String(other.lastPlayed) > String(lastPlayed))) lastPlayed = other.lastPlayed;
        const ids = { keep: keepId, remove: removeId };
        dropPlaylistDuplicate.run(ids); movePlaylistRows.run(ids); moveHistory.run(ids); moveLyrics.run(ids);
        removeSelf.run(ids); updateRedirects.run(ids); insertRedirect.run(ids);
        moveLikeClock.run(ids); removeClock.run(removeId);
        remove.run(removeId);
        removed.push(removeId);
      }
      updateKept.run(liked, playCount, lastPlayed, keepId);
    }
    return removed;
  }).immediate(merges);
}

/** Current audio profiles (vector bytes) for songs whose analysed file is still the song's file. */
function listAudioProfiles(database, modelId, analyzerVersion, ids) {
  return database.prepare(`SELECT a.songId, a.vector FROM song_analysis a JOIN songs s ON s.id = a.songId
    WHERE a.status = 'ready' AND a.modelId = ? AND a.analyzerVersion = ? AND a.filePath = s.filePath
    ${ids ? "AND a.songId IN (SELECT value FROM json_each(?))" : ""}`).all(modelId, analyzerVersion, ...(ids ? [JSON.stringify(ids)] : []));
}

module.exports = { createSongRedirectsTable, listSongRedirects, resolveSongRedirect, mergeDuplicateSongs, listAudioProfiles };
