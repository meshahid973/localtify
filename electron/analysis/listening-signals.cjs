// Signals shared by daily mixes, similar songs and song radio: genre tags, library-centered audio
// profiles, and what listening history says about each song.
const DAY_MS = 24 * 60 * 60 * 1000;
const AUDIO_WEIGHT = .6;
const GENRE_WEIGHT = .4;
const HISTORY_DAYS = 90;
const HISTORY_HALF_LIFE_DAYS = 21;

function dot(a, b) { let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i] * b[i]; return sum; }
function normalize(vector) {
  const norm = Math.sqrt(dot(vector, vector));
  if (norm > 1e-9) for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  else vector.fill(0);
  return vector;
}

function genreKey(text) { return String(text).toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim(); }
// "dance-pop; electronic" -> tags {dance pop, electronic}; words of multi-word tags link related genres.
function genreTags(value) {
  const tags = new Map();
  for (const part of String(value || "").split(/[;,/|]/)) {
    const key = genreKey(part);
    if (key && key.length <= 60 && !tags.has(key)) tags.set(key, part.trim());
  }
  return tags;
}
function genreTokens(tags) {
  const tokens = new Map();
  for (const key of tags.keys()) {
    tokens.set(key, 1);
    const words = key.split(" ");
    if (words.length > 1) for (const word of words) if (word.length > 1 && !tokens.has(word)) tokens.set(word, .5);
  }
  return tokens;
}
/** Cosine similarity of two genre token maps; null when either song is untagged. */
function genreSimilarity(a, b) {
  if (!a.size || !b.size) return null;
  let shared = 0; let normA = 0; let normB = 0;
  for (const [token, weight] of a) { normA += weight * weight; const other = b.get(token); if (other) shared += weight * other; }
  for (const weight of b.values()) normB += weight * weight;
  return shared / Math.sqrt(normA * normB);
}

// Audio profiles share a narrow cone (median cosine ~0.7), so compare them after removing the library mean.
function libraryMean(vectors) {
  const mean = new Float64Array(vectors[0]?.length || 0);
  for (const vector of vectors) for (let i = 0; i < mean.length; i++) mean[i] += vector[i] / vectors.length;
  return mean;
}
function centered(vector, mean) {
  const result = new Float64Array(vector.length);
  for (let i = 0; i < vector.length; i++) result[i] = vector[i] - mean[i];
  return normalize(result);
}

/** Finished (ended, crossfaded, or 80%+ heard), skipped (replaced before min(30 s, half)), and heard (not a quick skip). */
function classifyPlay(row) {
  const duration = Number(row.durationMs) || (Number(row.duration) || 0) * 1000;
  const early = duration > 0 ? Math.min(30_000, duration * .5) : 30_000;
  const finished = row.outcome === "ended" || row.outcome === "transition" || (duration > 0 && row.msListened >= duration * .8);
  const skipped = !finished && row.outcome === "replaced" && row.msListened < early;
  return { finished, skipped, heard: finished || row.msListened >= early };
}

