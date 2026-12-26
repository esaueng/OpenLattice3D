// A pool of kernel tile workers that outlives a generation run.
//
// Tiles go to whichever worker is free and results are kept by tile id, so the
// output does not depend on the number of workers or on timing.
import { assertGenerationOutputBudget } from '../../geometry/generation-limits';
import type { Vec3 } from '../../geometry/vec3';
import type { MeshPart } from '../tile-types';
import { DiagnosedError, parseFailureCause, workerFailure } from '../../utils/failure-cause';
import { countBits, KERNEL_TILE_CELLS, KERNEL_TILE_SAMPLES, type KernelSamples } from './kernel';
import type { KernelRun, KernelTileOutput, KernelTileRequest, KernelTileResponse, KernelTileResult } from './tile-messages';

export interface KernelWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
  postMessage(message: KernelTileRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

/** Tiles queued on a worker at once, so it never waits for a reply to start the next. */
const TILES_IN_FLIGHT = 2;

export interface KernelTile {
  origin: Vec3;
  cells: Vec3;
}

export function planKernelTiles(gridCells: Vec3): KernelTile[] {
  const tiles: KernelTile[] = [];
  const size = (axis: number, at: number) => Math.min(KERNEL_TILE_CELLS, gridCells[axis] - at);
  for (let z = 0; z < gridCells[2]; z += KERNEL_TILE_CELLS) {
    for (let y = 0; y < gridCells[1]; y += KERNEL_TILE_CELLS) {
      for (let x = 0; x < gridCells[0]; x += KERNEL_TILE_CELLS) {
        tiles.push({ origin: [x, y, z], cells: [size(0, x), size(1, y), size(2, z)] });
      }
    }
  }
  return tiles;
}

interface Slot {
  worker: KernelWorkerLike;
  meshKey: number | null;
}

interface ActiveRun {
  id: number;
  output: KernelTileOutput;
  tiles: KernelTile[];
  results: KernelTileResult[];
  next: number;
  completed: number;
  triangles: number;
  onProgress: (completed: number, total: number) => void;
  resolve: (results: KernelTileResult[]) => void;
  reject: (error: Error) => void;
}

function isSamples(value: unknown, [cx, cy, cz]: Vec3): value is KernelSamples {
  const samples = value as KernelSamples | undefined;
  if (![samples?.signs, samples?.beside].every((words) => words instanceof Uint32Array && words.length === KERNEL_TILE_SAMPLES ** 2)) return false;
  const { beside, values } = samples!;
  // Values for samples past a partial tile's own would land in its neighbour's.
  const own = 0xffffffff >>> (KERNEL_TILE_CELLS - cx);
  return values instanceof Float32Array
    && values.length === countBits(beside)
    && values.every(Number.isFinite)
    && beside.every((word, at) => word === 0
      || ((word & ~own) === 0 && at % KERNEL_TILE_SAMPLES <= cy && at < (cz + 1) * KERNEL_TILE_SAMPLES));
}

function isTileResult(value: unknown, { output, tiles }: ActiveRun): value is KernelTileResult {
  const result = value as KernelTileResult;
  if (!(result.tileId in tiles)) return false;
  if (output === 'samples' && !isSamples(result.samples, tiles[result.tileId].cells)) return false;
  return Number.isInteger(result.tileId)
    && Number.isInteger(result.triCount)
    && result.triCount >= 0
    && result.positions instanceof Float32Array
    && result.normals instanceof Float32Array
    && result.positions.length === result.triCount * 9
    && result.normals.length === result.triCount * 3
    && result.vertexNormals instanceof Float32Array
    && result.vertexNormals.length === result.triCount * 9;
}

export class KernelPool {
  private readonly slots: Slot[] = [];
  private active: ActiveRun | null = null;
  private lastRunId = 0;
  /** The mesh to keep, null for none, once the run in progress ends. */
  private keepAfterRun: { key: number | null } | null = null;
  private broken = false;

  constructor(module: WebAssembly.Module, workerCount: number, createWorker: () => KernelWorkerLike) {
    try {
      for (let i = 0; i < Math.max(1, workerCount); i++) {
        const slot: Slot = { worker: createWorker(), meshKey: null };
        this.slots.push(slot);
        slot.worker.onmessage = (event) => this.receive(slot, event.data);
        slot.worker.onerror = () => this.fail(workerFailure('Kernel tile worker failed'));
        slot.worker.onmessageerror = () => this.fail(workerFailure('Kernel tile worker returned an unreadable response'));
        slot.worker.postMessage({ type: 'module', module });
      }
    } catch (error) {
      this.dispose();
      throw workerFailure(error instanceof Error ? error.message : 'Kernel tile worker creation failed');
    }
  }

  get size(): number {
    return this.slots.length;
  }

  /** False once a worker has failed; the owner should drop the pool. */
  get usable(): boolean {
    return !this.broken;
  }

  /** Runs every tile of the grid. Starting a run cancels the one before it. */
  run(run: KernelRun, onProgress: ActiveRun['onProgress']): Promise<KernelTileResult[]> {
    this.cancel();
    if (this.broken) return Promise.reject(workerFailure('Kernel tile workers are not available'));
    const tiles = planKernelTiles(run.gridCells);
    return new Promise((resolve, reject) => {
      const id = ++this.lastRunId;
      this.active = {
        id, output: run.output, tiles, results: new Array(tiles.length), next: 0, completed: 0, triangles: 0, onProgress, resolve, reject,
      };
      try {
        for (const slot of this.slots) {
          const known = run.mesh !== null && slot.meshKey === run.mesh.key;
          const mesh = run.mesh && (known ? { key: run.mesh.key } : run.mesh);
          slot.worker.postMessage({ type: 'run', runId: id, run: { ...run, mesh } });
          if (run.mesh) slot.meshKey = run.mesh.key;
        }
        for (let i = 0; i < TILES_IN_FLIGHT; i++) for (const slot of this.slots) this.sendNext(slot);
      } catch (error) {
        this.fail(workerFailure(error instanceof Error ? error.message : 'Could not start a kernel run'));
      }
    });
  }

  /** Have the workers free any imported mesh but this one, after the run in progress if there is one. */
  releaseMeshesExcept(key: number | null): void {
    if (this.broken) return;
    if (this.active) {
      this.keepAfterRun = { key };
      return;
    }
    try {
      for (const slot of this.slots) {
        if (slot.meshKey === null || slot.meshKey === key) continue;
        slot.meshKey = null;
        slot.worker.postMessage({ type: 'release' });
      }
    } catch (error) {
      this.fail(workerFailure(error instanceof Error ? error.message : 'Could not reach a kernel tile worker'));
    }
  }

  /**
   * Abandon the current run. Workers finish the few tiles they already hold
   * (milliseconds) and their results are ignored.
   */
  cancel(): void {
    this.endRun()?.reject(new Error('Cancelled'));
  }

  /** Nothing more is sent for the run, so whatever was let go of during it can be freed. */
  private endRun(): ActiveRun | null {
    const run = this.active;
    const keep = this.keepAfterRun;
    this.active = null;
    this.keepAfterRun = null;
    if (keep) this.releaseMeshesExcept(keep.key);
    return run;
  }

  dispose(): void {
    this.broken = true;
    this.cancel();
    for (const slot of this.slots) slot.worker.terminate();
    this.slots.length = 0;
  }

  private sendNext(slot: Slot): void {
    const run = this.active;
    if (!run || run.next >= run.tiles.length) return;
    const tileId = run.next++;
    slot.worker.postMessage({ type: 'tile', runId: run.id, tileId, ...run.tiles[tileId] });
  }

  private fail(error: Error): void {
    const run = this.active;
    this.active = null;
    this.keepAfterRun = null;
    this.dispose();
    run?.reject(error);
  }

  private receive(slot: Slot, value: unknown): void {
    const response = value as KernelTileResponse | null;
    if (typeof response !== 'object' || response === null || (response.type !== 'tile' && response.type !== 'error')) {
      this.fail(workerFailure('Kernel tile worker returned a malformed response'));
      return;
    }
    if (response.type === 'error') {
      // A trapped instance cannot be reused, whichever run it was working on.
      const cause = parseFailureCause(response.diagnostic);
      this.fail(cause ? new DiagnosedError(response.message, cause) : new Error(response.message));
      return;
    }
    const run = this.active;
    if (!run || response.runId !== run.id) return;
    if (!isTileResult(response, run) || run.results[response.tileId]) {
      this.fail(workerFailure('Kernel tile worker returned a malformed response'));
      return;
    }
    run.results[response.tileId] = response;
    run.triangles += response.triCount;
    run.completed++;
    try {
      assertGenerationOutputBudget(run.triangles);
    } catch (error) {
      // Too large a result is the request's fault, not the pool's.
      this.endRun();
      run.reject(error as Error);
      return;
    }
    run.onProgress(run.completed, run.tiles.length);
    if (run.completed === run.tiles.length) {
      this.endRun();
      run.resolve(run.results);
      return;
    }
    try {
      this.sendNext(slot);
    } catch (error) {
      this.fail(workerFailure(error instanceof Error ? error.message : 'Could not send a kernel tile'));
    }
  }
}

export interface MergedTiles {
  positions: Float32Array;
  normals: Float32Array;
  vertexNormals: Float32Array;
  triCount: number;
  /** The tiles themselves, in order: a second copy of the mesh that cost nothing to make. */
  parts: MeshPart[];
}

/** Concatenate tiles in tile order. */
export function mergeKernelTiles(tiles: readonly KernelTileResult[]): MergedTiles {
  const filled = tiles.filter((tile) => tile.triCount > 0);
  const triCount = filled.reduce((sum, tile) => sum + tile.triCount, 0);
  assertGenerationOutputBudget(triCount);
  const positions = new Float32Array(triCount * 9);
  const normals = new Float32Array(triCount * 3);
  const vertexNormals = new Float32Array(triCount * 9);
  let at = 0;
  for (const tile of filled) {
    positions.set(tile.positions, at * 9);
    normals.set(tile.normals, at * 3);
    vertexNormals.set(tile.vertexNormals, at * 9);
    at += tile.triCount;
  }
  return { positions, normals, vertexNormals, triCount, parts: filled.map((tile) => ({ positions: tile.positions, normals: tile.normals })) };
}

/** Stands for the distance to the surface, in mm, at a sample away from it. */
const FAR = 1e6;

/**
 * Join `samples` tiles into one field, x fastest: exact at both ends of every
 * grid edge that crosses the surface, and `FAR` inside or outside elsewhere.
 */
export function mergeKernelSamples(tiles: readonly KernelTileResult[], gridCells: Vec3): Float32Array {
  const [nx, ny, nz] = gridCells;
  const field = new Float32Array((nx + 1) * (ny + 1) * (nz + 1));
  const plan = planKernelTiles(gridCells);
  // Tiles share the samples of their common faces, and only one of them may
  // see the crossing there, so exact values go in after every sign.
  for (const exact of [false, true]) {
    plan.forEach(({ origin: [ox, oy, oz], cells: [cx, cy, cz] }, tileId) => {
      const samples = tiles[tileId].samples;
      if (!samples) throw workerFailure('Kernel tile worker returned no samples');
      let next = 0;
      for (let z = 0; z <= cz; z++) {
        for (let y = 0; y <= cy; y++) {
          const at = z * KERNEL_TILE_SAMPLES + y;
          const row = ox + (nx + 1) * (oy + y + (ny + 1) * (oz + z));
          if (!exact) {
            const word = samples.signs[at];
            for (let x = 0; x <= cx; x++) field[row + x] = (word >>> x) & 1 ? -FAR : FAR;
            continue;
          }
          for (let word = samples.beside[at]; word !== 0; word &= word - 1) {
            field[row + 31 - Math.clz32(word & -word)] = samples.values[next++];
          }
        }
      }
    });
  }
  return field;
}
