import { findModels } from '@wgif/ai';
import { createRebounder, reboundSpot, rebounderGeometry, type RebounderAgent } from './ai.js';
import { Sfx } from './audio.js';
import { PlayerControls } from './controls.js';
import { DriveControls } from './driveControls.js';
import { EditSession, isLayerOp } from './edit.js';
import { exportWorld, slug, type ExportResult } from './exporter.js';
import { Hud } from './hud.js';
import { mergeState, sanitizeRules, type GameState } from './interactions.js';
import { buildSaveWorld, createMemoryApi, DEFAULT_SLOT, exportSave, importSave, openSaveStore, type MemoryApi, type SaveStore, type SaveWorld } from './memory.js';
import {
  MAX_REMOTE_BYTES, SHARE_CACHE, SHARE_KEY, TooLargeError, WGIF_MEDIA_TYPE, imageNameFor, isAppleMobile, isAndroid, nameFromUrl, notAWorld, pickerAccept, previewFits, readCapped, readSrcParam,
} from './opening.js';
import { WorldSaver, draftFits, openStateStore } from './save.js';
import { BallReturnAgent } from './sim/agents.js';
import type { RuntimeEvent, WorldRuntime } from './sim/runtime.js';
import type { Vec3 } from './sim/vec.js';
import type { WorldMusic } from './audio/music.js';
import { WorldViewer, type ControlMode } from './viewer.js';
import { WorldOpenError, describeMode, describeTrust, formatBytes, loadDocument, openWorld, withEdits, type WorldDocument } from './world.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const li = (text: string, className = ''): HTMLLIElement => Object.assign(document.createElement('li'), { textContent: text, className });
const stage = $('stage');
const fileInput = $<HTMLInputElement>('file');
const modeBtn = $<HTMLButtonElement>('mode');
const driveBtn = $<HTMLButtonElement>('drive');
const playBtn = $<HTMLButtonElement>('play');
const editBtn = $<HTMLButtonElement>('edit');
const muteBtn = $<HTMLButtonElement>('mute');
const hint = $('hint');
const toast = $('toast');
const byInput = $<HTMLInputElement>('by');
const perfBox = new URLSearchParams(location.search).has('perf') ? $('perf') : null;
/** `?npc=onnx` opts into the ONNX clone driving the rebounder (JS MLP, no WASM); the default is the rules model, and the rules twin stays the fallback on any load or evaluation failure. */
const npcOnnx = new URLSearchParams(location.search).get('npc') === 'onnx';
/** `?e2e` exposes the open world's runtime to the headless play test (e2e/shootout.e2e.mjs). Read-only use. */
if (new URLSearchParams(location.search).has('e2e')) Object.assign(window, { __wgif: { get rt() { return viewer?.runtime ?? null; } } });

/** Everything that belongs to the world that is open right now. */
interface Session {
  doc: WorldDocument;
  saver: WorldSaver;
  edits: EditSession;
  npc: RebounderAgent | null;
  /** The WGIF Memory API for this world (null when it has no rebounder). Its save lives in `saveStore`. */
  memory: MemoryApi | null;
  /** The world the memory's save binds to (the §10 base hash, the manifest id, the layers at open). */
  saveWorld: SaveWorld | null;
  /** Names of thin props (rims), for the sound of a bounce. */
  props: Set<string>;
  warnings: string[];
  lastExport: ExportResult | null;
}

// iOS greys out a .wgif in the Files picker whenever `accept` is set (it has no file type for it),
// so phones get an unfiltered picker and the player checks what was picked.
const accept = pickerAccept(navigator);
if (accept) fileInput.accept = accept;
else fileInput.removeAttribute('accept');
const appleMobile = isAppleMobile(navigator);

// Offline PWA (Phase One item 6): register the hand-written service worker
// in production builds only, so `vite dev` never caches dev assets. The
// worker precaches the app shell + the sample court, cache-first, under a
// versioned cache name; a failed registration never breaks the player.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((error: unknown) => {
    console.warn('WGIF Player: service worker registration failed, continuing online-only', error);
  });
}

const hud = new Hud();
const sfx = new Sfx();
const store = openStateStore();
/** Where §10 saves live (in-memory for now; Dee's IndexedDB store plugs in behind the same interface). */
const saveStorePromise: Promise<SaveStore> = openSaveStore();
let viewer: WorldViewer | null = null;
let session: Session | null = null;
/** `releasedAt` of the last shot recorded into the memory, so a resolved shot is counted once. */
let lastRecordedShotAt: number | null = null;
/** The shot in flight (released, not yet recorded): its release time and origin. A shot that is picked up, placed or superseded without scoring is a miss. */
let pendingShot: { releasedAt: number; from: Vec3 } | null = null;
let editing = false;
let previewUrl: string | null = null;
/** The preview shown for a world that could not be opened. */
let refusedUrl: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
/** The open world's music track and visual, if it has one (loaded on demand). */
let music: WorldMusic | null = null;

const controls = new PlayerControls(stage, { stick: $('stick'), knob: $('knob'), action: $('action') }, {
  onPrimary: () => {
    sfx.unlock();
    const rt = viewer?.runtime;
    if (rt && !rt.held && !editing) rt.grab();
  },
  onUse: () => {
    const rt = viewer?.runtime;
    if (rt && !(rt.held ? rt.drop() : rt.grab())) notify('The ball is out of reach. Walk up to it, or press R to bring it back.');
  },
  onReset: () => resetBall(),
  onLockChange: () => setHint(),
});

const driveControls = new DriveControls($('drive-pad'), {
  onReset: () => viewer?.runtime?.driven?.reset(),
});

/** Turns on the input layer the current mode reads: walking or driving (orbit has its own). */
function applyControls(): void {
  controls.setEnabled(viewer?.mode === 'walk');
  driveControls.setEnabled(viewer?.mode === 'drive');
}

/** Gets into the world's vehicle, or back out to orbit around it. */
function toggleDrive(): void {
  if (!viewer?.canDrive) return;
  sfx.unlock();
  setMode(viewer.mode === 'drive' ? 'orbit' : 'drive');
}

function notify(message: string, kind: 'error' | 'ok' = 'ok', details: string[] = [], ms = 6000): void {
  toast.textContent = [message, ...details.slice(0, 8)].join('\n');
  toast.className = kind === 'ok' ? 'ok' : '';
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.hidden = true), ms);
}

const showError = (message: string, details: string[] = []): void => notify(message, 'error', details, 9000);

