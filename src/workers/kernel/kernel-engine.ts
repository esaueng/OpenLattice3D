// Owns the kernel inside the generation worker: compiles it once, keeps the
// tile workers warm and remembers the last imported mesh between runs.
import { compileKernel, LatticeKernel } from './kernel';
import { subsetSoup } from './mesh-distance';
import { KernelPool, mergeKernelSamples, mergeKernelTiles, type KernelWorkerLike } from './kernel-pool';
import { encodeScene, gridFrame, kernelResolves, kernelSupports, type KernelObject } from './scene';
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
  /** Counts runs and cancels, so a run that waited for the compiler knows whether it is still wanted. */
  private latest = 0;
  private disposed = false;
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

  /**
   * Start everything a run needs, so the next one only has to send tiles, and
   * let go of any other mesh. False where the kernel cannot run.
   */
  async prepare(mesh: KernelMeshSource | null): Promise<boolean> {
    const latest = this.latest;
    const module = await (this.module ??= this.compile());
    if (!module || this.disposed) return false;
    const pool = this.startPool(module);
    // A run that started meanwhile brings its own mesh.
    if (latest === this.latest) this.holdMesh(module, pool, mesh);
    return true;
  }

  private startPool(module: WebAssembly.Module): KernelPool {
    if (!this.pool?.usable) this.pool = new KernelPool(module, this.workerCount(), this.createWorker);
    return this.pool;
  }

  private pack(module: WebAssembly.Module, positions: Float32Array, triCount: number): Uint8Array {
    this.packer ??= new LatticeKernel(module);
    return this.packer.packMesh(positions, triCount, canShareMemory());
  }

  /** Keep this mesh, packed, and no other, here and in the tile workers. */
  private holdMesh(module: WebAssembly.Module, pool: KernelPool, mesh: KernelMeshSource | null): PackedMesh | null {
    if (this.mesh && this.mesh.key !== mesh?.key) {
      this.mesh = null;
      // An instance's memory never shrinks, so let go of the instance.
      this.packer = null;
    }
    pool.releaseMeshesExcept(mesh?.key ?? null);
    if (mesh) this.mesh ??= { key: mesh.key, bytes: this.pack(module, mesh.positions, mesh.triCount) };
    return this.mesh;
  }

  private async start(
    request: KernelRequest,
    output: KernelRun['output'],
    onProgress: (completed: number, total: number) => void,
  ) {
    const latest = ++this.latest;
    if (!kernelSupports(request.params) || !kernelResolves(request.bounds, request.gridCells)) return null;
    const module = await (this.module ??= this.compile());
    if (latest !== this.latest || this.disposed) throw new Error('Cancelled');
    if (!module) return null;
    // Nothing below waits, so no other call can change the mesh under this run.
    const pool = this.startPool(module);
    pool.cancel();
    const mesh = this.holdMesh(module, pool, request.mesh);
    const painted = (triangles: readonly number[]) => {
      if (!request.mesh) return null;
      const soup = subsetSoup(request.mesh.positions, request.mesh.triCount, triangles);
      if (soup.length === 0) return null;
      return this.pack(module, soup, soup.length / 9);
    };
    return pool.run({
      config: encodeScene(request.params, request.generationSeed, request.object, request.holeCenters),
      frame: gridFrame(request.bounds, request.gridCells),
      gridCells: request.gridCells,
      mesh,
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

  /** The field over the grid, exact next to the surface (see `mergeKernelSamples`), or null. */
  async sampleField(request: KernelRequest, onProgress: (completed: number, total: number) => void) {
    const tiles = await this.start(request, 'samples', onProgress);
    return tiles && mergeKernelSamples(tiles, request.gridCells);
  }

  /** False when the last failure broke the workers, rather than the request being refused. */
  get usable(): boolean {
    return this.pool?.usable ?? false;
  }

  get workers(): number {
    return this.pool?.size ?? 0;
  }

  cancel(): void {
    this.latest++;
    this.pool?.cancel();
  }

  dispose(): void {
    this.disposed = true;
    this.pool?.dispose();
    this.pool = null;
  }
}
