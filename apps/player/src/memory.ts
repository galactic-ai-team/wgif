/**
 * Player-facing Memory API for the court rebounder (WGIF Memory, SPEC §10 DRAFT).
 *
 * This module defines the API the player uses to save and restore the
 * rebounder's memory, and a stub implementation that holds the memory in
 * memory. It does NOT store anything — Dee's IndexedDB layer owns storage
 * (it calls `onClose` to get the save JSON and `onOpen` to hand one back) —
 * and it NEVER executes code from a save: a save is parsed as JSON data
 * and validated against the §10 schema before anything is applied, and a
 * bad save changes nothing (atomic, fail-closed).
 *
 * The stub applies only the rebounder memory. Scores, object positions
 * and player progress are validated on restore (so a malformed one
 * rejects the whole save) but not yet applied — wiring those into the
 * runtime is a future step. Wiring this API into `main.ts` (calling
 * `recordShot` on each shot, `onClose` on world close, `onOpen` on
 * world open, and passing `learnedHome` to the rebounder agent) is also
 * a future step, once Dee's storage layer lands.
 */
import {
  createMemory,
  learnedHome as aiLearnedHome,
  parseMemory,
  recordShot as aiRecordShot,
  toSerializedMemory,
  type CourtBounds,
  type RebounderMemory,
  type SerializedRebounderMemory,
} from '@wgif/ai';
import type { Vec3 } from './sim/vec.js';

/** The world a save binds to: the base-world hash (§10), the manifest id, and the layers at save time. */
export interface SaveWorld {
  hash: string;
  id: string;
  layers: { id: string; hash: string }[];
}

/** One §10 save document (one slot). The `npc` entry is the memory in its serialized form (keys `v`/`miss`/`shot`, as `serializeMemory` writes it), validated by that memory type's own parser. */
export interface SaveDocument {
  format: 'wgif-save';
  version: 1;
  world: SaveWorld;
  state: {
    npc?: { rebounder?: SerializedRebounderMemory };
    scores?: Record<string, number>;
    objects?: { id: string; position: Vec3 }[];
    player?: Record<string, number>;
  };
  updated: string;
}

/** The §10 slot cap, in raw JSON bytes (and at most 32 top-level keys). */
export const SAVE_SLOT_BYTES = 65_536;
export const SAVE_MAX_KEYS = 32;

export type RestoreResult = { ok: true; layersChanged: boolean } | { ok: false; reason: string };

export interface MemoryApi {
  /** The rebounder's current memory (the in-memory model). */
  readonly memory: RebounderMemory;
  /** True when the memory changed since the last snapshot. */
  readonly dirty: boolean;
  /** Records one shot (make/miss) into the memory. */
  recordShot(outcome: 'make' | 'miss', shotFrom: Vec3, landedAt: Vec3 | null): void;
  /** The home the NPC should wait at, given what it has learned. */
  learnedHome(declaredHome: Vec3): Vec3;
  /** Serializes the current memory into a §10 save document (plain JSON). No storage. */
  snapshot(world: SaveWorld): string;
  /**
   * Validates a save document first; if the whole document is valid (and
   * binds to this world), applies it atomically. If anything is invalid,
   * changes nothing and returns the reason. `layersChanged` is true when
   * the world's layers differ from the save's (a warning, not a rejection).
   */
  restore(json: string, world: SaveWorld): RestoreResult;
  /** Called when the world closes: the save JSON to persist, or null when nothing changed. */
  onClose(world: SaveWorld): string | null;
  /** Called when the world opens: restores from a save JSON if one is provided (validates first). */
  onOpen(json: string | null, world: SaveWorld): RestoreResult;
}

/**
 * The export filename for a save: `<Title>-<YYYY-MM-DD>.wgif-save`.
 * The title is slugified (spaces and other non-alphanumeric characters
 * become hyphens); the date is the save's `updated` date.
 */
export function saveFileName(title: string, updated: string): string {
  const slug = title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'World';
  const date = updated.slice(0, 10);
  return `${slug}-${date}.wgif-save`;
}

const isFiniteVec3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

const isRecordOfNumbers = (v: unknown): v is Record<string, number> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v as Record<string, unknown>).every((n) => typeof n === 'number' && Number.isFinite(n));

