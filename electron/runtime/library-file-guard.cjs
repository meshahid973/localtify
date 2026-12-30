"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { filePathKey } = require("./path-identity.cjs");

const active = new Map();
const retired = new Set();
const key = value => filePathKey(path.resolve(String(value)));
function identity(value) {
  try {
    const stat = fs.statSync(value, {bigint:true});
    return stat.ino ? `${stat.dev}:${stat.ino}` : key(fs.realpathSync(value));
  } catch { return null; }
}

function assertSongPathAvailable(value) {
  if (!value || (!active.size && !retired.size)) return;
  const name = key(value);
  if (active.has(name)) throw new Error("A duplicate cleanup is moving this file. Retry the import or relink after it finishes.");
  if (retired.has(name)) {
    if (!fs.existsSync(value)) throw new Error("The file was moved to the Trash during duplicate cleanup. Import its remaining copy instead.");
    retired.delete(name);
  }
  if (retired.size && !fs.existsSync(value)) throw new Error("A file disappeared during duplicate cleanup. Retry the import or relink.");
  if (active.size) {
    const candidate = identity(value);
    if (!candidate || [...active.values()].includes(candidate)) throw new Error("A duplicate cleanup is moving this file. Retry after it finishes.");
  }
}

async function withTrashReservation(file, trash, stillUnreferenced) {
  const name = key(file);
  if (active.has(name)) return false;
  const fileIdentity = identity(file);
  if (!fileIdentity || !stillUnreferenced()) return false;
  // The import/relink database commit must not create a reference while the native trash operation yields.
  active.set(name, fileIdentity);
  try {
    await trash(file);
    retired.add(name);
    return true;
  } finally {
    if (!fs.existsSync(file)) retired.add(name);
    active.delete(name);
  }
}

module.exports = { assertSongPathAvailable, withTrashReservation };
