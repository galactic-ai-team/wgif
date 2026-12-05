/**
 * Player-facing Memory API for the court rebounder (WGIF Memory, SPEC §10 DRAFT),
 * plus the SaveStore where §10 saves live.
 *
 * The Memory API is what the player uses to save and restore the rebounder's
 * memory, the game's scores and the player's progress. `createMemoryApi`
 * holds that state in memory; `snapshot()` serializes it into a §10 save
 * document (plain JSON) and `restore()` validates a document first and
 * applies it atomically. It NEVER executes code from a save: a save is
 * parsed as JSON data and validated against the §10 schema before anything
 * is applied, and a bad save changes nothing (atomic, fail-closed).
 *
 * The SaveStore is where saves live, keyed to the world hash. This file
 * ships only an in-memory store (`memorySaveStore`, via `openSaveStore`),
 * so the tests can run; Dee's IndexedDB store plugs in behind the same
 * `SaveStore` interface — its contract is written on the interface, below.
 *
 * Scores and player progress ARE applied on restore (they are part of the
 * API's state, not just validated): `recordShot` updates the player's
 * cumulative makes/attempts, `setScores`/`setPlayer` take the game's
 * scores from the runtime, and `restore` returns the applied scores and
 * player progress so the caller can put them back into the runtime.
 * Object positions are still validated but not applied here — the existing
 * WorldSaver already carries them (GameState), and applying them from a
 * §10 save is a future step.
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
/** All slots for one world together must fit this many raw JSON bytes. */
export const SAVE_WORLD_BYTES = 262_144;
export const SAVE_MAX_KEYS = 32;
/** One NPC memory entry must fit this many raw JSON bytes (§10.1). The rebounder's own parser bounds it far below this (~180 bytes); the save validator checks it too, so the MUST is enforced on the entry itself and not only by the parser. */
export const NPC_MEMORY_ENTRY_BYTES = 1_024;
/** The slot the player uses when the person has not picked one. The reference player offers three. */
export const DEFAULT_SLOT = 'slot-1';

/**
 * Builds the SaveWorld a save binds to: the base hash, the manifest id,
 * and each layer's id plus the SHA-256 of that layer file's bytes.
 * Throws if a layer has no file entry in the manifest — a layer without
 * a file is malformed (the validator requires one, and openWorld refuses
 * a world that fails validation), and a fake hash would make two
 * different worlds compare equal. The throw is fail-closed: openBytes
 * catches it and shows the error instead of opening the world.
 */
export function buildSaveWorld(hash: string, id: string, layers: { id: string; path: string }[], files: { path: string; sha256: string }[]): SaveWorld {
  return {
    hash,
    id,
    layers: layers.map((l) => {
      const file = files.find((f) => f.path === l.path);
      if (!file) throw new Error(`layer "${l.id}" has no file in the manifest`);
      return { id: l.id, hash: file.sha256 };
    }),
  };
}

/**
 * Where §10 saves live, keyed to the world hash. A slot is one save.
 *
 * CONTRACT (Dee: code the IndexedDB version against this):
 * - The key is the §10 world hash (the base hash, `doc.signingHash` — the
 *   SHA-256 of the canonical base view, which excludes layers); a slot is
 *   one save, named by a short id (the reference player uses `slot-1`…`slot-3`).
 * - `put` is atomic and validates. It MUST reject (throw) when the JSON is
 *   not valid, when `format` is not `"wgif-save"`, when `version` is not
 *   `1`, when the document's `world.hash` is not the key it is stored
 *   under, when the raw JSON UTF-8 byte length exceeds the 64 KiB slot
 *   cap, when the top-level key count exceeds 32, or when storing it
 *   would push that world's total over 256 KiB. A rejected put stores
 *   nothing: a previous save in that slot, if any, is left untouched.
 *   Use `checkSaveEnvelope` for the envelope part; the per-world total is
 *   the store's own accounting.
 * - `get` returns the stored JSON string exactly as put (the store never
 *   rewrites it), or null when the slot is empty.
 * - `list` returns the slot ids that have a save for this world.
 * - `delete` removes the slot; deleting an empty slot is a no-op.
 * - All methods are async (the IndexedDB version is). A store never
 *   rejects except for a rejected put (above); a read that cannot reach
 *   its backing is null / an empty list, never a throw.
 */