// Decayed per-song listening outcomes. Finished plays count for a song; leaving early counts against it.
// `days: 0, halfLifeDays: 0` gives plain all-time counts.
function listeningStats(database, now = Date.now(), { days = HISTORY_DAYS, halfLifeDays = HISTORY_HALF_LIFE_DAYS } = {}) {
  const time = now instanceof Date ? now.getTime() : now; const stats = new Map();
  const rows = database.prepare(`SELECT e.songId, e.startedAt, e.msListened, e.outcome, s.durationMs, s.duration
    FROM play_events e JOIN songs s ON s.id = e.songId WHERE e.startedAt >= ? AND e.outcome <> 'active'`).iterate(days ? time - days * DAY_MS : 0);
  for (const row of rows) {
    const { finished, skipped } = classifyPlay(row);
    if (!finished && !skipped) continue;
    const weight = halfLifeDays ? Math.pow(.5, Math.max(0, time - row.startedAt) / (halfLifeDays * DAY_MS)) : 1;
    const entry = stats.get(row.songId) || { finishes: 0, skips: 0 };
    if (finished) entry.finishes += weight; else entry.skips += weight;
    stats.set(row.songId, entry);
  }
  return stats;
}
// Aggregate in SQLite instead of materializing every historical event in JavaScript on each refresh.
const allTimeCountStatements = new WeakMap();
function allTimeListeningCounts(database) {
  let statement = allTimeCountStatements.get(database);
  if (!statement) {
    statement = database.prepare(`WITH events AS (
    SELECT e.songId, e.outcome, e.msListened,
      COALESCE(NULLIF(s.durationMs, 0), COALESCE(s.duration, 0) * 1000) AS duration
    FROM play_events e JOIN songs s ON s.id = e.songId
    WHERE e.startedAt >= 0 AND e.outcome <> 'active'
  ), classified AS (
    SELECT songId, outcome, msListened, duration,
      CASE WHEN outcome IN ('ended', 'transition') OR (duration > 0 AND msListened >= duration * 0.8) THEN 1 ELSE 0 END AS finished
    FROM events
  )
  SELECT songId, SUM(finished) AS finishes,
    SUM(CASE WHEN finished = 0 AND outcome = 'replaced' AND msListened < CASE WHEN duration > 0 THEN MIN(30000, duration * 0.5) ELSE 30000 END THEN 1 ELSE 0 END) AS skips
  FROM classified GROUP BY songId HAVING finishes > 0 OR skips > 0 ORDER BY songId`);
    allTimeCountStatements.set(database, statement);
  }
  return statement.all().map(row => [row.songId, row.finishes, row.skips]);
}

/** 0 with no evidence, approaching 1 for songs that are nearly always skipped. */
function skipRate(stats) {
  const finishes = stats?.finishes || 0; const skips = stats?.skips || 0;
  return skips ? skips / (skips + finishes + 1) : 0;
}

// Same explicit delimiters as splitArtistCredits in src/features/artists/artistCredits.ts.
const ARTIST_CREDIT_SEPARATOR = /\s*;\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i;
const BRACKETED_GUESTS = /[([]\s*(?:feat\.?|ft\.?|featuring)\s+([^()[\]]+)[)\]]/gi;
const artistKey = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ").toLocaleLowerCase() : "";
function uniqueArtists(names) {
  const byKey = new Map();
  for (const name of names) {
    const key = artistKey(name);
    if (key && !byKey.has(key)) byKey.set(key, name.trim().replace(/\s+/g, " "));
  }
  return [...byKey.values()];
}
function structuredCredits(value) {
  return Array.isArray(value) ? uniqueArtists(value.map(credit => typeof credit === "string" ? credit : credit?.name)) : [];
}
function artistCredits(value) {
  if (Array.isArray(value)) return structuredCredits(value);
  return typeof value === "string" ? uniqueArtists(value.replace(BRACKETED_GUESTS, ";$1;").split(ARTIST_CREDIT_SEPARATOR)) : [];
}
function artistKeys(value) { return artistCredits(value).map(artistKey); }
function songArtistCredits(record) {
  const supplied = structuredCredits(record.artistCredits);
  const identity = supplied.length ? supplied : structuredCredits(record.identity?.artistCredits);
  if (identity.length) return identity;
  const guests = [...String(record.title || "").matchAll(BRACKETED_GUESTS)].flatMap(match => artistCredits(match[1]));
  return uniqueArtists([...artistCredits(record.artist), ...guests]);
}
function readStringList(database, key) {
  try {
    const value = JSON.parse(database.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value ?? "[]");
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch { return []; }
}
/** A test for `{ songId, artist }` records: the song is marked, or any credited artist is. */
function notForMeTest(songIds, artistNames) {
  const songs = new Set(songIds);
  const artists = new Set(artistNames.map(artistKey).filter(Boolean));
  return (record) => songs.has(record.songId) || (artists.size > 0 && songArtistCredits(record).some((credit) => artists.has(artistKey(credit))));
}
/** Songs and artists marked "not for me" are never recommended. */
function notForMe(database) {
  return notForMeTest(readStringList(database, "notForMeSongs"), readStringList(database, "notForMeArtists"));
}

module.exports = { DAY_MS, AUDIO_WEIGHT, GENRE_WEIGHT, dot, normalize, genreKey, genreTags, genreTokens, genreSimilarity,
  libraryMean, centered, classifyPlay, listeningStats, allTimeListeningCounts, skipRate, artistCredits, artistKeys, songArtistCredits, notForMeTest, notForMe };
