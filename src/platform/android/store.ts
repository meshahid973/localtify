/** Small IndexedDB key-value store for the phone's library state (songs, playlists, settings, sync bookkeeping). */
const DB_NAME = "localtify-android";
const STORE = "kv";
const FILES = "trackFiles";

let opening: Promise<IDBDatabase> | null = null;

function open() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      const kv = db.objectStoreNames.contains(STORE) ? request.transaction!.objectStore(STORE) : db.createObjectStore(STORE);
      const files = db.createObjectStore(FILES);
      const legacy = kv.get("files");
      legacy.onsuccess = () => {
        for (const [id, entry] of Object.entries(legacy.result ?? {})) files.put(entry, id);
        kv.delete("files");
      };
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = null; };
      db.onclose = () => { opening = null; };
      resolve(db);
    };
    request.onerror = () => { opening = null; reject(request.error); };
  });
  return opening;
}

export async function readValue<T>(key: string, fallback: T): Promise<T> {
  const db = await open();
  if (key === "files") return new Promise<T>((resolve, reject) => {
    const entries = Object.create(null);
    const tx = db.transaction(FILES);
    const cursor = tx.objectStore(FILES).openCursor();
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (row) { entries[String(row.key)] = row.value; row.continue(); }
    };
    tx.oncomplete = () => resolve(entries);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
  return new Promise<T>((resolve, reject) => {
    const request = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result === undefined ? fallback : request.result as T);
    request.onerror = () => reject(request.error);
  });
}

export async function writeValues(values: Record<string, unknown>) {
  // Capture values before yielding; callers can continue editing arrays/objects while IndexedDB opens.
  const entries = Object.entries(values).map(([key, value]) => [key, structuredClone(value)] as const);
  const db = await open();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(entries.some(([key]) => key === "files") ? [STORE, FILES] : STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    for (const [key, value] of entries) {
      if (key !== "files") { store.put(value, key); continue; }
      // Replacing an entire library is rare and must commit with its new pairing.
      const files = transaction.objectStore(FILES);
      files.clear();
      for (const [id, row] of Object.entries(value as Record<string, unknown>)) files.put(row, id);
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function writeFileEntry(id: string, entry: unknown) {
  const db = await open();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(FILES, "readwrite");
    if (entry === null) tx.objectStore(FILES).delete(id);
    else tx.objectStore(FILES).put(entry, id);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
