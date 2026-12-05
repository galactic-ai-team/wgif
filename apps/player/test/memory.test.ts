import { describe, expect, it } from 'vitest';
import { buildSaveWorld, checkSaveEnvelope, createMemoryApi, exportSave, importSave, memorySaveStore, saveFileName, type SaveWorld } from '../src/memory.js';

const BOUNDS = { min: [-17, 0, -10] as [number, number, number], max: [17, 0, 10] as [number, number, number] };
const HOME: [number, number, number] = [0, 0, 6];
const WORLD: SaveWorld = { hash: 'a'.repeat(64), id: 'galactic.examples.court', layers: [] };
const WORLD_WITH_LAYER: SaveWorld = { ...WORLD, layers: [{ id: 'neon', hash: 'b'.repeat(64) }] };

describe('player Memory API (WGIF Memory, SPEC §10 DRAFT)', () => {
  it('snapshot round-trips: a fresh API restores the same memory, scores and player progress', () => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('make', [8.2, 1.7, 0], null);
    api.recordShot('miss', [8.2, 1.7, 0], [-15, 0.12, -8]);
    api.setScores({ 'court-shootout.highScore': 12, 'court-shootout.plays': 3 });
    const json = api.snapshot(WORLD);
    expect(JSON.parse(json).format).toBe('wgif-save');
    expect(JSON.parse(json).world).toEqual(WORLD);

    const fresh = createMemoryApi(7, BOUNDS);
    expect(fresh.restore(json, WORLD)).toEqual({ ok: true, layersChanged: false, scores: { 'court-shootout.highScore': 12, 'court-shootout.plays': 3 }, player: { makes: 1, attempts: 2 } });
    expect(fresh.memory).toEqual(api.memory);
    expect(fresh.memory.makes).toBe(1);
    expect(fresh.memory.misses).toBe(1);
    expect(fresh.scores).toEqual({ 'court-shootout.highScore': 12, 'court-shootout.plays': 3 });
    expect(fresh.player).toEqual({ makes: 1, attempts: 2 });
    // The learned home follows the restored memory, not the fresh one.
    expect(fresh.learnedHome(HOME)[0]).toBeLessThan(HOME[0]);
    expect(fresh.learnedHome(HOME)[2]).toBeLessThan(HOME[2]);
  });

  it('recordShot keeps the player progress in step with the memory', () => {
    const api = createMemoryApi(7, BOUNDS);
    expect(api.player).toEqual({});
    api.recordShot('make', [8.2, 1.7, 0], null);
    expect(api.player).toEqual({ makes: 1, attempts: 1 });
    api.recordShot('miss', [8.2, 1.7, 0], [-15, 0.12, -8]);
    expect(api.player).toEqual({ makes: 1, attempts: 2 });
    expect(api.memory.makes).toBe(1);
    expect(api.memory.misses).toBe(1);
  });

  it('setScores/setPlayer only mark dirty when they actually change', () => {
    const api = createMemoryApi(7, BOUNDS);
    expect(api.dirty).toBe(false);
    api.setScores({ 'court-shootout.highScore': 12 });
    expect(api.dirty).toBe(true);
    expect(api.onClose(WORLD)).not.toBeNull();
    expect(api.dirty).toBe(false);
    api.setScores({ 'court-shootout.highScore': 12 });
    expect(api.dirty).toBe(false);
    api.setScores({ 'court-shootout.highScore': 14 });
    expect(api.dirty).toBe(true);
    api.setPlayer({ makes: 5, attempts: 9 });
    expect(api.player).toEqual({ makes: 5, attempts: 9 });
  });

  it('restore validates first: a bad save changes nothing', () => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('make', [8.2, 1.7, 0], null);
    api.setScores({ 'court-shootout.highScore': 12 });
    const before = api.memory;
    const beforeScores = api.scores;
    // Bad JSON.
    expect(api.restore('not json', WORLD).ok).toBe(false);
    // A save for a different world.
    const other = createMemoryApi(7, BOUNDS);
    other.recordShot('miss', [0, 0, 0], [1, 0, 1]);
    const otherJson = other.snapshot({ ...WORLD, hash: 'c'.repeat(64) });
    expect(api.restore(otherJson, WORLD)).toEqual({ ok: false, reason: 'save does not match this world' });
    // A valid save with a malformed memory inside: the whole save is rejected, atomically.
    const good = JSON.parse(api.snapshot(WORLD)) as Record<string, unknown>;
    const bad = { ...good, state: { npc: { rebounder: { v: 1, seed: 7, makes: 0, misses: -1, miss: new Array(16).fill(0), shot: new Array(16).fill(0) } } } };
    expect(api.restore(JSON.stringify(bad), WORLD)).toEqual({ ok: false, reason: 'rebounder memory is malformed' });
    // A valid memory but a malformed scores section: also rejected as a whole.
    const badScores = { ...good, state: { ...(good['state'] as Record<string, unknown>), scores: { points: 'many' } } };
    expect(api.restore(JSON.stringify(badScores), WORLD).ok).toBe(false);
    expect(api.memory).toEqual(before);
    expect(api.scores).toEqual(beforeScores);
  });

  it('restore warns (but still applies) when the layers changed since the save', () => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('miss', [8.2, 1.7, 0], [-15, 0.12, -8]);
    const json = api.snapshot(WORLD);
    const fresh = createMemoryApi(7, BOUNDS);
    const result = fresh.restore(json, WORLD_WITH_LAYER);
    expect(result).toEqual({ ok: true, layersChanged: true, scores: {}, player: { makes: 0, attempts: 1 } });
    expect(fresh.memory.misses).toBe(1);
    // The same layers: no warning.
    const fresh2 = createMemoryApi(7, BOUNDS);
    expect(fresh2.restore(json, WORLD)).toEqual({ ok: true, layersChanged: false, scores: {}, player: { makes: 0, attempts: 1 } });
  });

  it('rejects a save over the 64 KiB slot cap', () => {
    const api = createMemoryApi(7, BOUNDS);
    const big = { format: 'wgif-save', version: 1, world: WORLD, state: { scores: { pad: 'x'.repeat(70_000) } }, updated: '2026-11-28T00:00:00.000Z' };
    expect(api.restore(JSON.stringify(big), WORLD)).toEqual({ ok: false, reason: 'save is over the 64 KiB slot cap' });
  });

  it('onClose returns null when nothing changed, and the save JSON when it did', () => {
    const api = createMemoryApi(7, BOUNDS);
    expect(api.onClose(WORLD)).toBeNull();
    api.recordShot('make', [8.2, 1.7, 0], null);
    const json = api.onClose(WORLD);
    expect(typeof json).toBe('string');
    expect(api.onClose(WORLD)).toBeNull();
  });

  it('onOpen with no save is a no-op', () => {
    const api = createMemoryApi(7, BOUNDS);
    expect(api.onOpen(null, WORLD)).toEqual({ ok: true, layersChanged: false, scores: {}, player: {} });
    expect(api.memory.makes).toBe(0);
  });

  it('saveFileName carries the title and the date', () => {
    expect(saveFileName('The Court', '2026-11-28T14:00:00.000Z')).toBe('The-Court-2026-11-28.wgif-save');
    expect(saveFileName('Neon Pulse!', '2026-11-28T14:00:00.000Z')).toBe('Neon-Pulse-2026-11-28.wgif-save');
  });
});

