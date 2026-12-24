// The WebAssembly kernel wired for parity and benchmark runs: the production
// engine, pool and tile code, with tiles run in this thread.
import { KernelEngine } from '../workers/kernel/kernel-engine';
import type { KernelWorkerLike } from '../workers/kernel/kernel-pool';
import { KernelTileRunner } from '../workers/kernel/kernel-tile-runner';
import type { KernelTileRequest } from '../workers/kernel/tile-messages';
import type { BackendFixture, BackendRunResult, MarchingCubesBackend } from './types';

/** A tile worker without a thread. Replies are delivered later, as from a real one. */
export class InlineKernelWorker implements KernelWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  private terminated = false;
  private readonly runner = new KernelTileRunner((data) => queueMicrotask(() => {
    if (!this.terminated) this.onmessage?.({ data });
  }));

  postMessage(message: KernelTileRequest): void {
    this.runner.handle(message);
  }

  terminate(): void {
    this.terminated = true;
  }
}

export function createWasmBackend(module: WebAssembly.Module, workerCount = 1): MarchingCubesBackend {
  const engine = new KernelEngine(() => workerCount, () => new InlineKernelWorker(), () => Promise.resolve(module));
  return {
    id: 'wasm-tiled',
    async run(fixture: BackendFixture): Promise<BackendRunResult> {
      const start = performance.now();
      let tilesEnd = start;
      const mesh = await engine.generate({
        params: fixture.params,
        generationSeed: fixture.generationSeed,
        object: { kind: 'shape', shape: fixture.shape, sphereRadius: fixture.sphereRadius },
        mesh: null,
        keepOutTris: [],
        keepInTris: [],
        bounds: fixture.bounds,
        gridCells: [fixture.resolution, fixture.resolution, fixture.resolution],
        holeCenters: [],
      }, () => { tilesEnd = performance.now(); });
      if (!mesh) throw new Error(`The kernel does not support ${fixture.name}`);
      const end = performance.now();
      return {
        backend: 'wasm-tiled',
        result: { positions: mesh.positions, normals: mesh.normals, triCount: mesh.triCount },
        timings: {
          // Tiles fuse sampling with extraction and come out closed: no cleanup phase.
          fieldMs: null,
          classifyScanEmitMs: tilesEnd - start,
          classifyMs: null,
          scanMs: null,
          emitMs: null,
          readbackMs: 0,
          mergeMs: end - tilesEnd,
          cleanupMs: 0,
          totalMs: end - start,
        },
      };
    },
  };
}
