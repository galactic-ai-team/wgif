import { describe, expect, it } from 'vitest';
import { checkSaveEnvelope, createMemoryApi, exportSave, importSave, memorySaveStore, saveFileName, type SaveWorld } from '../src/memory.js';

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
