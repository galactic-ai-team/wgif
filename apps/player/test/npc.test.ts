import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { packWgif, unpackWgif } from '@wgif/format';
import { createNpcHookFromModel, loadModelFromWorld, type NpcAction, type NpcModel } from '@wgif/ai';
import { describe, expect, it } from 'vitest';
import { cellCenter } from '@wgif/ai';
import { RebounderAgent, createRebounder, rebounderGeometry } from '../src/ai.js';
import { DEFAULT_SLOT, createMemoryApi, memorySaveStore, type SaveWorld } from '../src/memory.js';
import { BallReturnAgent } from '../src/sim/agents.js';
import { GRAVITY } from '../src/sim/ball.js';
import { MAX_SHOT_SPEED, MIN_SHOT_SPEED, type RuntimeEvent, type WorldRuntime } from '../src/sim/runtime.js';
import type { Vec3 } from '../src/sim/vec.js';
import { courtBytes, open } from './helpers.js';
import { courtVariant } from './worlds.js';

const HOME: Vec3 = [12.425, 3.05, 0];
const FREE_THROW: Vec3 = [8.2, 1.7, 0];

function aim(runtime: WorldRuntime, eye: Vec3, rim: Vec3, tweak = 1): number {
  runtime.player.spawn(eye, rim);
  const o = runtime.releasePoint(), v = runtime.launchVelocity(1);
  const flat = Math.hypot(v[0], v[2]);
  const tan = v[1] / flat, cos = flat / Math.hypot(flat, v[1]);
  const d = Math.hypot(rim[0] - o[0], rim[2] - o[2]), h = rim[1] - o[1];
  return (Math.sqrt((GRAVITY * d * d) / (2 * cos * cos * (d * tan - h))) * tweak - MIN_SHOT_SPEED) / (MAX_SHOT_SPEED - MIN_SHOT_SPEED);
}

/** The court with only the NPC to bring the ball back (no built-in ball return). */
async function courtWithNpc() {
  const opened = await open();
  const npc = await createRebounder(opened.doc.world);
  if (!npc) throw new Error('the court has no rebounder');
  opened.runtime.setAgent('ball-return');
  opened.runtime.setAgent(npc);
  return { ...opened, npc };
}

/** The live mount() wiring: the NPC first, then the 7s safety net. */
async function courtLive() {
  const opened = await open();
  const npc = await createRebounder(opened.doc.world);
  if (!npc) throw new Error('the court has no rebounder');
  opened.runtime.setAgent(npc);
  opened.runtime.setAgent(new BallReturnAgent(7));
  return { ...opened, npc };
}

/** The court with the ONNX model listed first and its bytes corrupt, so only the rules fallback can run. */
async function brokenOnnxFirstCourt(): Promise<Uint8Array> {
  const world = await unpackWgif(courtBytes());
  world.manifest.models = [...(world.manifest.models ?? [])].reverse();
  return packWgif(world.manifest, {
    ...world.files,
    'models/rebounder-mlp.onnx': new Uint8Array(100),
  });
}

/** One 60 fps frame: two fixed ticks, then let the model's pending step land, as in the browser. */
async function frame(runtime: WorldRuntime, npc: RebounderAgent): Promise<RuntimeEvent[]> {
  runtime.step();
  runtime.step();
  await npc.settled();
  return runtime.drain();
}

/** Plays frames until the player holds the ball again. Returns the simulated seconds it took and the model states seen. */
async function untilReturned(runtime: WorldRuntime, npc: RebounderAgent, limitSec = 15): Promise<{ seconds: number; states: string[]; events: RuntimeEvent[] }> {
  const t0 = runtime.time, states: string[] = [], events: RuntimeEvent[] = [];
  while (runtime.time - t0 < limitSec) {
    events.push(...(await frame(runtime, npc)));
    if (states.at(-1) !== npc.state) states.push(npc.state);
    if (runtime.held) break;
  }
  return { seconds: runtime.time - t0, states, events };
}