export interface SaveStore {
  list(worldHash: string): Promise<string[]>;
  get(worldHash: string, slot: string): Promise<string | null>;
  put(worldHash: string, slot: string, json: string): Promise<void>;
  delete(worldHash: string, slot: string): Promise<void>;
}

/** Checks a §10 save's envelope: valid JSON, the right format/version, bound to this world, inside the slot caps. The store's `put` (and Dee's) uses this; the Memory API validates the full document on top. */
export function checkSaveEnvelope(json: string, worldHash: string): { ok: true } | { ok: false; reason: string } {
  if (new TextEncoder().encode(json).length > SAVE_SLOT_BYTES) return { ok: false, reason: 'save is over the 64 KiB slot cap' };
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    return { ok: false, reason: 'save is not valid JSON' };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'save is not a JSON object' };
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).length > SAVE_MAX_KEYS) return { ok: false, reason: 'save has more than 32 top-level keys' };
  if (o['format'] !== 'wgif-save' || o['version'] !== 1) return { ok: false, reason: 'save has the wrong format or version' };
  const w = o['world'];
  if (typeof w !== 'object' || w === null || Array.isArray(w) || typeof (w as Record<string, unknown>)['hash'] !== 'string' || (w as Record<string, unknown>)['hash'] !== worldHash)
    return { ok: false, reason: 'save does not match this world' };
  return { ok: true };
}

