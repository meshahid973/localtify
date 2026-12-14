/**
 * Artist credit parsing. Tags write collaborations many ways ("A feat. B", "A ft. B & C", "A with B",
 * "A, B & C", "A feat. B and C", "Song (feat. B)"), and every artist named there should get the song.
 * Names that contain a separator ("Tyler, The Creator", "Christine and the Queens") stay whole.
 *
 * Kept dependency-free: tests and several feature modules load it on its own.
 */

/** Separators that always start another credit. "with" never splits "… with the …" (a band name). */
const LEAD_SEPARATOR = /\s*;\s*|\s+(?:feat\.?|ft\.?|featuring|vs\.?)\s+|\s+with\s+(?!the\s)/i;
/** Lower-case only: "Whethan x Oliver Tree" splits, "Malcolm X feat. Y" does not. */
const X_SEPARATOR = /\s+[x×]\s+/;
/** List separators. ", The …" and "… & the …" belong to the name ("Tyler, The Creator", "Florence + the Machine"). */
const LIST_SEPARATOR = /\s*,(?!\s*the\s)\s*|\s+&(?!\s+the\s)\s+/i;
/** "and" / "+" only separate names inside a guest list or an explicit list ("A, B and C"). */
const GUEST_LIST_SEPARATOR = /\s*,(?!\s*the\s)\s*|\s+(?:&|and|\+)(?!\s+the\s)\s+/i;
/** Trailing performance notes on the artist field: "porter robinson & ninajirachi (live)". */
const TRAILING_NOTE = /\s*[([](?:live|remix(?:ed)?|edit|version|mix|cover|acoustic|demo|sped up|slowed(?: \+ reverb)?)[)\]]\s*$/i;
/** Guests credited in a title: "Song (feat. X)", "Song [with X & Y]". */
const TITLE_GUESTS = /[([]\s*(?:feat\.?|ft\.?|featuring|with(?!\s+the\s))\s+([^()[\]]+)[)\]]/gi;

/** Well-known names whose separators are part of the name. Matched case-insensitively anywhere in a credit. */
const PROTECTED_NAMES = [
  "Above & Beyond", "Angus & Julia Stone", "Belle and Sebastian", "Chase & Status", "Coheed and Cambria",
  "Crosby, Stills, Nash & Young", "Crosby, Stills & Nash", "Earth, Wind & Fire", "Emerson, Lake & Palmer",
  "Hall & Oates", "Daryl Hall & John Oates", "Iron & Wine", "Kool & the Gang", "Marina and the Diamonds",
  "Mumford & Sons", "Of Monsters and Men", "Peter, Paul and Mary", "Peter Bjorn and John", "Sam & Dave",
  "Simon & Garfunkel", "Years & Years", "Brooks & Dunn", "Big & Rich", "Florence + the Machine",
  "Matt and Kim", "Sly & the Family Stone", "Prince & the Revolution",
  "Tegan and Sara", "Now, Now", "Ashford & Simpson", "Hootie & the Blowfish", "Echo & the Bunnymen"
];

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PROTECTED_PATTERN = new RegExp(
  PROTECTED_NAMES.slice().sort((a, b) => b.length - a.length).map(escapeRegExp).join("|"),
  "gi"
);

function cleanArtistCredit(value: unknown) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function maskProtectedNames(value: string, masked: string[]) {
  return value.replace(PROTECTED_PATTERN, (match) => {
    masked.push(match);
    return `\u0000${masked.length - 1}\u0000`;
  });
}

function unmask(value: string, masked: string[]) {
  return value.replace(/\u0000(\d+)\u0000/g, (_, index: string) => masked[Number(index)] ?? "");
}

function splitLeadSegments(value: string) {
  return value.split(LEAD_SEPARATOR).flatMap((part) => part.split(X_SEPARATOR));
}

function splitList(segment: string, guests: boolean) {
  const explicitList = /,/.test(segment);
  return segment.split(guests || explicitList ? GUEST_LIST_SEPARATOR : LIST_SEPARATOR);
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

function parseCredits(value: unknown, guestsOnly = false) {
  const raw = cleanArtistCredit(value).replace(TRAILING_NOTE, "");
  if (!raw) return [];
  const masked: string[] = [];
  const segments = splitLeadSegments(maskProtectedNames(raw, masked));
  return segments.flatMap((segment, index) =>
    splitList(segment, guestsOnly || index > 0).map((name) => unmask(name, masked))
  );
}

/** Every artist named in an artist field, lead first. Never empty: falls back to "unknown artist". */
export function splitArtistCredits(value: unknown) {
  const names = uniqueCredits(parseCredits(value));
  return names.length ? names : ["unknown artist"];
}

/** Guests credited in a song title, e.g. "Break it (feat. Lexie Liu)" → ["Lexie Liu"]. */
export function titleGuestCredits(title: unknown) {
  const guests: string[] = [];
  for (const match of String(title ?? "").matchAll(TITLE_GUESTS)) guests.push(...parseCredits(match[1], true));
  return uniqueCredits(guests);
}

/** Everyone a song should be attributed to: its artist field plus guests named in its title. */
export function songArtistCredits(song: { artist?: unknown; title?: unknown } | null | undefined) {
  const names = uniqueCredits([...parseCredits(song?.artist), ...titleGuestCredits(song?.title)]);
  return names.length ? names : ["unknown artist"];
}

/** The first artist named in a credit, used to keep an album together when guests vary per track. */
export function primaryArtistCredit(value: unknown) {
  return splitArtistCredits(value)[0];
}

/** The credit without its guests: "Baby Keem & Kendrick Lamar feat. X" → "Baby Keem & Kendrick Lamar". */
export function leadArtistCredit(value: unknown) {
  const raw = cleanArtistCredit(value).replace(TRAILING_NOTE, "");
  if (!raw) return "unknown artist";
  const masked: string[] = [];
  return cleanArtistCredit(unmask(splitLeadSegments(maskProtectedNames(raw, masked))[0] ?? "", masked)) || "unknown artist";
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