async function tipOff(runtime: WorldRuntime, npc: RebounderAgent): Promise<void> {
  runtime.startShootout();
  while (runtime.shootout?.phase !== 'playing') await frame(runtime, npc);
  expect(runtime.held).toBe('ball');
}

describe('rebounder NPC (the court model through @wgif/ai)', () => {
  it('reads its geometry from the rules model, and a learned home overrides the declared one', async () => {
    const opened = await open();
    const world = opened.doc.world;
    const geo = rebounderGeometry(world);
    expect(geo.home).toEqual([0, 0, 6]);
    expect(geo.pickupRadius).toBe(0.45);
    expect(geo.bounds).toEqual({ min: [-17, 0, -10], max: [17, 0, 10] });
    const declared = await createRebounder(world);
    if (!declared) throw new Error('the court has no rebounder');
    expect(declared.body.position).toEqual([0, 0, 6]);
    // A learned home (from the memory) moves where the NPC waits, not how the model thinks.
    const learned = await createRebounder(world, { home: [-6, 0, -4] });
    if (!learned) throw new Error('the court has no rebounder');
    expect(learned.body.position).toEqual([-6, 0, -4]);
  });

  it('loads the rules model at its declared rate', async () => {
    const { npc } = await courtWithNpc();
    expect(npc.info).toMatchObject({ runtime: 'rules', usedFallback: false, tickHz: 10 });
    expect(npc.body.position).toEqual([0, 0, 6]);
  });

  it('fetches a made shot and passes it back within a few seconds', async () => {
    const { runtime, npc } = await courtWithNpc();
    await tipOff(runtime, npc);
    runtime.shoot(aim(runtime, FREE_THROW, HOME));
    const { seconds, states, events } = await untilReturned(runtime, npc);
    expect(events.filter((e) => e.type === 'score')).toHaveLength(1);
    expect(runtime.held).toBe('ball');
    expect(states).toEqual(expect.arrayContaining(['chase', 'pickup', 'carry', 'pass']));
    // It goes for the ball once, rather than stalling until a fallback hands it over.
    expect(states.filter((s) => s === 'chase')).toHaveLength(1);
    expect(seconds).toBeLessThan(6);
    expect(events.filter((e) => e.type === 'grab').map((e) => (e as Extract<RuntimeEvent, { type: 'grab' }>).by)).toEqual(['agent']);
  });

  it('fetches a miss too, from wherever it ends up', async () => {
    const { runtime, npc } = await courtWithNpc();
    await tipOff(runtime, npc);
    runtime.shoot(aim(runtime, [9, 1.7, -4], HOME, 0.85));
    const { seconds, events } = await untilReturned(runtime, npc);
    expect(events.filter((e) => e.type === 'score')).toHaveLength(0);
    expect(runtime.held).toBe('ball');
    expect(seconds).toBeLessThan(8);
  });

  it('keeps a Shootout going: several shots, each one returned', async () => {
    const { runtime, npc } = await courtWithNpc();
    await tipOff(runtime, npc);
    let made = 0;
    for (const [eye, tweak] of [[FREE_THROW, 1], [[6, 1.7, 2], 1], [FREE_THROW, 0.92], [[9.5, 1.7, -2.5], 1]] as const) {
      runtime.shoot(aim(runtime, [...eye] as Vec3, HOME, tweak));
      const { events } = await untilReturned(runtime, npc);
      made += events.filter((e) => e.type === 'score').length;
      expect(runtime.held).toBe('ball');
    }
    expect(runtime.shootout).toMatchObject({ phase: 'playing', attempts: 4 });
    expect(runtime.shootout?.makes).toBe(made);
    expect(made).toBeGreaterThanOrEqual(3);
  });

  it('leaves the ball at the feet of a player who cannot take it, and does not chase it again', async () => {
    const { runtime, npc } = await courtWithNpc();
    runtime.player.spawn(FREE_THROW, HOME);
    const ball = runtime.objects.get('ball')!;
    ball.body.pos[0] = 11; ball.body.pos[1] = 0.12; ball.body.pos[2] = 3; // loose, out on the court
    ball.body.resting = false;
    runtime.playerEnabled = false; // orbiting: nobody to pass to
    for (let i = 0; i < 60 * 8; i++) await frame(runtime, npc);
    expect(runtime.held).toBeNull();
    // Delivered near the player and left there, not carried around or fetched again and again.
    expect(Math.hypot(ball.body.pos[0] - runtime.player.feet[0], ball.body.pos[2] - runtime.player.feet[2])).toBeLessThan(2.2);
    expect(npc.state).toBe('idle');
    runtime.playerEnabled = true;
    expect(runtime.grab()).toBe(true);
  });

  it('stands still when its model fails, and the built-in ball return takes over', async () => {
    const { doc, runtime } = await open();
    let calls = 0;
    const broken: NpcModel = {
      id: 'broken',
      runtime: 'rules',
      state: 'idle',
      descriptor: {} as NpcModel['descriptor'],
      reset() {},
      async update(): Promise<NpcAction> {
        if (++calls > 2) throw new Error('model exploded');
        return { state: 'chase', velocity: [1, 0, 0], passBall: false, holdingBall: false, target: null };
      },
    };
    const npc = new RebounderAgent(createNpcHookFromModel(broken, 10), [0, 0, 6]);
    runtime.setAgent(npc);
    runtime.setAgent(new BallReturnAgent(1));
    expect(doc.world.manifest.id).toBeTruthy();
    await tipOff(runtime, npc);
    for (let i = 0; i < 30; i++) await frame(runtime, npc);
    expect(npc.failed?.message).toBe('model exploded');
    const at = [...npc.body.position];
    runtime.player.spawn(FREE_THROW, HOME);
    runtime.shoot(0.05);
    const { seconds } = await untilReturned(runtime, npc);
    expect(npc.body.position).toEqual(at);
    expect(runtime.held).toBe('ball');
    expect(seconds).toBeLessThan(5);
  });

  it('asks the model at its own rate, not on every simulation tick', async () => {
    const { runtime, npc } = await courtWithNpc();
    const hook = (npc as unknown as { hook: { tick: (...a: unknown[]) => unknown } }).hook;
    const original = hook.tick.bind(hook);
    let calls = 0;
    hook.tick = (...args: unknown[]) => {
      calls++;
      return original(...args);
    };
    for (let i = 0; i < 60; i++) await frame(runtime, npc); // one simulated second
    expect(calls).toBeGreaterThanOrEqual(9);
    expect(calls).toBeLessThanOrEqual(11);
  });

  it('never steps the model faster than its declared rate (SPEC §6), at 10 Hz and at a rate that does not divide the tick', async () => {
    for (const tickHz of [10, 7]) {
      const opened = await open();
      const { runtime } = opened;
      const loaded = await loadModelFromWorld(opened.doc.world, 'rebounder');
      const times: number[] = [];
      const inner = loaded.model;
      const model: NpcModel = {
        id: inner.id,
        runtime: inner.runtime,
        descriptor: inner.descriptor,
        get state() {
          return inner.state;
        },
        reset: () => inner.reset(),
        update: (obs, dt) => {
          times.push(runtime.time);
          return inner.update(obs, dt);
        },
      };
      const npc = new RebounderAgent(createNpcHookFromModel(model, tickHz), HOME);
      runtime.setAgent('ball-return');
      runtime.setAgent(npc);
      for (let i = 0; i < 600; i++) await frame(runtime, npc); // ten simulated seconds at 60 fps
      const gaps = times.slice(1).map((t, i) => t - times[i]!);
      // Before the fix a step every ~1.3 s was followed by another one 1/60 s later.
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1 / tickHz - 1e-9);
      expect(times.length).toBeLessThanOrEqual(Math.floor(runtime.time * tickHz) + 1);
      // ...and it is not starved either: one step per period, rounded up to whole ticks.
      expect(times.length).toBeGreaterThanOrEqual(Math.floor(runtime.time / (Math.ceil(120 / tickHz) / 120)) - 1);
    }
  });

  it('never steps the rooftop rebounder faster than its declared rate (SPEC §6)', async () => {
    // The rooftop rebounder is rules-only (no ONNX clone) at the same 10 Hz, and the adapter reads
    // hook.tickHz, so the same bound holds — but the model is different, so prove it on the
    // rooftop's model rather than assuming the court test covers it. The rooftop's own GLB cannot
    // be parsed in Node (its sky photo needs a browser image loader), so the test runs the
    // rooftop's rules file and descriptor on the court's scene, which parses here; the stepping
    // rate depends on the model, not the scene.
    const rooftopRules = new Uint8Array(readFileSync(fileURLToPath(new URL('../../../examples/worlds/models/rooftop-rebounder.rules.json', import.meta.url))));
    const world = await unpackWgif(courtBytes());
    world.manifest.models = [{
      id: 'rebounder-rules', path: 'models/rebounder.rules.json', runtime: 'rules', purpose: 'rebounder',
      version: '0.1.0', tickHz: 10, deterministic: true, seed: 7, license: 'CC-BY-4.0', sizeBytesMax: 65536,
    }];
    const bytes = await packWgif(world.manifest, { ...world.files, 'models/rebounder.rules.json': rooftopRules });
    const opened = await open(bytes);
    const { runtime } = opened;
    const loaded = await loadModelFromWorld(opened.doc.world, 'rebounder');
    expect(loaded.runtime).toBe('rules');
    expect(loaded.tickHz).toBe(10);
    const times: number[] = [];
    const inner = loaded.model;
    const model: NpcModel = {
      id: inner.id,
      runtime: inner.runtime,
      descriptor: inner.descriptor,
      get state() {
        return inner.state;
      },
      reset: () => inner.reset(),
      update: (obs, dt) => {
        times.push(runtime.time);
        return inner.update(obs, dt);
      },
    };
    // The rooftop rules twin's home (far corner from the rim), not the court's.
    const npc = new RebounderAgent(createNpcHookFromModel(model, 10), [-6, 0, 6]);
    runtime.setAgent('ball-return');
    runtime.setAgent(npc);
    for (let i = 0; i < 600; i++) await frame(runtime, npc); // ten simulated seconds at 60 fps
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1 / 10 - 1e-9);
    expect(times.length).toBeLessThanOrEqual(Math.floor(runtime.time * 10) + 1);
    expect(times.length).toBeGreaterThanOrEqual(Math.floor(runtime.time / (Math.ceil(120 / 10) / 120)) - 1);
  });

  it('plays the same rebound the same way every time', async () => {
    const play = async () => {
      const { runtime, npc } = await courtWithNpc();
      await tipOff(runtime, npc);
      runtime.shoot(aim(runtime, FREE_THROW, HOME, 0.97));
      const { seconds, states } = await untilReturned(runtime, npc);
      return { seconds, states, npc: [...npc.body.position], ball: [...runtime.objects.get('ball')!.body.pos] };
    };
    expect(await play()).toEqual(await play());
  });

  it('returns the ball through the NPC, not the safety net, with the live mount wiring', async () => {
    // The safety net fires 7s after the ball goes dead; if it ever beats the
    // NPC to a return, the NPC never reaches carry/pass and the return takes
    // ~7s. The NPC's worst standard fetch (a far miss) takes ~6.1s.
    for (const [label, shoot] of [
      ['made shot', (r: WorldRuntime) => r.shoot(aim(r, FREE_THROW, HOME))],
      ['far miss', (r: WorldRuntime) => r.shoot(aim(r, [9, 1.7, -4], HOME, 0.85))],
    ] as const) {
      const { runtime, npc } = await courtLive();
      await tipOff(runtime, npc);
      shoot(runtime);
      const { seconds, states } = await untilReturned(runtime, npc);
      expect(runtime.held, label).toBe('ball');
      expect(states, label).toEqual(expect.arrayContaining(['chase', 'pickup', 'carry', 'pass']));
      expect(seconds, label).toBeLessThan(7);
    }
  });

  it('falls back to rules through the adapter when the ONNX model cannot load', async () => {
    const bytes = await brokenOnnxFirstCourt();
    const check = await unpackWgif(bytes);
    expect(check.report.errors).toEqual([]);
    expect(check.manifest.models?.[0]?.id).toBe('rebounder-mlp');
    const opened = await open(bytes);
    const npc = await createRebounder(opened.doc.world);
    expect(npc).not.toBeNull();
    expect(npc!.info).toMatchObject({ runtime: 'rules', usedFallback: true });
    opened.runtime.setAgent(npc!);
    opened.runtime.setAgent(new BallReturnAgent(7));
    await tipOff(opened.runtime, npc!);
    opened.runtime.shoot(aim(opened.runtime, FREE_THROW, HOME));
    const { seconds, states } = await untilReturned(opened.runtime, npc!);
    expect(opened.runtime.held).toBe('ball');
    expect(states).toEqual(expect.arrayContaining(['chase', 'pickup', 'carry', 'pass']));
    expect(seconds).toBeLessThan(7);
  });
});