/** An in-memory SaveStore, enforcing the same contract as the IndexedDB one will. Forgets on reload. */
export function memorySaveStore(): SaveStore {
  const map = new Map<string, string>();
  const key = (worldHash: string, slot: string): string => `${worldHash}/${slot}`;
  const worldTotal = (worldHash: string): number => {
    let total = 0;
    for (const [k, v] of map) if (k.startsWith(`${worldHash}/`)) total += new TextEncoder().encode(v).length;
    return total;
  };
  return {
    list: async (worldHash) => {
      const prefix = `${worldHash}/`;
      return [...map.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    },
    get: async (worldHash, slot) => map.get(key(worldHash, slot)) ?? null,
    put: async (worldHash, slot, json) => {
      const checked = checkSaveEnvelope(json, worldHash);
      if (!checked.ok) throw new Error(checked.reason);
      const k = key(worldHash, slot);
      const old = map.get(k);
      const total = worldTotal(worldHash) - (old === undefined ? 0 : new TextEncoder().encode(old).length) + new TextEncoder().encode(json).length;
      if (total > SAVE_WORLD_BYTES) throw new Error('saving this would push the world over the 256 KiB total cap');
      map.set(k, json);
    },
    delete: async (worldHash, slot) => void map.delete(key(worldHash, slot)),
  };
}

/**
 * The store to use: IndexedDB when the browser provides it, with the
 * in-memory store as the fallback (private mode, old browser, blocked
 * open). Never rejects: an IndexedDB failure logs a warning and falls
 * back, so the player always has a working store.
 *
 * The `./saveStore.js` import is dynamic so the IndexedDB code lands in a
 * deferred chunk (Vite emits a chunk for it) and does not lengthen the
 * initial bundle.
 */
export async function openSaveStore(): Promise<SaveStore> {
  if (typeof indexedDB !== 'undefined') {
    try {
      const { IndexedDBStore } = await import('./saveStore.js');
      return await IndexedDBStore.open();
    } catch (e) {
      console.warn('WGIF Player: IndexedDB unavailable, using in-memory save store', e);
    }
  }
  return memorySaveStore();
}

export type RestoreResult =
  | { ok: true; layersChanged: boolean; scores: Record<string, number>; player: Record<string, number> }
  | { ok: false; reason: string };

export interface MemoryApi {
  /** The rebounder's current memory (the in-memory model). */
  readonly memory: RebounderMemory;
  /** The game's scores, as named counters (e.g. `<minigame>.highScore`, `<minigame>.plays`). */
  readonly scores: Record<string, number>;
  /** The player's progress, as named counters (`makes`, `attempts` — cumulative, kept in step with the memory). */
  readonly player: Record<string, number>;
  /** True when anything changed since the last snapshot. */
  readonly dirty: boolean;
  /** Records one shot (make/miss) into the memory, and into the player's cumulative makes/attempts. */
  recordShot(outcome: 'make' | 'miss', shotFrom: Vec3, landedAt: Vec3 | null): void;
  /** Replaces the game's scores (from the runtime). Only marks dirty when they actually changed. */
  setScores(scores: Record<string, number>): void;
  /** Replaces the player's progress counters. Only marks dirty when they actually changed. */
  setPlayer(player: Record<string, number>): void;
  /** Forgets the memory, scores and player progress (the "Reset progress" button). The next snapshot is fresh. */
  reset(): void;
  /** The home the NPC should wait at, given what it has learned. */
  learnedHome(declaredHome: Vec3): Vec3;
  /** Serializes the current memory, scores and player progress into a §10 save document (plain JSON). No storage. */
  snapshot(world: SaveWorld): string;
  /**
   * Validates a save document first; if the whole document is valid (and
   * binds to this world), applies it atomically — the memory, the scores
   * and the player progress — and returns them so the caller can put the
   * scores and progress back into the runtime. If anything is invalid,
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

/**
 * Export a save: the current memory, scores and player progress as a §10
 * save document, as bytes, plus the §10 export filename
 * (`<Title>-<YYYY-MM-DD>.wgif-save`). The bytes are the same JSON the
 * store holds, so the exported file and the local slot agree. Data only,
 * never code. The caller stores the JSON too (so the local slot is
 * current) and downloads the bytes under the filename.
 */
export function exportSave(api: MemoryApi, world: SaveWorld, title: string): { json: string; bytes: Uint8Array; fileName: string } {
  const json = api.snapshot(world);
  const doc = JSON.parse(json) as SaveDocument; // our own output, so this cannot fail
  return { json, bytes: new TextEncoder().encode(json), fileName: saveFileName(title, doc.updated) };
}

/**
 * Import a save: the byte cap is checked BEFORE parsing (so a huge file
 * is refused without ever being read as JSON), then the envelope is
 * checked with `checkSaveEnvelope`. Returns the validated save JSON on
 * success; on failure returns the reason and writes nothing (this
 * function touches no store — the caller stores and restores only on
 * success). Never coerces: a wrong hash, a version it does not
 * understand, or an oversized document is a rejection, not a repair.
 * The full document (state sections, NPC memory) is validated by
 * `restore` when the caller applies it.
 */
export function importSave(bytes: Uint8Array, expectedWorldHash: string): { ok: true; json: string } | { ok: false; reason: string } {
  if (bytes.length > SAVE_SLOT_BYTES) return { ok: false, reason: 'save is over the 64 KiB slot cap' };
  const json = new TextDecoder().decode(bytes);
  const checked = checkSaveEnvelope(json, expectedWorldHash);
  if (!checked.ok) return checked;
  return { ok: true, json };
}

const isRecordOfNumbers = (v: unknown): v is Record<string, number> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v as Record<string, unknown>).every((n) => typeof n === 'number' && Number.isFinite(n));

/**
 * A record of numbers with no prototype: the scores and player progress
 * are stored this way, so a key like "__proto__", "constructor" or
 * "prototype" is an ordinary own property, not a prototype assignment.
 * Only own keys are copied (a key the object inherited is not one).
 * JSON.parse makes "__proto__" an own property and a spread copies it
 * as one, so those keys are not exploitable today — but a null-prototype
 * record means even a future `scores[key] = value` write with a
 * user-controlled key cannot pollute a prototype, because there is none.
 */
const safeRecord = (r: Record<string, number>): Record<string, number> => {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const k of Object.keys(r)) if (Object.hasOwn(r, k)) out[k] = r[k]!;
  return out;
};

const sameRecord = (a: Record<string, number>, b: Record<string, number>): boolean => {
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
};

