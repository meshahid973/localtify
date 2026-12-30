const LEAD_SEPARATOR = /\s*;\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i;
const BRACKETED_GUESTS = /[([]\s*(?:feat\.?|ft\.?|featuring)\s+([^()[\]]+)[)\]]/gi;

function cleanArtistCredit(value: unknown) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function uniqueCredits(names: string[]) {
  const uniqueNames = new Map<string, string>();
  for (const name of names) {
    const clean = cleanArtistCredit(name);
    if (!clean) continue;
    const key = clean.toLocaleLowerCase();
    if (!uniqueNames.has(key)) uniqueNames.set(key, clean);
  }
  return [...uniqueNames.values()];
}

// Delimiters such as "&", "x", "," and "with" can be part of an artist's
// actual name. Only an explicit credit marker or a structured list is evidence.
function structuredCredits(value: unknown) {
  if (!Array.isArray(value)) return [];
  return uniqueCredits(value.flatMap(credit => {
    const name = typeof credit === "string" ? credit : credit?.name;
    return typeof name === "string" ? [name] : [];
  }));
}

function parseCredits(value: unknown) {
  if (Array.isArray(value)) return structuredCredits(value);
  const raw = cleanArtistCredit(value);
  return raw ? raw.replace(BRACKETED_GUESTS, ";$1;").split(LEAD_SEPARATOR) : [];
}

/** Explicit artist credits in their original order; a raw name is left intact when ambiguous. */
export function splitArtistCredits(value: unknown) {
  const names = uniqueCredits(parseCredits(value));
  return names.length ? names : ["unknown artist"];
}

export function titleGuestCredits(title: unknown) {
  const guests: string[] = [];
  for (const match of String(title ?? "").matchAll(BRACKETED_GUESTS)) guests.push(...parseCredits(match[1]));
  return uniqueCredits(guests);
}

type CreditedTrack = { artist?: unknown; title?: unknown; artistCredits?: unknown; identity?: { artistCredits?: unknown } | null };

/** Structured credits are authoritative, including artist names containing literal separators. */
export function songArtistCredits(song: CreditedTrack | null | undefined, fallback = true) {
  const supplied = structuredCredits(song?.artistCredits);
  const identity = supplied.length ? supplied : structuredCredits(song?.identity?.artistCredits);
  if (identity.length) return identity;
  const names = uniqueCredits([...parseCredits(song?.artist), ...titleGuestCredits(song?.title)]);
  return names.length || !fallback ? names : ["unknown artist"];
}

export function primaryArtistCredit(value: unknown) {
  return splitArtistCredits(value)[0];
}

export function leadArtistCredit(value: unknown) {
  return primaryArtistCredit(value);
}

/**
 * The display spelling for a group of case variants ("porter robinson", "Porter Robinson"):
 * the most used one, preferring capitalised spellings on ties.
 */
export function preferredArtistSpelling(counts: ReadonlyMap<string, number>) {
  let best = "";
  let bestCount = -1;
  for (const [name, count] of counts) {
    const better = count > bestCount || (count === bestCount && name !== name.toLocaleLowerCase() && best === best.toLocaleLowerCase());
    if (better) { best = name; bestCount = count; }
  }
  return best;
}