let hintTimer: ReturnType<typeof setTimeout> | null = null;

/** Body classes the phone layout keys on: `touch` once a finger is seen, `playing` while walking (not editing). */
function setLayout(): void {
  document.body.classList.toggle('touch', controls.touch);
  document.body.classList.toggle('playing', (viewer?.mode === 'walk' || viewer?.mode === 'drive') && !editing);
  document.body.classList.toggle('driving', viewer?.mode === 'drive');
}

function setHint(): void {
  const mode: ControlMode = viewer?.mode ?? 'orbit';
  setLayout();
  modeBtn.textContent = `Mode: ${mode === 'orbit' ? 'Orbit' : mode === 'walk' ? 'Walk' : 'Drive'}`;
  hint.hidden = !viewer?.runtime;
  hint.textContent =
    mode === 'orbit'
      ? `Orbit: drag to rotate · scroll/pinch to zoom · right-drag to pan${viewer?.canDrive ? (controls.touch ? ' · 🚗 Drive to take the wheel' : ' · F or Enter to drive') : ''}`
      : mode === 'drive'
        ? controls.touch
          ? 'Drive: ◀ ▶ steer · hold Gas · hold Brake to stop, then reverse · Exit car to orbit'
          : 'Drive: W/↑ gas · S/↓ brake, then reverse · A/D or ←/→ steer · Space brakes · R resets the car · F or Enter gets out'
        : controls.touch
        ? 'Walk: left thumb moves · drag anywhere else to look'
        : controls.locked
          ? 'WASD/arrows move · Shift runs · click or Space shoots · E picks up/drops · R resets the ball · Esc frees the mouse'
          : 'Walk: click the scene to look around · WASD/arrows to move';
  // On a phone the hint sits over the play area: show it for a moment, then get out of the way.
  if (hintTimer) clearTimeout(hintTimer);
  if (controls.touch && mode !== 'orbit') hintTimer = setTimeout(() => (hint.hidden = true), 5000);
}

function setMode(mode: ControlMode): void {
  if (!viewer) return;
  if (mode === 'orbit') {
    viewer.runtime?.stopShootout();
    if (editing) setEditing(false);
  }
  viewer.setMode(mode);
  applyControls();
  setHint();
  syncButtons();
}

function syncButtons(): void {
  const rt = viewer?.runtime ?? null;
  const doc = session?.doc;
  modeBtn.disabled = !rt;
  driveBtn.hidden = !viewer?.canDrive;
  driveBtn.textContent = viewer?.mode === 'drive' ? '■ Exit car' : '🚗 Drive';
  driveBtn.setAttribute('aria-pressed', String(viewer?.mode === 'drive'));
  playBtn.hidden = !rt?.shootout;
  playBtn.textContent = rt?.shootout?.running ? '■ Stop' : '▶ Shootout';
  editBtn.hidden = !doc?.policy.canEdit;
  editBtn.setAttribute('aria-pressed', String(editing));
  $('editor').hidden = !editing;
  if (!doc || !session) return;
  const base = doc.policy.via === 'base';
  $('ed-block').hidden = doc.policy.via !== 'layer';
  $('ed-spawn').hidden = !base;
  $('ed-rules').hidden = !base || !rt?.shootout;
  $('ed-ball').hidden = !rt || rt.objects.size === 0;
  const count = session.edits.ops.length;
  $('ed-count').textContent = count ? `${count} unsaved` : '';
  $<HTMLButtonElement>('ed-undo').disabled = !session.edits.canUndo;
  $<HTMLButtonElement>('ed-discard').disabled = !session.edits.dirty;
  $<HTMLButtonElement>('export').disabled = doc.policy.via === 'layer' && count === 0;
  // A save only exists for a world with a memory (a rebounder); without one there is nothing to share.
  $('export-save').hidden = !session.memory;
  $('import-save').hidden = !session.memory;
}

function renderInfo(): void {
  if (!session) return;
  const { doc } = session;
  const { manifest: m, report } = doc.world;
  $('info').hidden = false;
  $('title').textContent = m.title;
  $('creator').textContent = `by ${m.creator.name} · WGIF ${m.wgif}`;
  $('desc').textContent = m.description ?? '';
  const badge = $('badge');
  badge.textContent = m.mode;
  badge.className = `badge ${m.mode}`;
  const trust = describeTrust(doc.world);
  const sig = $('sig');
  sig.textContent = trust.label;
  sig.className = `badge ${trust.tone === 'absent' ? '' : trust.tone}`;
  $('trust').textContent = trust.detail;
  $('mode-note').textContent = describeMode(doc);

  $('export-box').hidden = !doc.policy.canEdit;
  $('save-note').textContent = !doc.policy.canEdit
    ? 'High scores and where the ball lies are saved on this device. A locked world cannot be exported.'
    : doc.policy.via === 'layer'
      ? 'Scores are saved on this device. Export adds your edits as a new layer; the original stays as it is.'
      : 'Scores and where the ball lies are saved on this device. Export writes them, and your edits, into a new file.';
  $<HTMLButtonElement>('reopen').hidden = !session.lastExport;
  $<HTMLButtonElement>('share-wgif').hidden = !session.lastExport || !canShareFile(exportFile(session.lastExport));
  const note = $('open-note');
  note.hidden = !appleMobile && !isAndroid(navigator);
  note.textContent = appleMobile
    ? 'On iPhone the export lands in Files › Downloads. To play it again, tap “Open .wgif” here and pick it. Tapping a .wgif in the Files app cannot start the player: iOS does not let a website open its own file types.'
    : 'To play an exported .wgif again, tap “Open .wgif” and pick it, or share it to the installed WGIF app.';

  $('layers-box').hidden = doc.layers.length === 0;
  $('layers').replaceChildren(
    ...doc.layers.map((l) => {
      const changes = l.file.add.length + l.file.move.length + l.file.remove.length;
      return li(`${l.id} by ${l.author}${l.created ? ` · ${l.created.slice(0, 10)}` : ''} · ${l.ok ? `${changes} change${changes === 1 ? '' : 's'}` : 'unreadable'}`);
    }),
  );
  // History and layer authors are what the file says about itself; no signature covers them (SPEC §8).
  const history = m.provenance?.history ?? [];
  const parent = m.provenance?.parent;
  $('history-box').hidden = history.length === 0 && !parent;
  $('history').replaceChildren(
    ...(parent ? [li(`Changed from ${parent.id} (signed version ${parent.signingHash.slice(0, 10)}…)`)] : []),
    ...history.map((h) => li(`${h.at.slice(0, 16).replace('T', ' ')} · ${h.action}${h.by ? ` by ${h.by}` : ''}${h.note ? `: ${h.note}` : ''}`)),
    li('As recorded in the file; not covered by a signature.', 'muted'),
  );
  $('issues').replaceChildren(...report.warnings.map((w) => li(w.message, 'warning')), ...session.warnings.map((w) => li(w, 'warning')));
  $('files').replaceChildren(...m.files.map((f) => li(`${f.path} — ${formatBytes(f.size)}`)));

  const preview = doc.world.files[m.entry.preview];
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = preview ? URL.createObjectURL(new Blob([preview as Uint8Array<ArrayBuffer>], { type: 'image/png' })) : null;
  const img = $<HTMLImageElement>('preview');
  img.hidden = !previewUrl;
  if (previewUrl) img.src = previewUrl;
  renderGame();
}

