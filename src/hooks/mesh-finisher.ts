// Page side of finish-worker.ts. One worker serves drafts and finished results.
import { creasedVertexNormals } from '../geometry/display-normals';
import { meshVolumeMm3 } from '../geometry/mesh-stats';
import type { FinishRequest, FinishResponse, MeshTopology } from '../workers/finish-worker';

export type { MeshTopology };

export interface FinishedMesh {
  positions: Float32Array;
  vertexNormals: Float32Array;
  volumeMm3: number;
}

export interface FinishWorkerLike {
  onmessage: ((event: { data: FinishResponse }) => void) | null;
  onerror: ((event: { preventDefault?: () => void }) => void) | null;
  postMessage(message: FinishRequest, transfer: Transferable[]): void;
  terminate(): void;
}

interface Waiting {
  triCount: number;
  resolve: (mesh: FinishedMesh) => void;
  reject: (reason: Error) => void;
}

export class MeshFinisher {
  private worker: FinishWorkerLike | null = null;
  private lastId = 0;
  private readonly waiting = new Map<number, Waiting>();
  private readonly topology = new Map<number, (topology: MeshTopology) => void>();
  private readonly createWorker: () => FinishWorkerLike;

  constructor(createWorker: () => FinishWorkerLike) {
    this.createWorker = createWorker;
  }

  /**
   * Smooth normals and volume of a mesh. Takes ownership of `positions` and
   * hands them back. The count of pieces and voids follows later; with
   * 'when-idle' a newer mesh asked for the same way replaces it.
   */
  finish(
    positions: Float32Array,
    triCount: number,
    count?: { when: 'now' | 'when-idle'; report: (topology: MeshTopology) => void },
  ): Promise<FinishedMesh> {
    const id = ++this.lastId;
    if (count) this.topology.set(id, count.report);
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { triCount, resolve, reject });
      try {
        this.ensureWorker().postMessage({ id, positions, triCount, topology: count?.when ?? 'none' }, [positions.buffer]);
      } catch {
        this.waiting.delete(id);
        // No worker: small meshes only take a moment here.
        if (positions.length === 0) reject(new Error('The mesh could not be prepared for display'));
        else resolve({ positions, vertexNormals: creasedVertexNormals(positions, triCount), volumeMm3: meshVolumeMm3({ positions, triCount }) });
      }
    });
  }

  dispose(): void {
    this.fail();
  }

  private ensureWorker(): FinishWorkerLike {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    this.worker = worker;
    worker.onmessage = ({ data }) => {
      if (data.type === 'topology') {
        this.topology.get(data.id)?.(data.topology);
        // Older ones were replaced and will not be counted any more.
        for (const id of this.topology.keys()) if (id <= data.id) this.topology.delete(id);
        return;
      }
      const request = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if (data.type === 'failed') request?.reject(new Error('The mesh could not be prepared for display'));
      else request?.resolve({ positions: data.positions, vertexNormals: data.vertexNormals, volumeMm3: data.volumeMm3 });
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      this.fail();
    };
    return worker;
  }

  private fail(): void {
    this.worker?.terminate();
    this.worker = null;
    this.topology.clear();
    const stranded = [...this.waiting.values()];
    this.waiting.clear();
    for (const { reject } of stranded) reject(new Error('The mesh could not be prepared for display'));
  }
}

/** The page's finisher. Its worker starts with the first mesh. */
export const meshFinisher = new MeshFinisher(() => new Worker(
  new URL('../workers/finish-worker.ts', import.meta.url),
  { type: 'module' },
) as unknown as FinishWorkerLike);