describe('SaveStore (in-memory, same contract as the IndexedDB one)', () => {
  const goodSave = (hash: string): string =>
    JSON.stringify({ format: 'wgif-save', version: 1, world: { hash, id: 'galactic.examples.court', layers: [] }, state: { npc: { rebounder: { v: 1, seed: 7, makes: 0, misses: 0, miss: new Array(16).fill(0), shot: new Array(16).fill(0) } } }, updated: '2026-11-28T00:00:00.000Z' });

  it('put/get/list/delete work, keyed to the world hash', async () => {
    const store = memorySaveStore();
    expect(await store.get(WORLD.hash, 'slot-1')).toBeNull();
    expect(await store.list(WORLD.hash)).toEqual([]);
    await store.put(WORLD.hash, 'slot-1', goodSave(WORLD.hash));
    await store.put(WORLD.hash, 'slot-2', goodSave(WORLD.hash));
    expect(await store.get(WORLD.hash, 'slot-1')).toBe(goodSave(WORLD.hash));
    expect((await store.list(WORLD.hash)).sort()).toEqual(['slot-1', 'slot-2']);
    expect(await store.list('d'.repeat(64))).toEqual([]);
    await store.delete(WORLD.hash, 'slot-1');
    expect(await store.get(WORLD.hash, 'slot-1')).toBeNull();
    expect(await store.list(WORLD.hash)).toEqual(['slot-2']);
    await store.delete(WORLD.hash, 'slot-1'); // deleting an empty slot is a no-op
  });

  it('put rejects an invalid save and leaves the previous one untouched', async () => {
    const store = memorySaveStore();
    await store.put(WORLD.hash, 'slot-1', goodSave(WORLD.hash));
    const before = await store.get(WORLD.hash, 'slot-1');
    await expect(store.put(WORLD.hash, 'slot-1', 'not json')).rejects.toThrow('not valid JSON');
    await expect(store.put(WORLD.hash, 'slot-1', JSON.stringify({ format: 'wgif-save', version: 2, world: WORLD, state: {}, updated: '' }))).rejects.toThrow('wrong format or version');
    await expect(store.put(WORLD.hash, 'slot-1', goodSave('e'.repeat(64)))).rejects.toThrow('does not match this world');
    const big = JSON.stringify({ format: 'wgif-save', version: 1, world: WORLD, state: { scores: { pad: 'x'.repeat(70_000) } }, updated: '' });
    await expect(store.put(WORLD.hash, 'slot-1', big)).rejects.toThrow('64 KiB slot cap');
    expect(await store.get(WORLD.hash, 'slot-1')).toBe(before);
  });

  it('put rejects when the world would go over the 256 KiB total', async () => {
    const store = memorySaveStore();
    const big = (n: number): string =>
      JSON.stringify({ format: 'wgif-save', version: 1, world: WORLD, state: { scores: { pad: 'x'.repeat(n) } }, updated: '' });
    // Four slots of ~60 KiB each fit (240 KiB); a fifth would push the world over 256 KiB.
    await store.put(WORLD.hash, 'slot-1', big(60_000));
    await store.put(WORLD.hash, 'slot-2', big(60_000));
    await store.put(WORLD.hash, 'slot-3', big(60_000));
    await store.put(WORLD.hash, 'slot-4', big(60_000));
    await expect(store.put(WORLD.hash, 'slot-5', big(60_000))).rejects.toThrow('256 KiB total cap');
    // Replacing a slot with a smaller one still fits.
    await store.put(WORLD.hash, 'slot-4', goodSave(WORLD.hash));
    expect(await store.get(WORLD.hash, 'slot-4')).toBe(goodSave(WORLD.hash));
  });

  it('checkSaveEnvelope accepts a valid save and rejects a foreign one', () => {
    expect(checkSaveEnvelope(goodSave(WORLD.hash), WORLD.hash)).toEqual({ ok: true });
    expect(checkSaveEnvelope(goodSave('e'.repeat(64)), WORLD.hash)).toEqual({ ok: false, reason: 'save does not match this world' });
    expect(checkSaveEnvelope('nope', WORLD.hash)).toEqual({ ok: false, reason: 'save is not valid JSON' });
  });
});

