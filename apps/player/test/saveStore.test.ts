import { afterAll, describe, expect, it } from 'vitest';
import { deleteSaveDatabase, IndexedDBStore } from '../src/saveStore.js';
import { memorySaveStore, SAVE_SLOT_BYTES, type SaveStore, type SaveWorld } from '../src/memory.js';

// fake-indexeddb installs a global indexedDB in the test process; if it is
// not installed, the IndexedDB-specific tests skip cleanly (so the patch
// does not strictly require the devDependency to land).
const idbAvailable = await (async () => {
  // Fast path: already available (a test setup file installed it, or the
  // browser always has it).
  if (typeof indexedDB !== 'undefined') return true;
  // A computed specifier, not a literal: fake-indexeddb's package.json
  // "exports" does not expose the ./auto subpath's types under
  // moduleResolution "Bundler", so a literal import is a TS7016 error
  // here. A non-literal specifier is unresolved at compile time and
  // needs no type, and the try/catch below handles a missing package
  // the same way as any other load failure.
  const specifier: string = 'fake-indexeddb/auto';
  try {
    await import(/* @vite-ignore */ specifier);
    return typeof indexedDB !== 'undefined';
  } catch {
    return false;
  }
})();

const WORLD: SaveWorld = { hash: 'a'.repeat(64), id: 'galactic.examples.court', layers: [] };

function validSave(hash: string = WORLD.hash): string {
  return JSON.stringify({
    format: 'wgif-save',
    version: 1,
    world: { hash, id: WORLD.id, layers: [] },
    state: {},
    updated: '2026-11-28T00:00:00.000Z',
  });
}

/**
 * The contract every SaveStore must honour, run against both implementations.
 * Each test gets a fresh store (fresh DB name for IndexedDB); the suite
 * closes any IndexedDB connections it opened.
 */
function contractSuite(
  name: string,
  factory: () => Promise<SaveStore> | SaveStore,
  close?: (s: SaveStore) => void,
): void {
  describe(`${name} — SaveStore contract`, () => {
    const opened: SaveStore[] = [];
    afterAll(() => {
      if (close) for (const s of opened) close(s);
    });

    it('round-trips put/get/list/delete, keyed to the world hash', async () => {
      const store = await factory();
      opened.push(store);
      expect(await store.get(WORLD.hash, 'slot-1')).toBeNull();
      expect(await store.list(WORLD.hash)).toEqual([]);
      await store.put(WORLD.hash, 'slot-1', validSave());
      expect(await store.get(WORLD.hash, 'slot-1')).toBe(validSave());
      expect(await store.list(WORLD.hash)).toEqual(['slot-1']);
      await store.delete(WORLD.hash, 'slot-1');
      expect(await store.get(WORLD.hash, 'slot-1')).toBeNull();
      // Deleting an empty slot is a no-op.
      await store.delete(WORLD.hash, 'slot-1');
    });

    it('rejects a corrupt (non-JSON) save', async () => {
      const store = await factory();
      opened.push(store);
      await expect(store.put(WORLD.hash, 'slot-1', 'not json')).rejects.toThrow(/not valid JSON/);
      expect(await store.get(WORLD.hash, 'slot-1')).toBeNull();
    });

    it('rejects an oversized save before storing', async () => {
      const store = await factory();
      opened.push(store);
      const oversized = JSON.stringify({
        format: 'wgif-save',
        version: 1,
        world: { hash: WORLD.hash, id: WORLD.id, layers: [] },
        state: { scores: { pad: 'x'.repeat(SAVE_SLOT_BYTES) } },
        updated: '',
      });
      await expect(store.put(WORLD.hash, 'slot-1', oversized)).rejects.toThrow(/64 KiB/);
      expect(await store.get(WORLD.hash, 'slot-1')).toBeNull();
    });

    it('rejects a save whose world hash is a different world', async () => {
      const store = await factory();
      opened.push(store);
      await expect(store.put(WORLD.hash, 'slot-1', validSave('b'.repeat(64)))).rejects.toThrow(
        /does not match this world/,
      );
    });

    it('rejects a version it does not understand', async () => {
      const store = await factory();
      opened.push(store);
      const v2 = JSON.stringify({
        format: 'wgif-save',
        version: 2,
        world: { hash: WORLD.hash, id: WORLD.id, layers: [] },
        state: {},
        updated: '',
      });
      await expect(store.put(WORLD.hash, 'slot-1', v2)).rejects.toThrow(/wrong format or version/);
    });

    it('rejects a save with more than 32 top-level keys', async () => {
      const store = await factory();
      opened.push(store);
      const obj: Record<string, unknown> = {
        format: 'wgif-save',
        version: 1,
        world: { hash: WORLD.hash, id: WORLD.id, layers: [] },
        state: {},
        updated: '',
      };
      for (let i = 0; i < 30; i++) obj[`k${i}`] = i;
      await expect(store.put(WORLD.hash, 'slot-1', JSON.stringify(obj))).rejects.toThrow(
        /32 top-level keys/,
      );
    });

    it('rejects when the world would exceed its 256 KiB total', async () => {
      const store = await factory();
      opened.push(store);
      const big = (n: number): string =>
        JSON.stringify({
          format: 'wgif-save',
          version: 1,
          world: { hash: WORLD.hash, id: WORLD.id, layers: [] },
          state: { scores: { pad: 'x'.repeat(n) } },
          updated: '',
        });
      for (let i = 1; i <= 4; i++) await store.put(WORLD.hash, `slot-${i}`, big(60_000));
      await expect(store.put(WORLD.hash, 'slot-5', big(60_000))).rejects.toThrow(/256 KiB/);
    });

    it('a rejected put leaves a previous save in that slot untouched', async () => {
      const store = await factory();
      opened.push(store);
      const good = validSave();
      await store.put(WORLD.hash, 'slot-1', good);
      const before = await store.get(WORLD.hash, 'slot-1');
      await expect(store.put(WORLD.hash, 'slot-1', 'not json')).rejects.toThrow();
      expect(await store.get(WORLD.hash, 'slot-1')).toBe(before);
    });
  });
}

