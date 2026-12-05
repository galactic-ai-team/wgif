/**
 * IndexedDB-backed SaveStore for WGIF Memory (SPEC §10 DRAFT).
 *
 * Slots are keyed to the world hash and one slot id: the primary key is
 * `${worldHash}/${slot}`. The per-world total (256 KiB) is enforced inside
 * the same readwrite transaction as the write, so a concurrent write
 * cannot push the world over the cap — IndexedDB serialises readwrite
 * transactions on the same object store, so the read of the existing
 * records and the put are one atomic step.
 *
 * Data only. The store never inspects the JSON beyond the envelope check
 * (format, version, hash binding, byte cap, top-level key count). Whether
 * the document is semantically valid is checked by the Memory API's
 * validateSave after get.
 *
 * openSaveStore in memory.ts tries this first, falling back to the
 * in-memory store when IndexedDB is missing (private mode, old browsers,
 * a blocked open).
 */
import { checkSaveEnvelope, SAVE_WORLD_BYTES, type SaveStore } from './memory.js';

const DB_NAME = 'wgif-saves';
const DB_VERSION = 1;
const STORE_NAME = 'slots';
const WORLD_INDEX = 'byWorld';

interface SaveRecord {
  /** `${worldHash}/${slot}` — the primary key. */
  key: string;
  worldHash: string;
  slot: string;
  /** The raw JSON, exactly as put. The store never rewrites it. */
  json: string;
  /** UTF-8 byte length, cached for display / cheap reads. The per-world cap
   * does NOT trust it (see put): the cap recomputes each record's size from
   * its stored JSON, so a record written by a future path that sets `bytes`
   * wrong cannot weaken the cap. */
  bytes: number;
}

export class IndexedDBStore implements SaveStore {
  private constructor(private readonly db: IDBDatabase) {}

  /** Opens (or creates) the database. Rejects if IndexedDB is unavailable or blocked. */
  static open(dbName: string = DB_NAME): Promise<IndexedDBStore> {
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB is not available'));
    }
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          store.createIndex(WORLD_INDEX, 'worldHash', { unique: false });
        }
      };
      req.onsuccess = () => resolve(new IndexedDBStore(req.result));
      req.onerror = () => reject(req.error ?? new Error('could not open IndexedDB'));
      req.onblocked = () =>
        reject(new Error('IndexedDB open blocked (another tab holds an old version)'));
    });
  }

  async list(worldHash: string): Promise<string[]> {
    // A read that cannot reach its backing is an empty list, never a throw
    // (SaveStore contract). That covers both a failed request and a
    // transaction the connection cannot start (e.g. it was closed: this.db
    // .transaction throws synchronously, caught by the outer try).
    try {
      return await new Promise<string[]>((resolve) => {
        const tx = this.db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).index(WORLD_INDEX).getAll(worldHash);
        req.onsuccess = () => resolve((req.result as SaveRecord[]).map((r) => r.slot).sort());
        req.onerror = () => resolve([]);
        tx.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      });
    } catch {
      return [];
    }
  }

  async get(worldHash: string, slot: string): Promise<string | null> {
    // A read that cannot reach its backing is null, never a throw
    // (SaveStore contract — see list).
    try {
      return await new Promise<string | null>((resolve) => {
        const tx = this.db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(`${worldHash}/${slot}`);
        req.onsuccess = () => {
          const r = req.result as SaveRecord | undefined;
          resolve(r ? r.json : null);
        };
        req.onerror = () => resolve(null);
        tx.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async put(worldHash: string, slot: string, json: string): Promise<void> {
    const checked = checkSaveEnvelope(json, worldHash);
    if (!checked.ok) throw new Error(checked.reason);
    const bytes = new TextEncoder().encode(json).length;
    return new Promise<void>((resolve, reject) => {
      let failure: Error | null = null;
      const tx = this.db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const existing = store.index(WORLD_INDEX).getAll(worldHash);
      existing.onsuccess = () => {
        try {
          const records = existing.result as SaveRecord[];
          let total = 0;
          // The cap is a security boundary, so it is computed from the
          // stored JSON itself, not the cached `bytes` field: a future
          // writer (a migration, a bulk import) could write a record with
          // a wrong or missing `bytes`, and trusting it would let a world
          // exceed the cap. Re-encoding is cheap here (at most ~256 KiB
          // across the world's slots) and the check runs once per put.
          for (const r of records)
            if (r.slot !== slot) total += new TextEncoder().encode(r.json).length;
          if (total + bytes > SAVE_WORLD_BYTES) {
            failure = new Error('saving this would push the world over the 256 KiB total cap');
            return; // no put; the transaction commits empty and oncomplete rejects
          }
          store.put({ key: `${worldHash}/${slot}`, worldHash, slot, json, bytes });
        } catch (e) {
          failure = e as Error;
          tx.abort();
        }
      };
      existing.onerror = () =>
        (failure = existing.error ?? new Error('could not read existing slots'));
      tx.oncomplete = () => (failure ? reject(failure) : resolve());
      tx.onerror = () => reject(failure ?? tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  }

  async delete(worldHash: string, slot: string): Promise<void> {
    // A delete that cannot reach its backing is a no-op, never a throw
    // (SaveStore contract — see list).
    try {
      await new Promise<void>((resolve) => {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(`${worldHash}/${slot}`);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {
      // e.g. the connection was closed: nothing to delete.
    }
  }

  /** Closes the underlying connection (tests call this; the player keeps it open). */
  close(): void {
    this.db.close();
  }
}

/** Deletes the whole save database (tests only; the player never calls this). */
export function deleteSaveDatabase(dbName: string = DB_NAME): Promise<void> {
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(dbName);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('could not delete IndexedDB database'));
    req.onblocked = () => reject(new Error('delete blocked (another tab holds the database)'));
  });
}
