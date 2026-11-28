import { describe, expect, it } from 'vitest';
import { createMemoryApi, saveFileName, type SaveWorld } from '../src/memory.js';

const BOUNDS = { min: [-17, 0, -10] as [number, number, number], max: [17, 0, 10] as [number, number, number] };
const HOME: [number, number, number] = [0, 0, 6];
const WORLD: SaveWorld = { hash: 'a'.repeat(64), id: 'galactic.examples.court', layers: [] };
const WORLD_WITH_LAYER: SaveWorld = { ...WORLD, layers: [{ id: 'neon', hash: 'b'.repeat(64) }] };

describe('player Memory API (WGIF Memory, SPEC §10 DRAFT)', () => {
  it('snapshot round-trips: a fresh API restores the same memory', () => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('make', [8.2, 1.7, 0], null);
    api.recordShot('miss', [8.2, 1.7, 0], [-15, 0.12, -8]);
    const json = api.snapshot(WORLD);
    expect(JSON.parse(json).format).toBe('wgif-save');
    expect(JSON.parse(json).world).toEqual(WORLD);

    const fresh = createMemoryApi(7, BOUNDS);
    expect(fresh.restore(json, WORLD)).toEqual({ ok: true, layersChanged: false });
    expect(fresh.memory).toEqual(api.memory);
    expect(fresh.memory.makes).toBe(1);
    expect(fresh.memory.misses).toBe(1);
    // The learned home follows the restored memory, not the fresh one.
    expect(fresh.learnedHome(HOME)[0]).toBeLessThan(HOME[0]);
    expect(fresh.learnedHome(HOME)[2]).toBeLessThan(HOME[2]);
  });

  it('restore validates first: a bad save changes nothing', () => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('make', [8.2, 1.7, 0], null);
    const before = api.memory;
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
  });

  it('restore warns (but still applies) when the layers changed since the save', () => {
    const api = createMemoryApi(7, BOUNDS);
    api.recordShot('miss', [8.2, 1.7, 0], [-15, 0.12, -8]);
    const json = api.snapshot(WORLD);
    const fresh = createMemoryApi(7, BOUNDS);
    const result = fresh.restore(json, WORLD_WITH_LAYER);
    expect(result).toEqual({ ok: true, layersChanged: true });
    expect(fresh.memory.misses).toBe(1);
    // The same layers: no warning.
    const fresh2 = createMemoryApi(7, BOUNDS);
    expect(fresh2.restore(json, WORLD)).toEqual({ ok: true, layersChanged: false });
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
    expect(api.onOpen(null, WORLD)).toEqual({ ok: true, layersChanged: false });
    expect(api.memory.makes).toBe(0);
  });

  it('saveFileName carries the title and the date', () => {
    expect(saveFileName('The Court', '2026-11-28T14:00:00.000Z')).toBe('The-Court-2026-11-28.wgif-save');
    expect(saveFileName('Neon Pulse!', '2026-11-28T14:00:00.000Z')).toBe('Neon-Pulse-2026-11-28.wgif-save');
  });
});
