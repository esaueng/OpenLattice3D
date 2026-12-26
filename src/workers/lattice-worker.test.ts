// Drives the generation worker's own message handler, with the kernel's tile
// workers run in this thread, against the TypeScript path it replaces.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InlineKernelWorker } from '../backend/wasm-backend';
import { compareBackendResults, formatParityReport } from '../backend/parity';
import { analyzeTopology, signedVolume } from '../geometry/__tests__/helpers';
import { generateCubeMesh } from '../geometry/mesh-analysis';
import { sampleShapeBounds, sampleShapeObjectSdf } from '../geometry/sample-shapes';
import { checkAnalyticOuterDeviation } from '../geometry/shape-deviation';
import { DEFAULT_PARAMS, type LatticeParams, type SampleShape } from '../types/project';
import type { WorkerIdleMessage, WorkerMessage, WorkerResponse } from './lattice-worker';

type Reply = WorkerResponse | WorkerIdleMessage;

const kernelBytes = new Uint8Array(readFileSync(new URL('./kernel/lattice-kernel.wasm', import.meta.url)));

/** A fresh worker module; `kernel` says whether it can load the kernel, `tileWorker` what a tile worker is. */
async function startWorker(kernel: boolean, tileWorker: () => object = () => new InlineKernelWorker()) {
  vi.resetModules();
  const replies: Reply[] = [];
  let ended: (() => void) | null = null;
  vi.stubGlobal('fetch', async () => new Response(kernel ? kernelBytes : null, { status: kernel ? 200 : 404 }));
  vi.stubGlobal('Worker', class {
    constructor() {
      // Without the kernel, refuse the TypeScript tile workers too: that leaves the reference path.
      if (!kernel) throw new Error('No workers here');
      return tileWorker();
    }
  });
  const postMessage = (reply: Reply) => {
    replies.push(reply);
    if (reply.type === 'idle') ended?.();
  };
  const scope = { postMessage, onmessage: null as ((event: { data: WorkerMessage }) => void) | null };
  vi.stubGlobal('self', scope);
  vi.stubGlobal('postMessage', postMessage);
  await import('./lattice-worker');
  const send = (message: WorkerMessage) => scope.onmessage!({ data: message });
  return {
    replies,
    send,
    async generate(message: Omit<WorkerMessage, 'type' | 'persistent'>) {
      const from = replies.length;
      const done = new Promise<void>((resolve) => { ended = resolve; });
      send({ type: 'generate', persistent: true, ...message });
      await done;
      const own = replies.slice(from);
      return {
        result: own.find((reply): reply is WorkerResponse => reply.type === 'result'),
        error: own.find((reply): reply is WorkerResponse => reply.type === 'error'),
        idle: own.at(-1) as WorkerIdleMessage,
        messages: own.map((reply) => ('message' in reply && reply.message) || ''),
      };
    },
  };
}