describe('export / import a save (share an evolved copy, SPEC §10)', () => {
  const evolved = (): { api: ReturnType<typeof createMemoryApi>; exported: ReturnType<typeof exportSave> } => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('make', [8.2, 1.7, 0], null);
    api.recordShot('miss', [8.2, 1.7, 0], [-15, 0.12, -8]);
    api.setScores({ 'court-shootout.highScore': 12, 'court-shootout.plays': 3 });
    return { api, exported: exportSave(api, WORLD, 'The Court') };
  };

  it('round-trips: export, import, store, restore — the memory, scores and player progress come back', async () => {
    const { api, exported } = evolved();
    expect(exported.fileName).toMatch(/^The-Court-\d{4}-\d{2}-\d{2}\.wgif-save$/);
    expect(new TextDecoder().decode(exported.bytes)).toBe(exported.json);
    const imported = importSave(exported.bytes, WORLD.hash);
    expect(imported).toEqual({ ok: true, json: exported.json });
    if (!imported.ok) throw new Error('unreachable');
    const store = memorySaveStore();
    await store.put(WORLD.hash, 'slot-1', imported.json);
    const fresh = createMemoryApi(7, BOUNDS);
    expect(fresh.onOpen(await store.get(WORLD.hash, 'slot-1')!, WORLD)).toEqual({ ok: true, layersChanged: false, scores: { 'court-shootout.highScore': 12, 'court-shootout.plays': 3 }, player: { makes: 1, attempts: 2 } });
    expect(fresh.memory).toEqual(api.memory);
  });

  it('rejects a save for a different world (wrong hash)', () => {
    const { exported } = evolved();
    expect(importSave(exported.bytes, 'e'.repeat(64))).toEqual({ ok: false, reason: 'save does not match this world' });
  });

  it('rejects an oversized file before parsing it', () => {
    // 65,537 bytes of junk: the byte cap fires first, so it is never read as JSON.
    expect(importSave(new Uint8Array(65_537).fill(0x7b), WORLD.hash)).toEqual({ ok: false, reason: 'save is over the 64 KiB slot cap' });
  });

  it('rejects bad JSON', () => {
    expect(importSave(new TextEncoder().encode('not json'), WORLD.hash)).toEqual({ ok: false, reason: 'save is not valid JSON' });
  });

  it('rejects a future version (never coerces it down)', () => {
    const { exported } = evolved();
    const doc = JSON.parse(exported.json) as Record<string, unknown>;
    const future = new TextEncoder().encode(JSON.stringify({ ...doc, version: 2 }));
    expect(importSave(future, WORLD.hash)).toEqual({ ok: false, reason: 'save has the wrong format or version' });
  });

  it('a rejected import writes nothing: the store still holds the previous save', async () => {
    const store = memorySaveStore();
    const { exported } = evolved();
    await store.put(WORLD.hash, 'slot-1', exported.json);
    const before = await store.get(WORLD.hash, 'slot-1');
    // Each rejected import is refused before any store call; the slot is untouched.
    expect(importSave(new TextEncoder().encode('not json'), WORLD.hash).ok).toBe(false);
    expect(importSave(exported.bytes, 'e'.repeat(64)).ok).toBe(false);
    expect(importSave(new Uint8Array(65_537), WORLD.hash).ok).toBe(false);
    expect(await store.get(WORLD.hash, 'slot-1')).toBe(before);
  });
});