/** Validates a §10 save document (shape, caps, binding, memory) without applying it. Returns the parsed document, or a reason. */
function validateSave(json: string, world: SaveWorld): { ok: true; doc: SaveDocument; layersChanged: boolean } | { ok: false; reason: string } {
  if (new TextEncoder().encode(json).length > SAVE_SLOT_BYTES) return { ok: false, reason: 'save is over the 64 KiB slot cap' };
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    return { ok: false, reason: 'save is not valid JSON' };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'save is not a JSON object' };
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length > SAVE_MAX_KEYS || !['format', 'version', 'world', 'state', 'updated'].every((k) => k in o) || keys.some((k) => !['format', 'version', 'world', 'state', 'updated'].includes(k)))
    return { ok: false, reason: 'save has the wrong top-level keys' };
  if (o['format'] !== 'wgif-save' || o['version'] !== 1 || typeof o['updated'] !== 'string') return { ok: false, reason: 'save has the wrong format or version' };
  const w = o['world'];
  if (typeof w !== 'object' || w === null || Array.isArray(w)) return { ok: false, reason: 'save world is not an object' };
  const wo = w as Record<string, unknown>;
  if (typeof wo['hash'] !== 'string' || typeof wo['id'] !== 'string' || !Array.isArray(wo['layers'])) return { ok: false, reason: 'save world is missing hash, id or layers' };
  if (!(wo['layers'] as unknown[]).every((l) => typeof l === 'object' && l !== null && !Array.isArray(l) && typeof (l as Record<string, unknown>)['id'] === 'string' && typeof (l as Record<string, unknown>)['hash'] === 'string'))
    return { ok: false, reason: 'save world layers are malformed' };
  if (wo['hash'] !== world.hash || wo['id'] !== world.id) return { ok: false, reason: 'save does not match this world' };
  const layersChanged = JSON.stringify(wo['layers']) !== JSON.stringify(world.layers);
  const state = o['state'];
  if (typeof state !== 'object' || state === null || Array.isArray(state)) return { ok: false, reason: 'save state is not an object' };
  const s = state as Record<string, unknown>;
  if (Object.keys(s).some((k) => !['npc', 'scores', 'objects', 'player'].includes(k))) return { ok: false, reason: 'save state has an unknown section' };
  // The NPC memory: validated by its own parser (never coerced), and this stub only knows the rebounder.
  if (s['npc'] !== undefined) {
    const npc = s['npc'];
    if (typeof npc !== 'object' || npc === null || Array.isArray(npc)) return { ok: false, reason: 'save npc section is not an object' };
    const npco = npc as Record<string, unknown>;
    if (Object.keys(npco).some((k) => k !== 'rebounder')) return { ok: false, reason: 'save names an NPC this player does not know' };
    if (npco['rebounder'] !== undefined && parseMemory(JSON.stringify(npco['rebounder'])) === null) return { ok: false, reason: 'rebounder memory is malformed' };
  }
  if (s['scores'] !== undefined && !isRecordOfNumbers(s['scores'])) return { ok: false, reason: 'save scores are malformed' };
  if (s['player'] !== undefined && !isRecordOfNumbers(s['player'])) return { ok: false, reason: 'save player progress is malformed' };
  if (s['objects'] !== undefined) {
    const objs = s['objects'];
    if (!Array.isArray(objs) || !objs.every((e) => typeof e === 'object' && e !== null && !Array.isArray(e) && typeof (e as Record<string, unknown>)['id'] === 'string' && (e as Record<string, unknown>)['id'] !== '' && isFiniteVec3((e as Record<string, unknown>)['position'])))
      return { ok: false, reason: 'save objects are malformed' };
  }
  return { ok: true, doc: raw as SaveDocument, layersChanged };
}

export function createMemoryApi(seed: number, bounds: CourtBounds): MemoryApi {
  let memory: RebounderMemory = createMemory(seed);
  let dirty = false;
  const api: MemoryApi = {
    get memory() {
      return memory;
    },
    get dirty() {
      return dirty;
    },
    recordShot(outcome, shotFrom, landedAt) {
      memory = aiRecordShot(memory, outcome, shotFrom, landedAt, bounds);
      dirty = true;
    },
    learnedHome(declaredHome) {
      return aiLearnedHome(memory, declaredHome, bounds);
    },
    snapshot(world) {
      const doc: SaveDocument = {
        format: 'wgif-save',
        version: 1,
        world: { hash: world.hash, id: world.id, layers: world.layers.map((l) => ({ ...l })) },
        state: { npc: { rebounder: toSerializedMemory(memory) } },
        updated: new Date().toISOString(),
      };
      dirty = false;
      return JSON.stringify(doc);
    },
    restore(json, world) {
      const checked = validateSave(json, world);
      if (!checked.ok) return checked;
      // Atomic: everything validated above, so applying cannot fail.
      const rebounder = checked.doc.state.npc?.rebounder;
      if (rebounder !== undefined) {
        const parsed = parseMemory(JSON.stringify(rebounder));
        if (parsed !== null) memory = parsed;
      }
      dirty = false;
      return { ok: true, layersChanged: checked.layersChanged };
    },
    onClose(world) {
      return dirty ? api.snapshot(world) : null;
    },
    onOpen(json, world) {
      if (json === null) return { ok: true, layersChanged: false };
      return api.restore(json, world);
    },
  };
  return api;
}