beforeEach(() => { vi.spyOn(console, 'info').mockImplementation(() => undefined); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const params = (change: Partial<LatticeParams>): LatticeParams => ({ ...DEFAULT_PARAMS, ...change });

describe('generation worker with the kernel', () => {
  it.each<[string, LatticeParams, SampleShape, number]>([
    ['shell and core', params({}), 'cube', 48],
    ['escape holes', params({ escapeHoles: true, escapeHoleCount: 3 }), 'cube', 48],
    ['a resolvable thin-section filter', params({ thinSectionFilter: 3, wallThickness: 4, escapeHoles: true }), 'cube', 48],
    ['a filter finer than the grid', params({ thinSectionFilter: 0.4 }), 'cube', 48],
    // Regressions: cuts through solid material, crossings on a sample, and flat faces on a layer of samples.
    ['a filter that opens up walls', params({ thinSectionFilter: 4.5, wallThickness: 2, shellThickness: 4 }), 'cube', 48],
    ['a filter on a surface through samples', params({ thinSectionFilter: 4.5, wallThickness: 2, shellThickness: 4 }), 'torus', 52],
    ['a filter on faces along the grid', params({ thinSectionFilter: 2.5, wallThickness: 3, shellThickness: 2 }), 'cylinder', 48],
  ])('agrees with the TypeScript path within the parity gate: %s', async (_name, settings, sampleShape, resolution) => {
    const message = { params: settings, resolution, generationSeed: 3, sampleShape, sphereRadius: 25 };
    const fast = await (await startWorker(true)).generate(message);
    const slow = await (await startWorker(false)).generate(message);
    expect(fast.result?.backend, fast.messages.join('\n')).toBe('wasm-tiled');
    expect(slow.result?.backend).not.toBe('wasm-tiled');
    expect(fast.idle).toEqual({ type: 'idle', keep: true });
    expect(slow.idle).toEqual({ type: 'idle', keep: false });
    expect(fast.result!.thinFilterSkipped).toBe(slow.result!.thinFilterSkipped);
    const mesh = ({ positions, normals, triCount }: WorkerResponse) => ({ positions: positions!, normals: normals!, triCount: triCount! });
    const report = compareBackendResults(
      {
        name: 'worker', description: '', shape: sampleShape, sphereRadius: 25, params: settings, generationSeed: 3,
        bounds: sampleShapeBounds(sampleShape, 25, settings.cellSize * 0.5), resolution,
      },
      mesh(slow.result!), mesh(fast.result!), 'cpu-single', 'wasm-tiled',
    );
    expect(report.passed, formatParityReport(report)).toBe(true);
  });

  it('cuts an imported mesh and ships validation the same triangles', async () => {
    const part = generateCubeMesh(24);
    const worker = await startWorker(true);
    worker.send({ type: 'prepare', meshPositions: part.positions, meshTriCount: part.triCount, meshKey: 1 });
    const { result } = await worker.generate({
      params: params({ latticeType: 'octet' }), resolution: 48, generationSeed: 0,
      meshPositions: part.positions, meshNormals: part.normals, meshTriCount: part.triCount, meshKey: 1, keepInTris: [0], keepOutTris: [3],
    });
    expect(result!.backend).toBe('wasm-tiled');
    const mesh = { positions: result!.positions!, normals: result!.normals!, triCount: result!.triCount! };
    expect(analyzeTopology(mesh)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0 });
    expect(signedVolume(mesh)).toBeLessThan(24 ** 3);
    const parts = result!.validationParts!;
    expect(new Float32Array(parts.flatMap((piece) => [...piece.positions]))).toEqual(mesh.positions);
    expect(result!.vertexNormals).toHaveLength(mesh.triCount * 9);
  });

  it.each([[0, true], [3, false]])('gives perforated bands sharp edges unless thin features are removed: filter %s mm', async (thinSectionFilter, sharp) => {
    const settings = params({
      latticeType: 'hexagon', variant: 'implicit_conformal', surfaceOnly: true, surfaceDepth: 4, cellSize: 10, strutDiameter: 4, thinSectionFilter,
    });
    const { result, messages } = await (await startWorker(true)).generate({
      params: settings, resolution: 64, generationSeed: 3, sampleShape: 'sphere', sphereRadius: 25,
    });
    expect(result?.triCount, messages.join('\n')).toBeGreaterThan(1000);
    expect(result!.thinFilterSkipped).toBeFalsy();
    const mesh = { positions: result!.positions!, normals: result!.normals!, triCount: result!.triCount! };
    expect(analyzeTopology(mesh)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0 });
    // Marching cubes only makes points on grid edges, where two coordinates are on the grid.
    const { min, max } = sampleShapeBounds('sphere', 25, settings.cellSize * 0.5);
    let offGrid = 0;
    for (let o = 0; o < mesh.positions.length; o += 3) {
      const onGrid = [0, 1, 2].filter((axis) => {
        const steps = ((mesh.positions[o + axis] - min[axis]) / (max[axis] - min[axis])) * 64;
        return Math.abs(steps - Math.round(steps)) < 1e-3;
      });
      if (onGrid.length < 2) offGrid++;
    }
    if (sharp) expect(offGrid).toBeGreaterThan(1000);
    else expect(offGrid).toBe(0);
  });

  const triangleBand = params({
    latticeType: 'triangle', variant: 'implicit_conformal', surfaceOnly: true, surfaceDepth: 5, cellSize: 10, strutDiameter: 3, thinSectionFilter: 2,
  });
  const solidGyroid = params({ latticeType: 'gyroid', shellThickness: 3, wallThickness: 3, cellSize: 12, thinSectionFilter: 2 });
  it.each<[string, SampleShape, LatticeParams, boolean, WorkerResponse['backend']]>([
    ['a triangle band on a torus', 'torus', triangleBand, true, 'cpu-single'],
    ['a gyroid sphere', 'sphere', solidGyroid, true, 'wasm-tiled'],
    ['a gyroid cube', 'cube', solidGyroid, true, 'wasm-tiled'],
    ['a gyroid cube without the kernel', 'cube', solidGyroid, false, 'cpu-single'],
  ])('removes thin features without leaving the original surface: %s', async (_name, sampleShape, settings, kernel, backend) => {
    // Regression: the filter grew parts by up to one sample spacing, past the tolerance.
    const { result, messages } = await (await startWorker(kernel)).generate({
      params: settings, resolution: 80, generationSeed: 3, sampleShape, sphereRadius: 25,
    });
    expect(result?.triCount, messages.join('\n')).toBeGreaterThan(1000);
    expect(result!.thinFilterSkipped).toBeFalsy();
    expect(result!.backend).toBe(backend);
    const mesh = { positions: result!.positions!, normals: result!.normals!, triCount: result!.triCount! };
    expect(analyzeTopology(mesh)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0 });
    const { maxDeviation } = checkAnalyticOuterDeviation(mesh, sampleShapeObjectSdf(sampleShape, 25), settings.toleranceMm);
    expect(maxDeviation).toBeLessThan(0.05);
  });

  it.each([[[24, 24, 24]], [[80, 75, 25]]])('sharpens an imported box of %j mm without turning a triangle over', async (size) => {
    // Regression: some triangles on the flat outer faces pointed inward, and some had no area.
    const part = generateCubeMesh(1);
    const positions = part.positions.map((value, i) => value * size[i % 3]);
    const settings = params({
      latticeType: 'hexagon', variant: 'implicit_conformal', surfaceOnly: true, surfaceDepth: 4, cellSize: 10, strutDiameter: 4,
    });
    const { result, messages } = await (await startWorker(true)).generate({
      params: settings, resolution: 48, generationSeed: 3,
      meshPositions: positions, meshNormals: part.normals, meshTriCount: part.triCount, meshKey: 1,
    });
    expect(result?.triCount, messages.join('\n')).toBeGreaterThan(1000);
    const mesh = { positions: result!.positions!, normals: result!.normals!, triCount: result!.triCount! };
    expect(analyzeTopology(mesh)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0, degenerateTriangles: 0 });
    let inward = 0, noArea = 0, outer = 0;
    for (let triangle = 0; triangle < mesh.triCount; triangle++) {
      const normal = mesh.normals.subarray(triangle * 3, triangle * 3 + 3);
      if (normal.every((value) => value === 0)) noArea++;
      for (let axis = 0; axis < 3; axis++) {
        const at = [0, 3, 6].map((corner) => mesh.positions[triangle * 9 + corner + axis]);
        const side = Math.sign(at[0]);
        if (!at.every((value) => Math.abs(value - side * size[axis] / 2) < 1e-4)) continue;
        outer++;
        if (normal[axis] * side < 0) inward++;
      }
    }
    expect(outer).toBeGreaterThan(500);
    expect({ inward, noArea }).toEqual({ inward: 0, noArea: 0 });
  });

  it('continues in TypeScript when a tile worker fails', async () => {
    class Trapped extends InlineKernelWorker {
      override postMessage(message: Parameters<InlineKernelWorker['postMessage']>[0]) {
        if (message.type === 'tile') queueMicrotask(() => this.onmessage?.({ data: { type: 'error', runId: message.runId, message: 'unreachable' } }));
        else super.postMessage(message);
      }
    }
    let created = 0;
    const worker = await startWorker(true, () => {
      // The kernel's pool gets trapped workers; the TypeScript tile pool after it gets none.
      if (created++ >= 64) throw new Error('No workers here');
      return new Trapped();
    });
    vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
    const { result, error, messages } = await worker.generate({
      params: params({}), resolution: 24, generationSeed: 0, sampleShape: 'cube', sphereRadius: 25,
    });
    expect(messages.some((text) => text.includes('falling back to TypeScript'))).toBe(true);
    expect(error).toBeUndefined();
    expect(result!.backend).not.toBe('wasm-tiled');
    expect(result!.triCount).toBeGreaterThan(0);
  });

  it('leaves the kernel out when asked to, after a crash', async () => {
    const worker = await startWorker(true, () => { throw new Error('No workers here'); });
    const { result, messages } = await worker.generate({
      params: params({}), resolution: 24, generationSeed: 0, sampleShape: 'cube', sphereRadius: 25, typescriptOnly: true,
    });
    expect(result!.backend).toMatch(/^cpu-/);
    expect(messages.join('\n')).not.toContain('wasm');
  });

  it('stops on cancel, keeps its workers and generates again', async () => {
    // One tile per turn of the event loop, so that the cancel arrives between tiles.
    class Slow extends InlineKernelWorker {
      override postMessage(message: Parameters<InlineKernelWorker['postMessage']>[0]) {
        setTimeout(() => super.postMessage(message));
      }
    }
    const worker = await startWorker(true, () => new Slow());
    const message = { params: params({}), resolution: 96, generationSeed: 0, sampleShape: 'cube' as const, sphereRadius: 25 };
    const running = worker.generate(message);
    await vi.waitFor(() => expect(worker.replies.some((reply) => reply.type === 'progress' && reply.message?.startsWith('wasm-tiled:'))).toBe(true), { interval: 1 });
    worker.send({ type: 'cancel' });
    const { result, idle } = await running;
    expect(result === undefined).toBe(true);
    expect(idle.keep).toBe(true);
    expect((await worker.generate(message)).result!.backend).toBe('wasm-tiled');
  });
});