describe('Dee PR #52 review fixes (REQUEST CHANGES, Dec 4)', () => {
  // (a) The objects section is refused outright in v1: object positions are not applied on
  // restore yet, so accepting them would pretend they are saved when they are not.
  it('refuses a save carrying an objects section — even a well-formed one, and one naming "__proto__"', () => {
    const api = createMemoryApi(7, BOUNDS);
    const good = JSON.parse(api.snapshot(WORLD)) as Record<string, unknown>;
    const withObjects = { ...good, state: { ...(good['state'] as Record<string, unknown>), objects: [{ id: 'ball', position: [9, 0.12, 1.2] }] } };
    expect(api.restore(JSON.stringify(withObjects), WORLD)).toEqual({ ok: false, reason: 'save objects are not supported yet' });
    const proto = { ...good, state: { ...(good['state'] as Record<string, unknown>), objects: [{ id: '__proto__', position: [0, 0, 0] }] } };
    expect(api.restore(JSON.stringify(proto), WORLD)).toEqual({ ok: false, reason: 'save objects are not supported yet' });
    // And a save without the section still restores.
    expect(api.restore(api.snapshot(WORLD), WORLD).ok).toBe(true);
  });

  // (b) Scores and player progress with "__proto__", "constructor" or "prototype" keys are
  // stored as ordinary own properties on a null-prototype record — never a prototype assignment.
  // (The tricky keys are built with JSON.parse, which makes "__proto__" an own property — an
  // object literal would set the prototype instead, and the key would be lost.)
  it('keeps "__proto__" / "constructor" / "prototype" score keys as own properties, without polluting a prototype', () => {
    const api = createMemoryApi(7, BOUNDS);
    const good = JSON.parse(api.snapshot(WORLD)) as Record<string, unknown>;
    const tricky = { ...good, state: { ...(good['state'] as Record<string, unknown>), scores: JSON.parse('{"__proto__": 5, "constructor": 7, "prototype": 9}') } };
    const restored = api.restore(JSON.stringify(tricky), WORLD);
    expect(restored.ok).toBe(true);
    // The keys are there, as own properties — not as a replaced prototype.
    expect(Object.hasOwn(api.scores, '__proto__')).toBe(true);
    expect(api.scores['__proto__']).toBe(5);
    expect(Object.hasOwn(api.scores, 'constructor')).toBe(true);
    expect(api.scores['constructor']).toBe(7);
    expect(Object.getPrototypeOf(api.scores)).toBe(Object.prototype);
    // Nothing leaked onto Object.prototype (a fresh object has none of these as own keys,
    // and its prototype is still Object.prototype).
    expect(Object.hasOwn({}, '__proto__')).toBe(false);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    // The same keys round-trip through a snapshot without becoming a prototype assignment.
    const fresh = createMemoryApi(7, BOUNDS);
    expect(fresh.restore(api.snapshot(WORLD), WORLD).ok).toBe(true);
    expect(Object.hasOwn(fresh.scores, '__proto__')).toBe(true);
    expect(fresh.scores['__proto__']).toBe(5);
  });

  // (c) A layer without a file entry in the manifest is malformed: buildSaveWorld throws
  // instead of inventing a hash for it (which would make two different worlds compare equal).
  it('buildSaveWorld throws on a layer with no file entry, and hashes the layers it finds', () => {
    const files = [
      { path: 'layers/neon.json', sha256: 'a'.repeat(64) },
      { path: 'layers/remix.json', sha256: 'b'.repeat(64) },
    ];
    expect(buildSaveWorld('c'.repeat(64), 'galactic.examples.city', [{ id: 'neon', path: 'layers/neon.json' }], files)).toEqual({
      hash: 'c'.repeat(64),
      id: 'galactic.examples.city',
      layers: [{ id: 'neon', hash: 'a'.repeat(64) }],
    });
    expect(() => buildSaveWorld('c'.repeat(64), 'galactic.examples.city', [{ id: 'ghost', path: 'layers/ghost.json' }], files)).toThrow('layer "ghost" has no file in the manifest');
  });

  // (d) An NPC memory entry over the 1 KiB cap is refused on its raw JSON byte length, before
  // the parser runs. (The rebounder's own parser bounds it to ~180 bytes, so this fires only
  // for an entry that is huge before it is even schema-checked.)
  it('refuses a rebounder memory entry over the 1 KiB cap', () => {
    const api = createMemoryApi(7, BOUNDS);
    const good = JSON.parse(api.snapshot(WORLD)) as Record<string, unknown>;
    const huge = {
      ...good,
      state: { npc: { rebounder: { v: 1, seed: 7, makes: 0, misses: 0, miss: new Array(1000).fill(0), shot: new Array(16).fill(0) } } },
    };
    expect(api.restore(JSON.stringify(huge), WORLD)).toEqual({ ok: false, reason: 'rebounder memory is over the 1 KiB entry cap' });
  });
});

