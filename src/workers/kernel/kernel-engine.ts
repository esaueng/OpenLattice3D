// Owns the kernel inside the generation worker: compiles it once, keeps the
// tile workers warm and remembers the last imported mesh between runs.
import { compileKernel, LatticeKernel } from './kernel';
import { subsetSoup } from './mesh-distance';
import { KernelPool, mergeKernelSigns, mergeKernelTiles, type KernelWorkerLike } from './kernel-pool';
import { encodeScene, gridFrame, kernelSupports, type KernelObject } from './scene';
import type { KernelRun, PackedMesh } from './tile-messages';
import type { Vec3 } from '../../geometry/vec3';
import type { LatticeParams } from '../../types/project';

export interface KernelMeshSource {
  /** Identifies the imported mesh; the same key always means the same triangles. */
  key: number;
  positions: Float32Array;
  triCount: number;
}

export interface KernelRequest {
  params: LatticeParams;
  generationSeed: number;
  object: KernelObject;
  mesh: KernelMeshSource | null;
  keepOutTris: readonly number[];
  keepInTris: readonly number[];
  bounds: { min: Vec3; max: Vec3 };
  gridCells: Vec3;
  /** One point per escape hole; the cylinder runs along the hole axis through it. */
  holeCenters: readonly Vec3[];
}

function canShareMemory(): boolean {
  return typeof SharedArrayBuffer === 'function' && globalThis.crossOriginIsolated === true;
}

function createTileWorker(): KernelWorkerLike {
  return new Worker(new URL('./kernel-tile-worker.ts', import.meta.url), { type: 'module' }) as unknown as KernelWorkerLike;
}

export class KernelEngine {
  private module: Promise<WebAssembly.Module | null> | null = null;
  private packer: LatticeKernel | null = null;
  private pool: KernelPool | null = null;
  private mesh: PackedMesh | null = null;
  private readonly workerCount: () => number;
  private readonly createWorker: () => KernelWorkerLike;
  private readonly compile: () => Promise<WebAssembly.Module | null>;

  constructor(
    workerCount: () => number,
    createWorker: () => KernelWorkerLike = createTileWorker,
    compile: () => Promise<WebAssembly.Module | null> = compileKernel,
  ) {
    this.workerCount = workerCount;
    this.createWorker = createWorker;
    this.compile = compile;
  }

  /** Start everything a run needs, so the next one only has to send tiles. Null where the kernel cannot run. */
  async prepare(mesh: KernelMeshSource | null): Promise<KernelPool | null> {
    const module = await (this.module ??= this.compile());
    if (!module) return null;
    if (!this.pool?.usable) this.pool = new KernelPool(module, this.workerCount(), this.createWorker);
    if (mesh && this.mesh?.key !== mesh.key) {
      this.packer ??= new LatticeKernel(module);
      this.mesh = { key: mesh.key, bytes: this.packer.packMesh(mesh.positions, mesh.triCount, canShareMemory()) };
    }
    return this.pool;
  }

  private async start(
    request: KernelRequest,
    output: KernelRun['output'],
    onProgress: (completed: number, total: number) => void,
  ) {
    if (!kernelSupports(request.params)) return null;
    const pool = await this.prepare(request.mesh);
    if (!pool) return null;
    const painted = (triangles: readonly number[]) => {
      if (!request.mesh) return null;
      const soup = subsetSoup(request.mesh.positions, request.mesh.triCount, triangles);
      if (soup.length === 0) return null;
      return this.packer!.packMesh(soup, soup.length / 9, canShareMemory());
    };
    return pool.run({
      config: encodeScene(request.params, request.generationSeed, request.object, request.holeCenters),
      frame: gridFrame(request.bounds, request.gridCells),
      gridCells: request.gridCells,
      mesh: request.mesh ? this.mesh : null,
      keepIn: painted(request.keepInTris),
      keepOut: painted(request.keepOutTris),
      output,
    }, onProgress);
  }

  /** The closed surface of the field, or null where the kernel does not apply. */
  async generate(request: KernelRequest, onProgress: (completed: number, total: number) => void) {
    const tiles = await this.start(request, 'mesh', onProgress);
    return tiles && mergeKernelTiles(tiles);
  }

  /** The field's sign at every sample of the grid (-1 inside, +1 outside), or null. */
  async sampleSigns(request: KernelRequest, onProgress: (completed: number, total: number) => void) {
    const tiles = await this.start(request, 'signs', onProgress);
    return tiles && mergeKernelSigns(tiles, request.gridCells);
  }

  /** False when the last failure broke the workers, rather than the request being refused. */
  get usable(): boolean {
    return this.pool?.usable ?? false;
  }

  get workers(): number {
    return this.pool?.size ?? 0;
  }

  cancel(): void {
    this.pool?.cancel();
  }

  dispose(): void {
    this.pool?.dispose();
    this.pool = null;
  }
}
