const crypto = require("node:crypto");

function legacyPairingBinding(state) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!state || (state.libraryId !== undefined && (typeof state.libraryId !== "string" || !uuid.test(state.libraryId))) || !Array.isArray(state.devices) ||
      state.devices.some(device => !device || typeof device.id !== "string" || !uuid.test(device.id) || typeof device.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(device.tokenHash))) return null;
  const devices = state.devices.map(device=>[device.id,device.tokenHash]).sort((a,b)=>a[0].localeCompare(b[0]));
  if (new Set(devices.map(row=>row[0])).size !== devices.length) return null;
  return {libraryId: state.libraryId || "", fingerprint: crypto.createHash("sha256").update(JSON.stringify(devices)).digest("hex")};
}

/**
 * One durable receipt per paired phone. Changes and their receipt commit in the same SQLite transaction.
 * phone_like_clock keeps when each song's like last changed (Mac clock), so the newest tap wins on either device.
 */
function createPhoneSyncTable(database) {
  database.exec(`CREATE TABLE IF NOT EXISTS phone_sync_receipts (
    deviceId TEXT PRIMARY KEY, sequence INTEGER NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL
  )`);
  database.exec("CREATE TABLE IF NOT EXISTS phone_like_clock (songId TEXT PRIMARY KEY, changedAt INTEGER NOT NULL)");
}

function readLikeClock(database, songId) {
  return Number(database.prepare("SELECT changedAt FROM phone_like_clock WHERE songId = ?").get(songId)?.changedAt || 0);
}

function writeLikeClock(database, songId, changedAt) {
  database.prepare(`INSERT INTO phone_like_clock (songId, changedAt) VALUES (?, ?)
    ON CONFLICT(songId) DO UPDATE SET changedAt = excluded.changedAt`).run(songId, Math.round(changedAt));
}

function applyPhoneSyncBatch(database, deviceId, sequence, digest, apply) {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Update the Android app before syncing");
  return database.transaction(() => {
    const previous = database.prepare("SELECT sequence, digest, result FROM phone_sync_receipts WHERE deviceId = ?").get(deviceId);
    if (previous?.sequence === sequence && previous.digest === digest) {
      return { replayed: true, result: JSON.parse(previous.result) };
    }
    if (sequence !== (previous?.sequence || 0) + 1) throw new Error("Sync batch is out of order; no changes were applied");
    const result = apply();
    database.prepare(`INSERT INTO phone_sync_receipts (deviceId, sequence, digest, result) VALUES (?, ?, ?, ?)
      ON CONFLICT(deviceId) DO UPDATE SET sequence = excluded.sequence, digest = excluded.digest, result = excluded.result`)
      .run(deviceId, sequence, digest, JSON.stringify(result));
    return { replayed: false, result };
  })();
}

module.exports = { legacyPairingBinding, createPhoneSyncTable, applyPhoneSyncBatch, readLikeClock, writeLikeClock };