function renderGame(): void {
  const game = viewer?.runtime?.shootout;
  $('game').hidden = !game;
  if (game) $('game-stats').textContent = `High score ${game.highScore} · played ${game.plays} time${game.plays === 1 ? '' : 's'} · ${game.rules.durationSec} s, ${game.rules.pointsPerBasket} points a basket`;
  const npc = session?.npc;
  $('ai').textContent = npc
    ? `Rebounder NPC: ${npc.info.runtime} model at ${npc.info.tickHz} Hz${npc.info.usedFallback ? ' (rules fallback: the ONNX model could not run)' : ''}. It fetches the loose ball and passes it back.`
    : '';
}

/**
 * Bumped by every mount (an open, a rebuild after an edit, a reset). A mount that finds it changed
 * after an await has been overtaken by a newer one and stops there, so a world that finishes
 * loading late never mixes into the one opened after it: its scene under the newer world's
 * session, or its music, NPC or picture on the newer world.
 */
let loadTicket = 0;
/** Bumped by every open request, so an older open that is still validating gives way to the newer one. */
let openRequest = 0;

/**
 * Loads a document into the viewer for `owner`, attaches the NPC and (optionally) puts the player
 * back where they stood. `owner` becomes the session the moment its world is on screen, never
 * before: a scene that cannot be read leaves the open world and its session as they were. Returns
 * false when a newer mount took over (or the viewer refused the scene as overtaken).
 */
async function mount(owner: Session, view: WorldDocument, state: GameState, keepPose = false): Promise<boolean> {
  if (!viewer) return false;
  const ticket = ++loadTicket;
  const old = viewer.runtime?.player;
  const pose = keepPose && old ? { feet: [...old.feet] as Vec3, yaw: old.yaw, pitch: old.pitch } : null;
  const loaded = await viewer.load(view, state);
  if (!loaded || ticket !== loadTicket) return false;
  // Same task as the viewer's swap: no frame of the new world can report to the old session.
  session = owner;
  const { runtime, built } = loaded;
  if (owner.npc) {
    runtime.setAgent(owner.npc);
    // The built-in ball return stays on as a safety net: a dead ball the NPC leaves alone comes back
    // after 2 s, and any ball is back in the shooter's hands at most 4 s after a shot (play test
    // 2026-11-16: returns took up to ~11 s, which ate the 60 s clock).
    if (runtime.shootout) runtime.setAgent(new BallReturnAgent(2, 4));
  }
  if (pose) {
    runtime.player.feet[0] = pose.feet[0]; runtime.player.feet[1] = pose.feet[1]; runtime.player.feet[2] = pose.feet[2];
    runtime.player.yaw = pose.yaw;
    runtime.player.pitch = pose.pitch;
  }
  runtime.agentsEnabled = !editing;
  owner.props = new Set(built.props);
  owner.warnings = [...view.warnings, ...built.warnings, ...(owner.npc?.info.warnings ?? [])];
  const rules = runtime.shootout?.rules;
  if (rules) {
    $<HTMLInputElement>('ed-duration').value = String(rules.durationSec);
    $<HTMLInputElement>('ed-points').value = String(rules.pointsPerBasket);
  }
  await setupMusic(owner, view, ticket);
  if (ticket !== loadTicket) return false;
  await setupPhoto(owner, view, ticket);
  return ticket === loadTicket;
}

/** A picture world (interactions[] type "photo"): true colours, and a GIF's animation. Its own small chunk. */
async function setupPhoto(owner: Session, view: WorldDocument, ticket: number): Promise<void> {
  const def = view.interactions.photos[0];
  if (!viewer || !def) return;
  const warnings = owner.warnings;
  try {
    const { mountPhoto } = await import('./photo/player.js');
    // The chunk may have loaded after a newer world took over: it must not dress that one.
    if (ticket !== loadTicket) return;
    await mountPhoto(viewer, def, def.frames ? view.world.files[def.frames.file] ?? null : null, (m) => warnings.push(m));
  } catch (e) {
    warnings.push(`photo: the picture player could not load (${(e as Error).message ?? e})`);
  }
}

// ---- create from image ------------------------------------------------------------------------

type CreatorApi = import('./photo/creator.js').Creator;
let creator: Promise<CreatorApi> | null = null;
let creatorApi: CreatorApi | null = null;

/** Opens the "Create from image" panel (its code and everything behind it load only now). */
function openCreator(file?: File): void {
  creator ??= import('./photo/creator.js').then(({ createCreator }) =>
    createCreator({
      open: openBytes,
      preview: renderPreview,
      save: (bytes, fileName) => void shareOrDownload(new File([bytes as Uint8Array<ArrayBuffer>], fileName, { type: WGIF_MEDIA_TYPE }), bytes, WGIF_MEDIA_TYPE),
      notify: (m, kind) => (kind === 'error' ? showError(m) : notify(m)),
    }),
  );
  creator.then((c) => {
    creatorApi = c;
    c.show(file);
  }, (e: unknown) => {
    creator = null;
    showError(`The creator could not load: ${(e as Error).message ?? e}`);
  });
}

const isImageFile = (f: File): boolean => /^image\/(png|jpe?g|webp|gif|heic|heif|avif|bmp)$/i.test(f.type) || /\.(png|jpe?g|webp|gif|heic|avif|bmp)$/i.test(f.name);

/**
 * A world with a music track (interactions[] type "audio") gets its player, visual and controls.
 * The code for it is a separate chunk, loaded only for such worlds. Reloading the world (after an
 * edit) starts the track again from the play button.
 */
