import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateCubeMesh } from '../../geometry/mesh-analysis';
import { DEFAULT_PARAMS } from '../../types/project';
import { CutPlaneSampler, type CutPlaneRequest, type CutPlaneWorkerLike } from './cut-plane';
import type { CutPlaneMessage, CutPlaneResponse } from './cut-plane-types';

class FakeWorker implements CutPlaneWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  sent: CutPlaneMessage[] = [];
  terminated = false;
  postMessage(message: CutPlaneMessage) { this.sent.push(message); }
  terminate() { this.terminated = true; }
  reply(id: number, length = 12) { this.onmessage?.({ data: { type: 'cut', id, values: new Float32Array(length).fill(id), backend: 'wasm' } }); }
}

const cut = (change: Partial<CutPlaneRequest> = {}, z = 0): CutPlaneRequest => ({
  scene: {
    params: DEFAULT_PARAMS, generationSeed: 0, shape: 'cube', sphereRadius: 25, keepOutTris: [], keepInTris: [], holeCenters: [],
  },
  mesh: null,
  plane: { origin: [-10, -10, z], u: [5, 0, 0], v: [0, 5, 0], width: 4, height: 3 },
  ...change,
});

function setup() {
  const workers: FakeWorker[] = [];
  const sampler = new CutPlaneSampler(() => {
    workers.push(new FakeWorker());
    return workers.at(-1)!;
  });
  return { sampler, workers };
}

describe('CutPlaneSampler', () => {
  it('finishes the running cut, then draws only the newest one waiting', async () => {
    const { sampler, workers } = setup();
    const cuts = [0, 1, 2, 3].map((z) => sampler.sample(cut({}, z)));
    expect(workers[0].sent).toHaveLength(1);
    workers[0].reply(1);
    expect((await cuts[0])!.values[0]).toBe(1);
    expect(await cuts[1]).toBeNull();
    expect(await cuts[2]).toBeNull();
    workers[0].reply(4);
    expect(await cuts[3]).toMatchObject({ width: 4, height: 3, backend: 'wasm' });
  });

  it('cancels a running or waiting cut through its signal', async () => {
    const { sampler, workers } = setup();
    const running = new AbortController();
    const waiting = new AbortController();
    const first = sampler.sample(cut(), running.signal);
    const second = sampler.sample(cut({}, 1), waiting.signal);
    waiting.abort();
    expect(await second).toBeNull();
    running.abort();
    expect(await first).toBeNull();
    expect(workers[0].sent.at(-1)).toEqual({ type: 'cancel', id: 1 });
    const third = sampler.sample(cut({}, 2));
    workers[0].reply(1);
    workers[0].reply(3);
    expect((await third)!.values[0]).toBe(3);
    expect(await sampler.sample(cut(), AbortSignal.abort())).toBeNull();
  });

  it('sends an imported mesh once', async () => {
    const { sampler, workers } = setup();
    const mesh = generateCubeMesh(10);
    const request = cut({ mesh, scene: { ...cut().scene, shape: null } });
    for (const id of [1, 2]) {
      const done = sampler.sample(request);
      workers[0].reply(id);
      await done;
    }
    expect(workers[0].sent.map((message) => message.type === 'cut' && message.mesh !== undefined)).toEqual([true, false]);
  });

  it('rejects malformed replies and starts the next cut on a new worker', async () => {
    const { sampler, workers } = setup();
    const first = sampler.sample(cut());
    const second = sampler.sample(cut({}, 1));
    workers[0].reply(1, 5);
    await expect(first).rejects.toThrow('malformed response');
    expect(workers[0].terminated).toBe(true);
    workers[1].reply(2);
    expect(await second).not.toBeNull();
    await expect(sampler.sample(cut({ plane: { ...cut().plane, width: 0 } }))).rejects.toThrow('sample count');
    await expect(sampler.sample(cut({ scene: { ...cut().scene, shape: null } }))).rejects.toThrow('shape or a mesh');
  });
});

describe('cut plane worker', () => {
  type Scope = { postMessage: (message: CutPlaneResponse) => void; onmessage: (event: { data: CutPlaneMessage }) => void };
  let scope: Scope;

  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  /** The real worker module, with or without a kernel it is allowed to compile. */
  async function evaluate(kernel: boolean, message: Omit<Extract<CutPlaneMessage, { type: 'cut' }>, 'type' | 'id'>) {
    const bytes = readFileSync(new URL('./lattice-kernel.wasm', import.meta.url));
    vi.stubGlobal('fetch', async () => new Response(kernel ? new Uint8Array(bytes) : null, { status: kernel ? 200 : 404 }));
    const reply = new Promise<CutPlaneResponse>((resolve) => { scope = { postMessage: resolve, onmessage: () => {} }; });
    vi.stubGlobal('self', scope);
    await import('./cut-plane-worker');
    scope.onmessage({ data: { type: 'cut', id: 1, ...message } });
    return reply;
  }

  it.each(['cube', null] as const)('gives the same cut with and without the kernel (shape %s)', async (shape) => {
    const mesh = generateCubeMesh(24);
    const message = {
      scene: {
        ...cut().scene, shape, keepInTris: shape ? [] : [1], keepOutTris: shape ? [] : [5],
        params: { ...DEFAULT_PARAMS, escapeHoles: true }, holeCenters: [[3, 2, 0]] as [number, number, number][],
      },
      plane: { origin: [-14, -14, 1.7] as [number, number, number], u: [0.4, 0, 0] as [number, number, number], v: [0, 0.4, 0.05] as [number, number, number], width: 70, height: 70 },
      meshKey: shape ? null : 1,
      mesh: shape ? undefined : { key: 1, positions: mesh.positions, normals: mesh.normals, triCount: mesh.triCount },
    };
    const fast = await evaluate(true, message);
    vi.resetModules();
    const slow = await evaluate(false, message);
    if (fast.type !== 'cut' || slow.type !== 'cut') throw new Error('expected two cuts');
    expect([fast.backend, slow.backend]).toEqual(['wasm', 'cpu']);
    let inside = 0;
    for (let i = 0; i < slow.values.length; i++) {
      if (slow.values[i] < 0) inside++;
      // Beyond the promised band only the sign counts.
      if (Math.abs(slow.values[i]) < 0.55) expect(fast.values[i]).toBeCloseTo(slow.values[i], 3);
      else expect(fast.values[i] < 0).toBe(slow.values[i] < 0);
    }
    expect(inside).toBeGreaterThan(200);
  });
});