describe('rebounder NPC on the ONNX model (opt-in, ?npc=onnx)', () => {
  /** The court with the ONNX clone driving the NPC (no built-in ball return). */
  async function courtWithNpcOnnx() {
    const opened = await open();
    const npc = await createRebounder(opened.doc.world, { preferOnnx: true });
    if (!npc) throw new Error('the court has no rebounder');
    opened.runtime.setAgent('ball-return');
    opened.runtime.setAgent(npc);
    return { ...opened, npc };
  }

  it('the court ONNX model passes the graph check, so it loads as onnx (not its rules fallback)', async () => {
    // 8221ec0 validates the graph and I/O against the descriptor before the JS MLP runs it.
    // The court model is the one file that must pass: if its graph were refused, the loader
    // would fall back to rules and this would read 'rules' with usedFallback true.
    const opened = await open();
    const loaded = await loadModelFromWorld(opened.doc.world, 'rebounder', { preferRuntime: 'onnx' });
    expect(loaded.runtime).toBe('onnx');
    expect(loaded.usedFallback).toBe(false);
    expect(loaded.model.descriptor.id).toBe('rebounder-mlp');
  });

  it('fetches a missed shot and passes it back on the ONNX model', async () => {
    const { runtime, npc } = await courtWithNpcOnnx();
    expect(npc.info.runtime).toBe('onnx');
    expect(npc.info.usedFallback).toBe(false);
    await tipOff(runtime, npc);
    runtime.shoot(aim(runtime, FREE_THROW, HOME, 0.97));
    const { seconds, states } = await untilReturned(runtime, npc);
    expect(runtime.held).toBe('ball');
    // The ONNX model has no separate 'pickup' state — it goes chase → carry
    // when the ball is within reach (the pickup decision), then passes.
    expect(states).toContain('chase');
    expect(states).toContain('carry');
    expect(states).toContain('pass');
    expect(seconds).toBeLessThan(7);
    expect(npc.info.runtime).toBe('onnx');
  });

  it('falls back to rules when the preferred ONNX file cannot load, and still fetches', async () => {
    const opened = await open(await courtVariant({ files: { 'models/rebounder-mlp.onnx': new Uint8Array(100) } }));
    const npc = await createRebounder(opened.doc.world, { preferOnnx: true });
    if (!npc) throw new Error('the court has no rebounder');
    expect(npc.info.runtime).toBe('rules');
    expect(npc.info.usedFallback).toBe(true);
    opened.runtime.setAgent('ball-return');
    opened.runtime.setAgent(npc);
    await tipOff(opened.runtime, npc);
    opened.runtime.shoot(aim(opened.runtime, FREE_THROW, HOME, 0.97));
    const { seconds, states } = await untilReturned(opened.runtime, npc);
    expect(opened.runtime.held).toBe('ball');
    expect(states).toContain('pass');
    expect(seconds).toBeLessThan(7);
  });

  it('swaps to rules mid-game when the ONNX model fails during evaluation, and still fetches', async () => {
    const { doc, runtime } = await open();
    // Loose ball, placed out on the court (no shot: the shot's bounce is not a reliable fetch setup).
    const ball = runtime.objects.get('ball')!;
    ball.body.pos[0] = 11; ball.body.pos[1] = 0.12; ball.body.pos[2] = 3;
    ball.body.resting = false;
    runtime.player.spawn(FREE_THROW, HOME);
    let calls = 0;
    const throwing: NpcModel = {
      id: 'throwing-onnx',
      runtime: 'onnx',
      state: 'idle',
      descriptor: {} as NpcModel['descriptor'],
      reset() {},
      async update(): Promise<NpcAction> {
        if (++calls > 2) throw new Error('onnx eval exploded');
        return { state: 'chase', velocity: [1, 0, 0], passBall: false, holdingBall: false, target: null };
      },
    };
    const hook = createNpcHookFromModel(throwing, 10, { runtime: 'onnx' }, {
      loadFallback: () => loadModelFromWorld(doc.world, 'rebounder', { preferRuntime: 'rules' }),
    });
    const npc = new RebounderAgent(hook, [0, 0, 6]);
    runtime.setAgent(npc);
    expect(npc.info.runtime).toBe('onnx');
    const { seconds, states } = await untilReturned(runtime, npc);
    expect(runtime.held).toBe('ball');
    expect(npc.failed).toBeNull();
    expect(npc.info.runtime).toBe('rules');
    expect(npc.info.usedFallback).toBe(true);
    expect(states).toContain('pickup');
    expect(states).toContain('carry');
    expect(states).toContain('pass');
    expect(seconds).toBeLessThan(7);
  });
});