async function setupMusic(owner: Session, view: WorldDocument, ticket: number): Promise<void> {
  music = null; // the viewer disposed the previous one with its world
  const def = view.interactions.audio[0];
  if (!viewer || !def) return;
  const bytes = view.world.files[def.file];
  if (!bytes) {
    owner.warnings.push(`audio "${def.id}": ${def.file} is not in the world, so there is no music`);
    return;
  }
  if (view.interactions.audio.length > 1) owner.warnings.push('audio: only the first track plays in this player');
  try {
    const { mountMusic } = await import('./audio/music.js');
    // A newer world (or a second rebuild of this one) took over while the chunk loaded: mounting
    // now would put a second player, visual and Tap to play on it.
    if (ticket !== loadTicket) return;
    music = mountMusic(viewer, def, bytes, {
      tap: $<HTMLButtonElement>('music-tap'),
      bar: $('music-bar'),
      toggle: $<HTMLButtonElement>('music-toggle'),
      title: $('music-title'),
      volume: $<HTMLInputElement>('music-volume'),
    });
  } catch (e) {
    owner.warnings.push(`audio: the music player could not load (${(e as Error).message ?? e})`);
  }
}

/** The game's scores as the Memory API's flat named counters: `<minigame>.highScore`, `<minigame>.plays`. */
function flattenScores(state: GameState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, m] of Object.entries(state.minigames)) {
    out[`${id}.highScore`] = m.highScore;
    out[`${id}.plays`] = m.plays;
  }
  return out;
}

/** Puts the restored scores back into the live Shootout (its high score and plays), so a restored world shows them. */
function applyScores(scores: Record<string, number>): void {
  const game = viewer?.runtime?.shootout;
  if (!game) return;
  const high = scores[`${game.id}.highScore`];
  const plays = scores[`${game.id}.plays`];
  if (typeof high === 'number' && Number.isFinite(high) && high > game.highScore) game.highScore = high;
  if (typeof plays === 'number' && Number.isFinite(plays) && plays > game.plays) game.plays = plays;
}

/** Persists this world's memory (the §10 save) when it changed. A failure is a warning, never a crash: the world keeps playing. */
async function saveMemory(s: Session | null): Promise<void> {
  if (!s?.memory || !s.saveWorld) return;
  const json = s.memory.onClose(s.saveWorld);
  if (json === null) return;
  try {
    const store = await saveStorePromise;
    await store.put(s.saveWorld.hash, DEFAULT_SLOT, json);
  } catch (e) {
    console.warn('WGIF Player: the memory save could not be stored', e);
  }
}

async function openBytes(bytes: Uint8Array, name: string): Promise<void> {
  const bad = notAWorld(bytes, name);
  if (bad) {
    showError(bad);
    return;
  }
  // Last request wins: an older open still validating gives way, and stays silent about it.
  const request = ++openRequest;
  try {
    const world = await openWorld(bytes);
    const doc = await loadDocument(world);
    if (request !== openRequest) return;
    await session?.saver.flush();
    await saveMemory(session);
    const saver = new WorldSaver(await store, doc.saveKey, { worldId: world.manifest.id, signingHash: doc.signingHash, title: world.manifest.title });
    const saved = await saver.load();
    // WGIF Memory (§10): the save binds to the base world (the signing hash, which excludes
    // layers) and records the layers it was made with, so a layer change warns instead of erasing.
    // A layer without a file entry is malformed, so buildSaveWorld throws instead of inventing
    // a hash for it (the open fails, fail-closed, rather than two worlds comparing equal).
    const saveWorld = buildSaveWorld(doc.signingHash, world.manifest.id, doc.layers, world.manifest.files);
    const hasRebounder = findModels(world, 'rebounder').length > 0;
    const geo = rebounderGeometry(world);
    const memory = hasRebounder ? createMemoryApi(7, geo.bounds) : null;
    const memoryWarnings: string[] = [];
    let restoredScores: Record<string, number> = {};
    if (memory) {
      const saveStore = await saveStorePromise;
      const savedJson = await saveStore.get(saveWorld.hash, DEFAULT_SLOT).catch(() => null);
      const restored = memory.onOpen(savedJson, saveWorld);
      if (!restored.ok) memoryWarnings.push(`memory: the saved progress could not be used (${restored.reason}); starting fresh`);
      else if (restored.layersChanged) memoryWarnings.push('memory: the layers changed since the save, so the saved positions may not match this copy');
      else restoredScores = restored.scores;
    }
    const npc = await createRebounder(world, { preferOnnx: npcOnnx, ...(memory ? { home: memory.learnedHome(geo.home) } : {}) });
    if (request !== openRequest) return;
    try {
      viewer ??= new WorldViewer(stage, controls);
      viewer.driveSource = driveControls;
    } catch {
      throw new WorldOpenError('This browser could not start WebGL, which the player needs to draw the world.');
    }
    viewer.hooks.onFrame = onFrame;
    if (editing) setEditing(false);
    hud.hideResult();
    const next: Session = { doc, saver, edits: new EditSession(), npc, memory, saveWorld, props: new Set(), warnings: [...memoryWarnings], lastExport: null };
    // A new world's clock starts at 0, so a shot here could share a `releasedAt` with one from
    // the last world: forget which shots were recorded, or the first one would be skipped.
    lastRecordedShotAt = null;
    pendingShot = null;
    // Unsaved edits from last time come back, but only on the exact version they were made on.
    const draft = doc.policy.canEdit && draftFits(saved?.draft, layerIds(doc)) ? saved?.draft : undefined;
    if (draft) next.edits.restore(draft.ops);
    if (!(await mount(next, draft ? withEdits(doc, next.edits.ops) : doc, mergeState(doc.initialState, saved?.state)))) return;
    // The §10 save's scores are the authoritative ones: they override the local save's, so a
    // restored world shows the high score and plays from the save.
    if (Object.keys(restoredScores).length > 0) {
      applyScores(restoredScores);
      renderGame();
    }
    $('empty').hidden = true;
    $('refused').hidden = true;
    applyControls();
    setHint();
    syncButtons();
    renderInfo();
    document.title = `${world.manifest.title} — WGIF Player`;
    if (next.edits.dirty) notify(`Your ${next.edits.ops.length} unsaved edit${next.edits.ops.length === 1 ? ' is' : 's are'} back. Export to keep them in a file.`);
  } catch (e) {
    if (request !== openRequest) return; // a newer open took over; this one has nothing left to say
    const err = e as WorldOpenError;
    showError(`${name}: ${err.message}`, err.details ?? []);
    if (err.preview) showRefused(name, err);
  }
}