const cleanRecord = (r: Record<string, number>): Record<string, number> => {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [k, v] of Object.entries(r)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
};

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
  // The NPC memory: validated by its own parser (never coerced), and this API only knows the rebounder.
  if (s['npc'] !== undefined) {
    const npc = s['npc'];
    if (typeof npc !== 'object' || npc === null || Array.isArray(npc)) return { ok: false, reason: 'save npc section is not an object' };
    const npco = npc as Record<string, unknown>;
    if (Object.keys(npco).some((k) => k !== 'rebounder')) return { ok: false, reason: 'save names an NPC this player does not know' };
    if (npco['rebounder'] !== undefined) {
      const entryJson = JSON.stringify(npco['rebounder']);
      // §10.1: an NPC memory entry MUST be at most 1 KiB. Checked on the raw JSON before the
      // parser runs, so the cap is enforced on the entry itself (a huge entry is refused here,
      // not by the parser's schema).
      if (new TextEncoder().encode(entryJson).length > NPC_MEMORY_ENTRY_BYTES) return { ok: false, reason: 'rebounder memory is over the 1 KiB entry cap' };
      if (parseMemory(entryJson) === null) return { ok: false, reason: 'rebounder memory is malformed' };
    }
  }
  if (s['scores'] !== undefined && !isRecordOfNumbers(s['scores'])) return { ok: false, reason: 'save scores are malformed' };
  if (s['player'] !== undefined && !isRecordOfNumbers(s['player'])) return { ok: false, reason: 'save player progress is malformed' };
  // Object positions are not applied on restore yet (spec §10.2: planned), so the section is
  // refused outright in v1 — accepting positions the player ignores would pretend they are
  // saved when they are not. When object restore is built, this becomes a membership check
  // against the world's declared object ids (the §10 MUST), and the refusal is lifted.
  if (s['objects'] !== undefined) return { ok: false, reason: 'save objects are not supported yet' };
  return { ok: true, doc: raw as SaveDocument, layersChanged };
}

export function createMemoryApi(seed: number, bounds: CourtBounds): MemoryApi {
  let memory: RebounderMemory = createMemory(seed);
  // Scores and player progress are null-prototype records (see safeRecord): a key like
  // "__proto__" is an ordinary own property, never a prototype assignment.
  let scores: Record<string, number> = safeRecord({});
  let player: Record<string, number> = safeRecord({});
  let dirty = false;
  const api: MemoryApi = {
    get memory() {
      return memory;
    },
    get scores() {
      return { ...scores };
    },
    get player() {
      return { ...player };
    },
    get dirty() {
      return dirty;
    },
    recordShot(outcome, shotFrom, landedAt) {
      memory = aiRecordShot(memory, outcome, shotFrom, landedAt, bounds);
      // The player's progress is the same shots, as their own counters (kept in step with the memory).
      player = safeRecord({ ...player, makes: (player['makes'] ?? 0) + (outcome === 'make' ? 1 : 0), attempts: (player['attempts'] ?? 0) + 1 });
      dirty = true;
    },
    setScores(next) {
      const cleaned = cleanRecord(next);
      if (!sameRecord(scores, cleaned)) {
        scores = cleaned;
        dirty = true;
      }
    },
    setPlayer(next) {
      const cleaned = cleanRecord(next);
      if (!sameRecord(player, cleaned)) {
        player = cleaned;
        dirty = true;
      }
    },
    reset() {
      memory = createMemory(seed);
      scores = safeRecord({});
      player = safeRecord({});
      dirty = false;
    },
    learnedHome(declaredHome) {
      return aiLearnedHome(memory, declaredHome, bounds);
    },
    snapshot(world) {
      const state: SaveDocument['state'] = { npc: { rebounder: toSerializedMemory(memory) } };
      if (Object.keys(scores).length > 0) state.scores = { ...scores };
      if (Object.keys(player).length > 0) state.player = { ...player };
      const doc: SaveDocument = {
        format: 'wgif-save',
        version: 1,
        world: { hash: world.hash, id: world.id, layers: world.layers.map((l) => ({ ...l })) },
        state,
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
      scores = checked.doc.state.scores !== undefined ? safeRecord(checked.doc.state.scores) : safeRecord({});
      player = checked.doc.state.player !== undefined ? safeRecord(checked.doc.state.player) : safeRecord({});
      dirty = false;
      return { ok: true, layersChanged: checked.layersChanged, scores: { ...scores }, player: { ...player } };
    },
    onClose(world) {
      return dirty ? api.snapshot(world) : null;
    },
    onOpen(json, world) {
      if (json === null) return { ok: true, layersChanged: false, scores: {}, player: {} };
      return api.restore(json, world);
    },
  };
  return api;
}