describe('WGIF Memory wiring (SPEC §10): shots reach the memory, and a save round-trips', () => {
  /** The main.ts onFrame logic, in miniature: poll the ball's shot state until its outcome is known, then record it once. A shot the NPC picks up is cleared by the runtime, so the in-flight shot's origin is remembered and a clear without scoring counts as a miss. */
  async function playShot(runtime: WorldRuntime, npc: RebounderAgent, memory: ReturnType<typeof createMemoryApi>): Promise<'make' | 'miss'> {
    let recorded: 'make' | 'miss' | null = null;
    let lastAt: number | null = null;
    let pending: { releasedAt: number; from: Vec3 } | null = null;
    const t0 = runtime.time;
    while (runtime.time - t0 < 15) {
      await frame(runtime, npc);
      const ballId = runtime.shootout?.def.ball ?? runtime.objects.keys().next().value;
      const ball = ballId ? runtime.objects.get(ballId) : undefined;
      const shot = ballId ? runtime.shotState(ballId) : null;
      if (shot && shot.releasedAt !== lastAt) {
        if (shot.scored) {
          lastAt = shot.releasedAt;
          pending = null;
          recorded = 'make';
          memory.recordShot('make', shot.from, null);
          break;
        } else if (shot.done) {
          lastAt = shot.releasedAt;
          pending = null;
          recorded = 'miss';
          memory.recordShot('miss', shot.from, ball ? [...ball.body.pos] : null);
          break;
        } else {
          if (pending && pending.releasedAt !== shot.releasedAt) {
            lastAt = pending.releasedAt;
            recorded = 'miss';
            memory.recordShot('miss', pending.from, null);
            break;
          }
          pending = { releasedAt: shot.releasedAt, from: shot.from };
        }
      } else if (!shot && pending && pending.releasedAt !== lastAt) {
        lastAt = pending.releasedAt;
        const from = pending.from;
        pending = null;
        recorded = 'miss';
        memory.recordShot('miss', from, ball ? [...ball.body.pos] : null);
        break;
      }
    }
    if (!recorded) throw new Error('the shot never resolved');
    return recorded;
  }

  it('records a make and a miss, and the learned home moves toward the miss', async () => {
    const { runtime, npc, doc } = await courtWithNpc();
    const geo = rebounderGeometry(doc.world);
    const memory = createMemoryApi(7, geo.bounds);
    await tipOff(runtime, npc);
    // A make from the free-throw line.
    runtime.shoot(aim(runtime, FREE_THROW, HOME));
    expect(await playShot(runtime, npc, memory)).toBe('make');
    expect(memory.memory.makes).toBe(1);
    expect(memory.memory.misses).toBe(0);
    expect(memory.player).toEqual({ makes: 1, attempts: 1 });
    // Wait for the ball to be back in hand before shooting again.
    await untilReturned(runtime, npc);
    // A miss from the corner: the NPC learns where it lands.
    runtime.player.spawn([9, 1.7, -4], HOME);
    runtime.shoot(aim(runtime, [9, 1.7, -4], HOME, 0.85));
    expect(await playShot(runtime, npc, memory)).toBe('miss');
    expect(memory.memory.makes).toBe(1);
    expect(memory.memory.misses).toBe(1);
    expect(memory.player).toEqual({ makes: 1, attempts: 2 });
    const learned = memory.learnedHome([0, 0, 6]);
    // The home moved (one miss is enough to pull it), and it moved towards where the miss was
    // recorded — the ball bounced/rolled before the NPC picked it up, so the direction is the
    // recorded landing spot's, not the shot's origin. The centroid is computed from the miss
    // heatmap itself, so the check holds wherever the ball ended up.
    expect(learned).not.toEqual([0, 0, 6]);
    const missCells = memory.memory.missHeat.map((n, i) => ({ n, i })).filter((c) => c.n > 0);
    expect(missCells).toHaveLength(1);
    const centroid = cellCenter(missCells[0]?.i ?? 0, geo.bounds);
    const dist = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[2] - b[2]);
    expect(dist(learned, centroid)).toBeLessThan(dist([0, 0, 6], centroid));
  });

  it('a save round-trips through the store and restores the memory, scores and player progress', async () => {
    const { runtime, npc, doc } = await courtWithNpc();
    const geo = rebounderGeometry(doc.world);
    const memory = createMemoryApi(7, geo.bounds);
    await tipOff(runtime, npc);
    runtime.shoot(aim(runtime, FREE_THROW, HOME));
    await playShot(runtime, npc, memory);
    // The game's scores, as main.ts reads them from the runtime snapshot (keyed by the minigame id).
    const gameId = runtime.shootout?.id ?? 'shootout';
    memory.setScores({ [`${gameId}.highScore`]: 12, [`${gameId}.plays`]: 3 });
    const saveWorld: SaveWorld = { hash: doc.signingHash, id: doc.world.manifest.id, layers: [] };
    const store = memorySaveStore();
    const json = memory.onClose(saveWorld);
    expect(json).not.toBeNull();
    await store.put(saveWorld.hash, DEFAULT_SLOT, json as string);
    expect(await store.list(saveWorld.hash)).toEqual([DEFAULT_SLOT]);

    const fresh = createMemoryApi(7, geo.bounds);
    const restored = fresh.onOpen(await store.get(saveWorld.hash, DEFAULT_SLOT), saveWorld);
    expect(restored).toEqual({ ok: true, layersChanged: false, scores: { [`${gameId}.highScore`]: 12, [`${gameId}.plays`]: 3 }, player: { makes: 1, attempts: 1 } });
    expect(fresh.memory).toEqual(memory.memory);
    expect(fresh.scores).toEqual({ [`${gameId}.highScore`]: 12, [`${gameId}.plays`]: 3 });
    // The restored scores go back into a live Shootout (what main.ts does after mount).
    const game = runtime.shootout;
    if (!game) throw new Error('no shootout');
    const scores = fresh.scores;
    const high = scores[`${game.id}.highScore`];
    if (typeof high === 'number') game.highScore = high;
    expect(game.highScore).toBe(12);
  });
});