contractSuite('memorySaveStore', () => memorySaveStore());

if (idbAvailable) {
  let dbCounter = 0;
  contractSuite(
    'IndexedDBStore',
    () => IndexedDBStore.open(`wgif-saves-test-${dbCounter++}-${Date.now()}`),
    (s) => (s as IndexedDBStore).close(),
  );
}

if (idbAvailable) {
  describe('IndexedDBStore — persistence across close and reopen', () => {
    const dbName = `wgif-saves-test-persist-${Date.now()}`;
    let store: IndexedDBStore;

    it('a stored save is still there after the connection is closed and reopened', async () => {
      store = await IndexedDBStore.open(dbName);
      const json = validSave();
      await store.put(WORLD.hash, 'slot-1', json);
      store.close();
      store = await IndexedDBStore.open(dbName);
      try {
        expect(await store.get(WORLD.hash, 'slot-1')).toBe(json);
        expect(await store.list(WORLD.hash)).toEqual(['slot-1']);
      } finally {
        store.close();
        await deleteSaveDatabase(dbName);
      }
    });
  });

  describe('IndexedDBStore — reads never reject (SaveStore contract)', () => {
    // A read that cannot reach its backing is null / an empty list, never a
    // throw. A closed connection is the failure a test can make: the
    // transaction throws synchronously, so without the contract handling
    // these would reject.
    it('get/list/delete on a closed connection return null / [] / resolve', async () => {
      const dbName = `wgif-saves-test-closed-${Date.now()}`;
      const store = await IndexedDBStore.open(dbName);
      await store.put(WORLD.hash, 'slot-1', validSave());
      store.close();
      await expect(store.get(WORLD.hash, 'slot-1')).resolves.toBeNull();
      await expect(store.list(WORLD.hash)).resolves.toEqual([]);
      await expect(store.delete(WORLD.hash, 'slot-1')).resolves.toBeUndefined();
      await deleteSaveDatabase(dbName);
    });
  });
} else {
  describe('IndexedDBStore', () => {
    it.skip('skipped: fake-indexeddb is not installed (npm i -D fake-indexeddb)', () => {});
  });
}
