// Runs of one engine that overlap: what a request gives back must depend on
// that request alone, whatever arrives while the kernel is still compiling.
import { describe, expect, it, vi } from 'vitest';
import { InlineKernelWorker } from '../../backend/wasm-backend';
import { generateCubeMesh } from '../../geometry/mesh-analysis';
import { DEFAULT_PARAMS } from '../../types/project';
import { kernelModule } from './__tests__/kernel-module';
import { LatticeKernel } from './kernel';
import { KernelEngine, type KernelMeshSource, type KernelRequest } from './kernel-engine';

function pendingEngine() {
  let resolve!: (module: WebAssembly.Module | null) => void;
  const workers: InlineKernelWorker[] = [];
  const compiled = new Promise<WebAssembly.Module | null>((done) => { resolve = done; });
  const engine = new KernelEngine(() => 1, () => {
    workers.push(new InlineKernelWorker());
    return workers.at(-1)!;
  }, () => compiled);
  return { engine, resolve, workers };
}

function cube(key: number, size: number): KernelMeshSource {
  const { positions, triCount } = generateCubeMesh(size);
  return { key, positions, triCount };
}

const request = (mesh: KernelMeshSource | null): KernelRequest => ({
  params: DEFAULT_PARAMS,
  generationSeed: 0,
  object: mesh ? { kind: 'mesh' } : { kind: 'shape', shape: 'sphere', sphereRadius: 12 },
  mesh,
  keepOutTris: [],
  keepInTris: [],
  bounds: { min: [-16, -16, -16], max: [16, 16, 16] },
  gridCells: [30, 30, 30],
  holeCenters: [],
});
const ignore = () => {};
const largestX = (positions: Float32Array) => positions.reduce((most, value, i) => (i % 3 === 0 ? Math.max(most, value) : most), -Infinity);

describe('KernelEngine', () => {
  it('generates from the mesh in the request when another is prepared meanwhile', async () => {
    const { engine, resolve } = pendingEngine();
    const large = engine.generate(request(cube(1, 24)), ignore);
    const prepared = engine.prepare(cube(2, 12));
    resolve(kernelModule);
    await prepared;
    expect(largestX((await large)!.positions)).toBeCloseTo(12, 2);
    // The mesh prepared last is not mistaken for the one that was generated.
    expect(largestX((await engine.generate(request(cube(2, 12)), ignore))!.positions)).toBeCloseTo(6, 2);
  });

  it.each([['a kernel', kernelModule], ['no kernel', null]])('rejects a run cancelled while compiling, with %s', async (_name, module) => {
    const { engine, resolve } = pendingEngine();
    const run = engine.generate(request(null), ignore);
    const signs = expect(run).rejects.toThrow('Cancelled');
    engine.cancel();
    resolve(module);
    await signs;
  });

  it('serves the newest of two runs requested while compiling', async () => {
    const { engine, resolve } = pendingEngine();
    const first = expect(engine.generate(request(cube(1, 24)), ignore)).rejects.toThrow('Cancelled');
    const second = engine.generate(request(cube(2, 12)), ignore);
    resolve(kernelModule);
    await first;
    expect(largestX((await second)!.positions)).toBeCloseTo(6, 2);
  });

  it.each(['prepare', 'generate'] as const)('frees an imported mesh when another model replaces it, on %s', async (how) => {
    const count = vi.spyOn(LatticeKernel.prototype, 'loadMesh');
    const { engine, resolve, workers } = pendingEngine();
    resolve(kernelModule);
    await engine.generate(request(cube(1, 24)), ignore);
    const held = () => (workers[0] as unknown as { runner: { mesh: { key: number }; kernel: LatticeKernel } }).runner;
    const packed = () => (engine as unknown as { mesh: { key: number } | null }).mesh?.key ?? null;
    expect([held().mesh.key, packed()]).toEqual([1, 1]);
    const instance = held().kernel;
    if (how === 'prepare') await engine.prepare(null);
    else await engine.generate(request(null), ignore);
    expect([held().mesh.key, packed()]).toEqual([-1, null]);
    expect(held().kernel).not.toBe(instance);
    // The same model again is sent again, not looked up.
    expect(largestX((await engine.generate(request(cube(1, 24)), ignore))!.positions)).toBeCloseTo(12, 2);
    expect(count).toHaveBeenCalledTimes(2);
    count.mockRestore();
  });

  it('frees an imported mesh let go of in the middle of a run when the run ends', async () => {
    const { engine, resolve, workers } = pendingEngine();
    resolve(kernelModule);
    const prepared: Promise<boolean>[] = [];
    const run = { ...request(cube(1, 24)), gridCells: [90, 90, 90] as [number, number, number] };
    const result = await engine.generate(run, (completed, total) => {
      expect(total).toBe(27);
      if (completed === 1) prepared.push(engine.prepare(null));
    });
    expect(await Promise.all(prepared)).toEqual([true]);
    expect(largestX(result!.positions)).toBeCloseTo(12, 2);
    const held = (workers[0] as unknown as { runner: { mesh: { key: number } } }).runner.mesh.key;
    expect(held).toBe(-1);
  });

  it('starts no workers once disposed', async () => {
    const { engine, resolve, workers } = pendingEngine();
    const run = expect(engine.generate(request(null), ignore)).rejects.toThrow('Cancelled');
    const prepared = engine.prepare(null);
    engine.dispose();
    resolve(kernelModule);
    await run;
    expect(await prepared).toBe(false);
    expect(workers).toHaveLength(0);
  });
});
