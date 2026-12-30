"use strict";

const fs = require("node:fs");
const path = require("node:path");

function uniquePaths(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = path.normalize(item).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function createUserDataRuntime(options = {}) {
  const {
    app,
    legacyAppDataName = "localitfy",
    sqliteFileName = "localitfy.sqlite"
  } = options;

  if (!app || typeof app.getPath !== "function" || typeof app.setPath !== "function") {
    throw new TypeError("Electron app path runtime is required");
  }

  let stableUserDataPath = "";

  function getStableUserDataPath() {
    return path.join(app.getPath("appData"), legacyAppDataName);
  }

  function configureStableUserDataPath() {
    try {
      const stablePath = getStableUserDataPath();
      fs.mkdirSync(stablePath, { recursive: true });
      app.setPath("userData", stablePath);
      stableUserDataPath = stablePath;
      return stablePath;
    } catch (error) {
      console.log("[localitfy userData path error]", error?.message || error);
      stableUserDataPath = app.getPath("userData");
      return stableUserDataPath;
    }
  }

  function getUserDataRecoveryCandidates() {
    const appData = app.getPath("appData");
    const stablePath = stableUserDataPath || app.getPath("userData");
    return uniquePaths([
      stablePath,
      path.join(appData, "localtify"),
      path.join(appData, "localitfy"),
      path.join(appData, "Electron")
    ]);
  }

  function getCandidateDatabaseInfo(dirPath) {
    const filePath = path.join(dirPath, sqliteFileName);
    try {
      if (!fs.existsSync(filePath)) return null;
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0) return null;
      const wal = fs.statSync(filePath + "-wal", { throwIfNoEntry: false });
      return { dirPath, filePath, size: stat.size, mtimeMs: Math.max(stat.mtimeMs, wal?.mtimeMs || 0) };
    } catch {
      return null;
    }
  }

  async function restoreDatabaseFromOldUserDataIfNeeded() {
    const currentUserDataPath = app.getPath("userData");
    const stableDbPath = path.join(currentUserDataPath, sqliteFileName);
    const stableInfo = getCandidateDatabaseInfo(currentUserDataPath);
    if (stableInfo) return { restored: false, dbPath: stableDbPath, source: stableInfo.filePath };

    if (["", "-wal", "-shm", "-journal"].some(suffix => fs.existsSync(stableDbPath + suffix))) {
      throw new Error("Incomplete database at the current location. Keep its database and journal files together for recovery.");
    }

    const candidates = getUserDataRecoveryCandidates()
      .map(getCandidateDatabaseInfo)
      .filter(Boolean)
      .filter((item) => path.normalize(item.filePath).toLowerCase() !== path.normalize(stableDbPath).toLowerCase())
      .sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.size - a.size));

    const best = candidates[0];
    if (!best) return { restored: false, dbPath: stableDbPath, source: "" };

    const Database = require("better-sqlite3");
    fs.mkdirSync(path.dirname(stableDbPath), { recursive: true });
    const staging = fs.mkdtempSync(path.join(currentUserDataPath, ".localtify-restore-"));
    const snapshot = path.join(staging, sqliteFileName);
    let source, verification;
    try {
      source = new Database(best.filePath, { readonly: true, fileMustExist: true });
      await source.backup(snapshot);
      verification = new Database(snapshot, { readonly: true, fileMustExist: true });
      if (verification.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("Snapshot integrity check failed");
      verification.close();
      verification = null;
      // Publish the complete snapshot without overwriting a concurrent startup's database.
      fs.linkSync(snapshot, stableDbPath);
      return { restored: true, dbPath: stableDbPath, source: best.filePath };
    } catch (error) {
      throw new Error("Could not restore the previous library; the original database was left in place.", { cause: error });
    } finally {
      verification?.close();
      source?.close();
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  return Object.freeze({
    dataFolderName: legacyAppDataName,
    sqliteFileName,
    getStableUserDataPath,
    configureStableUserDataPath,
    getUserDataRecoveryCandidates,
    getCandidateDatabaseInfo,
    restoreDatabaseFromOldUserDataIfNeeded
  });
}

module.exports = { uniquePaths, createUserDataRuntime };