/** A world this player cannot run still shows its preview, and says what is missing. */
function showRefused(name: string, err: WorldOpenError): void {
  // Shown even when another world is already open: the refused world's own preview and what it
  // is missing are what the visitor asked to see. The open world stays loaded underneath.
  if (!err.preview) return;
  const underneath = !!viewer?.runtime;
  if (underneath) {
    if (document.pointerLockElement) document.exitPointerLock();
    controls.setEnabled(false);
    driveControls.setEnabled(false);
    // With the controls off a running Shootout could only lose time behind the overlay.
    if (viewer?.runtime?.shootout?.running) {
      viewer.runtime.stopShootout();
      syncButtons();
    }
  }
  $('refused-back').hidden = !underneath;
  const img = $<HTMLImageElement>('refused-preview');
  // Its own URL: the open world's preview in the sidebar keeps the one it is using.
  if (refusedUrl) URL.revokeObjectURL(refusedUrl);
  refusedUrl = URL.createObjectURL(new Blob([err.preview.bytes as Uint8Array<ArrayBuffer>], { type: err.preview.mediaType }));
  img.src = refusedUrl;
  img.hidden = false;
  $('refused-title').textContent = `${name} needs a newer player`;
  $('refused-detail').textContent = `${err.message}: ${err.details.map((d) => d.replace(/^requires: /, '')).join(', ')}. This is its preview.`;
  $('empty').hidden = true;
  $('refused').hidden = false;
}

$('refused-back').addEventListener('click', () => {
  $('refused').hidden = true;
  if (viewer?.runtime) applyControls();
});

async function openFile(file: File): Promise<void> {
  await openBytes(new Uint8Array(await file.arrayBuffer()), file.name);
}

// ---- playing ----------------------------------------------------------------------------------

function startShootout(): void {
  const rt = viewer?.runtime;
  if (!rt?.shootout) return;
  sfx.unlock();
  hud.hideResult();
  if (editing) setEditing(false);
  setMode('walk');
  rt.startShootout();
  // The rebounder waits under the hoop the shooter now faces: in view, and close to the misses.
  if (rt.shootoutTarget && session?.npc) session.npc.standBy(reboundSpot(rt.shootoutTarget, rt.player.feet));
  // Space must reach the game, not re-press the focused ▶ Shootout / ■ Stop button.
  playBtn.blur();
  syncButtons();
}

function resetBall(): void {
  const rt = viewer?.runtime;
  const ball = rt?.shootout?.def.ball ?? rt?.objects.keys().next().value;
  if (rt && ball && !rt.shootout?.running) rt.resetObject(ball);
}

const frameTimes: number[] = [];
let frames = 0;
let lastPhase = '';

function onFrame(rt: WorldRuntime, events: RuntimeEvent[], dt: number): void {
  hud.frame(rt, viewer?.mode ?? 'orbit', { touch: controls.touch, editing });
  for (const e of events) onEvent(rt, e);
  // A shot is recorded into the memory once its outcome is known. A make is known the moment the
  // ball goes through the rim (`scored`); a miss is known when the shot resolves without scoring
  // (`done`), or when the shot is cleared without scoring — the runtime clears a shot when the
  // ball is picked up, placed or reset, so a miss the NPC fetches is caught here, not by `done`
  // (a carried ball skips the runtime's resolve step). The in-flight shot's origin is remembered
  // because the clear also drops it. `releasedAt` keeps a recorded shot from being counted twice.
  if (session?.memory) {
    const ballId = rt.shootout?.def.ball ?? rt.objects.keys().next().value;
    const ball = ballId ? rt.objects.get(ballId) : undefined;
    const shot = ballId ? rt.shotState(ballId) : null;
    const mem = session.memory;
    if (shot && shot.releasedAt !== lastRecordedShotAt) {
      if (shot.scored) {
        lastRecordedShotAt = shot.releasedAt;
        pendingShot = null;
        mem.recordShot('make', shot.from, null);
      } else if (shot.done) {
        lastRecordedShotAt = shot.releasedAt;
        pendingShot = null;
        mem.recordShot('miss', shot.from, ball ? [...ball.body.pos] : null);
      } else {
        // In flight. If a previous shot was superseded by this one without scoring, it missed.
        if (pendingShot && pendingShot.releasedAt !== shot.releasedAt) {
          lastRecordedShotAt = pendingShot.releasedAt;
          mem.recordShot('miss', pendingShot.from, null);
        }
        pendingShot = { releasedAt: shot.releasedAt, from: shot.from };
      }
    } else if (!shot && pendingShot && pendingShot.releasedAt !== lastRecordedShotAt) {
      // Cleared (picked up, placed, or reset) without scoring: a miss, where the ball is now.
      lastRecordedShotAt = pendingShot.releasedAt;
      const from = pendingShot.from;
      pendingShot = null;
      mem.recordShot('miss', from, ball ? [...ball.body.pos] : null);
    }
  }
  const phase = rt.shootout?.phase ?? '';
  if (phase !== lastPhase) {
    lastPhase = phase;
    syncButtons();
  }
  if (perfBox && viewer) {
    frameTimes.push(dt * 1000);
    if (frameTimes.length > 120) frameTimes.shift();
    if (++frames % 30 === 0) {
      const sorted = [...frameTimes].sort((a, b) => a - b);
      const s = viewer.stats();
      perfBox.hidden = false;
      perfBox.textContent = [
        `draw calls ${s.calls} · triangles ${s.triangles}`,
        `static meshes ${s.merged.before} → ${s.merged.after} (merged)`,
        `frame p50 ${sorted[Math.floor(sorted.length * 0.5)]?.toFixed(1)} ms · p95 ${sorted[Math.floor(sorted.length * 0.95)]?.toFixed(1)} ms`,
        `frames drawn ${s.frames} (none while nothing changes)`,
        `quality ${s.level} · ${s.pixelRatio.toFixed(2)}x · shadows ${s.shadows ? 'on' : 'off'}`,
      ].join('\n');
    }
  }
}