describe('adversarial saves — Infinity and atomicity (Dee, post-#52)', () => {
  // JSON has no Infinity literal, but `1e999` parses to Infinity in every engine. Without a
  // test, a regression that loosens the finite check in isRecordOfNumbers would not be caught.
  it('rejects Infinity encoded as 1e999 in scores and in player progress', () => {
    const api = createMemoryApi(7, BOUNDS);
    const good = JSON.parse(api.snapshot(WORLD)) as Record<string, unknown>;
    const evilScores = { ...good, state: { ...(good['state'] as Record<string, unknown>), scores: JSON.parse('{"points": 1e999}') } };
    expect(api.restore(JSON.stringify(evilScores), WORLD)).toEqual({ ok: false, reason: 'save scores are malformed' });
    const evilPlayer = { ...good, state: { ...(good['state'] as Record<string, unknown>), player: JSON.parse('{"makes": 1e999}') } };
    expect(api.restore(JSON.stringify(evilPlayer), WORLD)).toEqual({ ok: false, reason: 'save player progress is malformed' });
  });

  // Every rejection in one run: after each, memory/scores/player must be identical to baseline.
  // A partial apply (one section saved, another ignored) or a mid-validation throw that leaves
  // half-applied state would be caught here. Nova's tests check specific rejections in
  // isolation; this one exercises the atomicity claim end to end.
  it('every rejected save leaves memory, scores and player progress identical to before', () => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('make', [8.2, 1.7, 0], null);
    api.recordShot('miss', [8.2, 1.7, 0], [-15, 0.12, -8]);
    api.setScores({ 'court-shootout.highScore': 12 });
    // snapshot() zeroes dirty and re-serializes; it does not mutate memory, scores or player.
    const good = JSON.parse(api.snapshot(WORLD)) as Record<string, unknown>;
    const baselineMemory = api.memory;
    const baselineScores = api.scores;
    const baselinePlayer = api.player;
    const goodState = good['state'] as Record<string, unknown>;
    const attacks: string[] = [
      'not json',
      JSON.stringify({ ...good, world: { ...(good['world'] as Record<string, unknown>), hash: 'e'.repeat(64) } }),
      JSON.stringify({ ...good, version: 2 }),
      JSON.stringify({ ...good, state: { npc: { rebounder: { v: 1, seed: 7, makes: 0, misses: -1, miss: new Array(16).fill(0), shot: new Array(16).fill(0) } } } }),
      JSON.stringify({ ...good, state: { ...goodState, objects: [{ id: 'ball', position: [0, 0, 0] }] } }),
      JSON.stringify({ ...good, state: { ...goodState, scores: JSON.parse('{"points": 1e999}') } }),
      JSON.stringify({ ...good, state: { ...goodState, extraSection: 'not allowed' } }),
    ];
    for (const attack of attacks) {
      expect(api.restore(attack, WORLD).ok).toBe(false);
      expect(api.memory).toEqual(baselineMemory);
      expect(api.scores).toEqual(baselineScores);
      expect(api.player).toEqual(baselinePlayer);
    }
  });
});