function onEvent(rt: WorldRuntime, e: RuntimeEvent): void {
  if (e.type === 'bounce') sfx.bounce(e.speed, session?.props.has(e.surface) ?? false);
  else if (e.type === 'grab') sfx.grab();
  else if (e.type === 'score') {
    const node = session?.doc.interactions.objects.find((o) => o.id === e.trigger)?.node;
    if (node) viewer?.flash(node);
    if (e.swish) sfx.swish();
    sfx.score();
    hud.banner(e.counted ? `+${e.points}${e.swish ? ' Swish!' : e.three ? ' From downtown!' : ''}` : e.swish ? 'Swish!' : 'Bucket!');
  } else if (e.type === 'state') {
    session?.saver.schedule(rt.snapshot());
    // The memory's scores follow the game state (high score, plays), so the §10 save stays current.
    if (session?.memory) session.memory.setScores(flattenScores(rt.snapshot()));
    renderGame();
  } else if (e.type === 'shootout') {
    const s = e.signal;
    if (s.kind === 'countdown') {
      hud.banner(String(s.seconds), 800);
      sfx.beep();
    } else if (s.kind === 'go') {
      hud.banner('GO!', 700);
      sfx.beep(true);
    } else if (s.kind === 'second' && s.timeLeft <= 5) {
      sfx.beep();
    } else if (s.kind === 'buzzer') {
      hud.banner('TIME!', 1200);
      sfx.buzzer();
    } else if (s.kind === 'over') {
      hud.showResult(s.result);
      // The game is over and the scores are final: a checkpoint save, so a close now keeps them.
      if (session?.memory) session.memory.setScores(flattenScores(rt.snapshot()));
      void saveMemory(session);
      if (document.pointerLockElement) document.exitPointerLock();
    }
  }
}

// ---- editing and export -----------------------------------------------------------------------

const layerIds = (doc: WorldDocument): string[] => doc.layers.map((l) => l.id);
/** Edits are stored to the millimetre, so exported files stay readable. */
const mm = (v: Vec3): Vec3 => [Math.round(v[0] * 1000) / 1000, Math.round(v[1] * 1000) / 1000, Math.round(v[2] * 1000) / 1000];

/** Keeps the unsaved edits on the device, next to the high score, until they are exported. */
function saveDraft(): void {
  const rt = viewer?.runtime;
  if (session && rt) session.saver.setDraft(rt.snapshot(), layerIds(session.doc), session.edits.ops);
}

function setEditing(on: boolean): void {
  const rt = viewer?.runtime;
  if (!viewer || !rt || !session?.doc.policy.canEdit) return;
  editing = on;
  if (on) {
    rt.stopShootout();
    hud.hideResult();
    if (viewer.mode !== 'walk') setMode('walk');
    $('ed-note').textContent = session.doc.policy.via === 'layer' ? 'Look at a spot and choose. Your changes are saved as a layer; the original stays untouched.' : 'Look at a spot and choose. Your changes go into the copy you export.';
  }
  rt.agentsEnabled = !on;
  viewer.setMarkers(on);
  setLayout();
  syncButtons();
}

/** Where an edit lands: the surface the player is looking at, or just ahead of their feet. */
function editTarget(lift: number): Vec3 | null {
  const rt = viewer?.runtime;
  if (!viewer || !rt) return null;
  const hit = viewer.aimPoint();
  if (hit) return mm([hit.point[0] + hit.normal[0] * lift, hit.point[1] + hit.normal[1] * lift, hit.point[2] + hit.normal[2] * lift]);
  const f = rt.player.forward, feet = rt.player.feet;
  const flat = Math.hypot(f[0], f[2]) || 1;
  return mm([feet[0] + (f[0] / flat) * 1.5, feet[1] + lift, feet[2] + (f[2] / flat) * 1.5]);
}

/** Rebuilds the scene from the document plus the unsaved edits. Needed when things are added or taken away. */
async function rebuild(): Promise<void> {
  const rt = viewer?.runtime;
  if (!session || !rt) return;
  // Two quick edits rebuild twice; only the newer rebuild finishes (see loadTicket).
  if (!(await mount(session, withEdits(session.doc, session.edits.ops), rt.snapshot(), true))) return;
  viewer?.setMarkers(editing);
  syncButtons();
  renderGame();
}

$('ed-ball').addEventListener('click', () => {
  const rt = viewer?.runtime;
  const id = rt?.shootout?.def.ball ?? rt?.objects.keys().next().value;
  const ball = id ? rt?.objects.get(id) : undefined;
  const at = ball ? editTarget(ball.params.radius + 0.005) : null;
  if (!rt || !session || !id || !at) return;
  session.edits.push({ op: 'move', id, position: at });
  rt.setObjectSpawn(id, at);
  saveDraft();
  syncButtons();
});

$('ed-block').addEventListener('click', () => {
  const at = editTarget(0.3);
  if (!session || !at) return;
  session.edits.push({ op: 'add', id: session.edits.nextId(session.doc.ids), primitive: 'box', position: at, size: [0.6, 0.6, 0.6], color: '#8b5cf6' });
  void rebuild().then(saveDraft);
});

$('ed-spawn').addEventListener('click', () => {
  const rt = viewer?.runtime;
  if (!rt || !session) return;
  const e = rt.player.eye, f = rt.player.forward;
  const eye = mm(e), lookAt = mm([e[0] + f[0] * 5, e[1] + f[1] * 5, e[2] + f[2] * 5]);
  session.edits.push({ op: 'spawn', position: eye, lookAt });
  rt.setPlayerSpawn(eye, lookAt);
  saveDraft();
  syncButtons();
  notify('Visitors will start here, looking this way.');
});

for (const id of ['ed-duration', 'ed-points']) {
  $(id).addEventListener('change', () => {
    const rt = viewer?.runtime;
    const game = rt?.shootout;
    if (!rt || !game || !session) return;
    const rules = sanitizeRules({ durationSec: Number($<HTMLInputElement>('ed-duration').value), pointsPerBasket: Number($<HTMLInputElement>('ed-points').value) }, game.rules);
    // Only what actually changed, so the history note says what was edited.
    const changed: Partial<typeof rules> = {};
    if (rules.durationSec !== game.rules.durationSec) changed.durationSec = rules.durationSec;
    if (rules.pointsPerBasket !== game.rules.pointsPerBasket) changed.pointsPerBasket = rules.pointsPerBasket;
    if (Object.keys(changed).length === 0) return;
    session.edits.push({ op: 'rules', minigame: game.id, rules: changed });
    rt.setRules(rules);
    saveDraft();
    $<HTMLInputElement>('ed-duration').value = String(rules.durationSec);
    $<HTMLInputElement>('ed-points').value = String(rules.pointsPerBasket);
    syncButtons();
    renderGame();
  });
}

$('ed-undo').addEventListener('click', () => {
  if (!session?.edits.canUndo) return;
  session.edits.undo();
  void rebuild().then(saveDraft);
});

$('ed-discard').addEventListener('click', () => {
  if (!session?.edits.dirty || !confirm('Throw away all edits that have not been exported?')) return;
  session.edits.clear();
  void rebuild().then(saveDraft);
});

$('export').addEventListener('click', async () => {
  const rt = viewer?.runtime;
  if (!session || !rt) return;
  try {
    const by = byInput.value.trim();
    try {
      localStorage.setItem('wgif.author', by);
    } catch {
      // private mode
    }
    const state = session.doc.policy.via === 'base' ? rt.snapshot() : null;
    const ops = session.doc.policy.via === 'layer' ? session.edits.ops.filter(isLayerOp) : session.edits.ops;
    const result = await exportWorld(session.doc, { ops, state, by, preview: session.doc.policy.via === 'base' ? renderPreview() : null });
    download(result.bytes, result.fileName, WGIF_MEDIA_TYPE);
    session.lastExport = result;
    renderInfo();
    const shown = result.preview === 'refreshed' ? ' Its preview image shows your edit.' : '';
    notify(`Exported ${result.fileName} (${formatBytes(result.bytes.byteLength)}). ${result.kind === 'layer' ? 'Your changes are a new layer; the original world inside is untouched.' : 'It carries your changes and the history of this edit.'}${shown}`);
  } catch (e) {
    showError((e as Error).message);
  }
});

$('share-wgif').addEventListener('click', () => {
  const last = session?.lastExport;
  if (last) void shareOrDownload(exportFile(last), last.bytes, WGIF_MEDIA_TYPE);
});

$('save-image').addEventListener('click', () => {
  if (!session) return;
  const png = snapshotPng(1024, 614);
  if (!png) {
    showError('Could not draw a picture of this world.');
    return;
  }
  const name = imageNameFor(session.lastExport?.fileName ?? `${slug(session.doc.world.manifest.title)}.wgif`);
  void shareOrDownload(new File([png as Uint8Array<ArrayBuffer>], name, { type: 'image/png' }), png, 'image/png');
});

$('reopen').addEventListener('click', () => {
  const last = session?.lastExport;
  if (last) void openBytes(last.bytes, last.fileName);
});

$('forget').addEventListener('click', async () => {
  if (!session || !confirm('Erase the high score and saved ball position for this world on this device?')) return;
  await session.saver.clear();
  // The §10 save goes too: the slot is deleted and the memory starts fresh.
  if (session.saveWorld) {
    const store = await saveStorePromise;
    await store.delete(session.saveWorld.hash, DEFAULT_SLOT).catch(() => undefined);
  }
  session.memory?.reset();
  session.edits.clear();
  viewer?.runtime?.stopShootout();
  if (!(await mount(session, session.doc, session.doc.initialState))) return;
  syncButtons();
  renderGame();
  notify('Progress for this world was reset.');
});

// ---- the §10 save, shared as a file ---------------------------------------------------------------
// Export: the current memory, scores and player progress as a `.wgif-save` file (data only, never
// code), under the §10 filename. The local slot is updated too, so the exported file and the
// saved copy agree.
$('export-save').addEventListener('click', async () => {
  if (!session?.memory || !session.saveWorld) return;
  const exported = exportSave(session.memory, session.saveWorld, session.doc.world.manifest.title);
  try {
    const store = await saveStorePromise;
    await store.put(session.saveWorld.hash, DEFAULT_SLOT, exported.json);
  } catch (e) {
    console.warn('WGIF Player: the exported save could not be stored locally', e);
  }
  await shareOrDownload(new File([exported.bytes as Uint8Array<ArrayBuffer>], exported.fileName, { type: 'application/json' }), exported.bytes, 'application/json');
  notify(`Exported ${exported.fileName}. Share it to give someone your evolved copy.`);
});

// Import: a `.wgif-save` file picked from the device. The bytes are validated (byte cap, then the
// envelope, then the full document) before anything is stored or applied; a rejected file changes
// nothing. A save that matches this world replaces the local slot and restores into the game.
$('import-save').addEventListener('click', () => {
  if (!session?.memory || !session.saveWorld) return;
  $<HTMLInputElement>('import-save-file').click();
});

$('import-save-file').addEventListener('change', async () => {
  const input = $<HTMLInputElement>('import-save-file');
  const file = input.files?.[0];
  input.value = '';
  if (!file || !session?.memory || !session.saveWorld) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const imported = importSave(bytes, session.saveWorld.hash);
  if (!imported.ok) {
    showError(`That save could not be imported: ${imported.reason}. Nothing was changed.`);
    return;
  }
  const restored = session.memory.onOpen(imported.json, session.saveWorld);
  if (!restored.ok) {
    showError(`That save could not be used: ${restored.reason}. Nothing was changed.`);
    return;
  }
  try {
    const store = await saveStorePromise;
    await store.put(session.saveWorld.hash, DEFAULT_SLOT, imported.json);
  } catch (e) {
    console.warn('WGIF Player: the imported save could not be stored locally', e);
    notify(`Imported ${file.name}, but it could not be stored on this device — it will be saved again when something changes.`);
    return;
  }
  if (Object.keys(restored.scores).length > 0) {
    applyScores(restored.scores);
    renderGame();
  }
  notify(`Imported ${file.name}. This copy now plays from the shared save.`);
});

// ---- files in and out ----------------------------------------------------------------------------

function download(bytes: Uint8Array, fileName: string, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  Object.assign(document.createElement('a'), { href: url, download: fileName }).click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const exportFile = (r: ExportResult): File => new File([r.bytes as Uint8Array<ArrayBuffer>], r.fileName, { type: WGIF_MEDIA_TYPE });

function canShareFile(file: File): boolean {
  try {
    return typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

/** The share sheet (iPhone: Save to Files / Save Image / AirDrop) when the browser has one for this file; otherwise a download. */
async function shareOrDownload(file: File, bytes: Uint8Array, type: string): Promise<void> {
  if (canShareFile(file)) {
    try {
      // Called straight from the click (no await before it), so the browser still sees the tap.
      await navigator.share({ files: [file], title: file.name });
      return;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
    }
  }
  download(bytes, file.name, type);
}

/** The open world drawn from its overview, as PNG bytes. Synchronous, so a share can follow inside the tap. */
function snapshotPng(width: number, height: number): Uint8Array | null {
  const canvas = viewer?.snapshot(width, height);
  if (!canvas) return null;
  const url = canvas.toDataURL('image/png');
  const comma = url.indexOf(',');
  if (!url.startsWith('data:image/png') || comma < 0) return null;
  const bin = atob(url.slice(comma + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A preview for an export: the biggest of a few sizes that keeps the SPEC §4 limits (≤ 512 px, ≤ 256 KiB). */
function renderPreview(): Uint8Array | null {
  for (const [w, h] of [[480, 288], [400, 240], [320, 192]] as const) {
    const png = snapshotPng(w, h);
    if (!png) return null;
    if (previewFits(png)) return png;
  }
  return null;
}

/** `?src=<https url>`: open a hosted .wgif, so a plain link can open a world in the player. */
async function openRemote(url: URL): Promise<void> {
  const name = nameFromUrl(url);
  try {
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let bytes: Uint8Array;
    try {
      bytes = await readCapped(res, MAX_REMOTE_BYTES);
    } catch (e) {
      if (!(e instanceof TooLargeError)) throw e;
      throw new Error(`it is ${e.declared ? `${formatBytes(e.bytes)}, ` : ''}more than the ${formatBytes(MAX_REMOTE_BYTES)} this player fetches`, { cause: e });
    }
    await openBytes(bytes, name);
  } catch (e) {
    showError(`Could not fetch ${name}: ${(e as Error).message}. The host must allow downloads from other sites (CORS).`);
  }
}

/** A .wgif shared to the installed app (Android share sheet) was parked by the service worker. */
async function openShared(): Promise<void> {
  try {
    const cache = await caches.open(SHARE_CACHE);
    const key = new URL(SHARE_KEY, document.baseURI).href;
    const hit = await cache.match(key);
    if (!hit) {
      showError('The shared file did not arrive. Try “Open .wgif” instead.');
      return;
    }
    const name = decodeURIComponent(hit.headers.get('X-WGIF-Name') ?? 'shared.wgif');
    const bytes = new Uint8Array(await hit.arrayBuffer());
    await cache.delete(key); // the player's own hand-off copy, not the person's file
    await openBytes(bytes, name);
  } catch (e) {
    showError(`Could not open the shared file: ${(e as Error).message}`);
  }
}

// ---- wiring -----------------------------------------------------------------------------------

fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f && isImageFile(f)) openCreator(f);
  else if (f) void openFile(f);
  fileInput.value = '';
});

modeBtn.addEventListener('click', () => setMode(viewer?.mode === 'orbit' ? 'walk' : 'orbit'));
driveBtn.addEventListener('click', () => {
  toggleDrive();
  // Keys drive the car, not the button: Space or Enter on a focused button would click it again.
  driveBtn.blur();
});
playBtn.addEventListener('click', () => {
  const rt = viewer?.runtime;
  if (rt?.shootout?.running) {
    rt.stopShootout();
    syncButtons();
  } else {
    startShootout();
  }
});
$('again').addEventListener('click', startShootout);
$('result-close').addEventListener('click', () => hud.hideResult());
editBtn.addEventListener('click', () => setEditing(!editing));
$('ballreset').addEventListener('click', resetBall);

const paintMute = (): void => {
  muteBtn.textContent = sfx.muted ? '🔇' : '🔊';
  muteBtn.setAttribute('aria-pressed', String(sfx.muted));
};
muteBtn.addEventListener('click', () => {
  sfx.setMuted(!sfx.muted);
  paintMute();
});
paintMute();

window.addEventListener('keydown', (e) => {
  const el = e.target as HTMLElement | null;
  const typingInto = el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || el?.tagName === 'SELECT' || !!el?.isContentEditable;
  if (e.repeat || typingInto || e.ctrlKey || e.metaKey || e.altKey) return;
  // F (or Enter, in a world with no Shootout) gets into the car and back out.
  if (viewer?.canDrive && !editing && (e.code === 'KeyF' || (e.code === 'Enter' && el?.tagName !== 'BUTTON' && !viewer.runtime?.shootout))) {
    e.preventDefault();
    toggleDrive();
    return;
  }
  if (e.code === 'Enter' && el?.tagName !== 'BUTTON' && viewer?.runtime?.shootout && !viewer.runtime.shootout.running) startShootout();
});

let dragDepth = 0;
const drop = $('drop');
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  drop.hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) drop.hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  drop.hidden = true;
  const f = e.dataTransfer?.files?.[0];
  if (f && isImageFile(f)) openCreator(f);
  else if (f) void openFile(f);
});
$('create').addEventListener('click', () => openCreator());
$('create-empty').addEventListener('click', () => openCreator());

// Saves are written a moment after a change; make sure the last one lands before the page goes away.
const flush = (): void => {
  void session?.saver.flush();
  void saveMemory(session);
};
window.addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flush();
});

try {
  byInput.value = localStorage.getItem('wgif.author') ?? '';
} catch {
  // private mode
}

// A .wgif opened with the installed app (desktop Chrome/Edge "Open with", via manifest file_handlers).
interface LaunchParams { files?: { getFile(): Promise<File> }[] }
const launchQueue = (window as unknown as { launchQueue?: { setConsumer(consumer: (params: LaunchParams) => void): void } }).launchQueue;
launchQueue?.setConsumer((params) => {
  const handle = params.files?.[0];
  if (handle) void handle.getFile().then(openFile, (e: unknown) => showError(`Could not read the file: ${(e as Error).message}`));
});

{
  const params = new URLSearchParams(location.search);
  const src = readSrcParam(location.search, location.href);
  if (src && 'error' in src) showError(src.error);
  else if (src) void openRemote(src.url);
  else if (params.get('shared') === '1' && 'caches' in window) void openShared();
  else if (params.get('shared') === 'none') showError('Nothing that looks like a .wgif was shared. Try “Open .wgif” instead.');
}

// Hooks for automated smoke tests.
Object.assign(window as unknown as Record<string, unknown>, {
  wgifOpenBytes: openBytes,
  wgifPlayer: {
    get viewer() { return viewer; },
    get runtime() { return viewer?.runtime ?? null; },
    get session() { return session; },
    get music() { return music; },
    get creator() { return creatorApi; },
    setMode,
    setEditing,
    toggleDrive,
    startShootout,
  },
});
