// The field on one plane, fast enough to follow a slider and separate from the
// full mesh. One sampler owns one worker; dispose it with the view.
//
//   const sampler = new CutPlaneSampler();
//   const image = await sampler.sample({ scene, mesh, plane }, abort.signal);
//
// `values` holds one number per sample, row by row: millimetres to the material
// surface, negative inside. Within one and a half samples of the surface it is
// the exact field, so edges can be antialiased from it; farther away only the
// sign is meaningful.
import type { TriangleMesh } from '../../geometry/stl-parser';
import { meshKeyFor } from '../../utils/mesh-key';
import {
  MAX_CUT_PLANE_SAMPLES,
  type CutPlane,
  type CutPlaneMessage,
  type CutPlaneResponse,
  type CutPlaneScene,
} from './cut-plane-types';

export type { CutPlane, CutPlaneScene } from './cut-plane-types';

export interface CutPlaneRequest {
  scene: CutPlaneScene;
  /** The imported mesh, required when `scene.shape` is null. */
  mesh: TriangleMesh | null;
  plane: CutPlane;
}

export interface CutPlaneImage {
  values: Float32Array;
  width: number;
  height: number;
  /** `cpu` is the TypeScript fallback, about a hundred times slower: ask it for fewer samples. */
  backend: 'wasm' | 'cpu';
}

export interface CutPlaneWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
  postMessage(message: CutPlaneMessage): void;
  terminate(): void;
}

type Pending = CutPlaneRequest & {
  id: number;
  resolve: (image: CutPlaneImage | null) => void;
  reject: (error: Error) => void;
  release: () => void;
};

function settle(pending: Pending | null, image: CutPlaneImage | null): void {
  pending?.release();
  pending?.resolve(image);
}

function createCutPlaneWorker(): CutPlaneWorkerLike {
  return new Worker(new URL('./cut-plane-worker.ts', import.meta.url), { type: 'module' }) as unknown as CutPlaneWorkerLike;
}

function checkPlane({ origin, u, v, width, height }: CutPlane): void {
  if (![...origin, ...u, ...v].every(Number.isFinite)) throw new Error('A cut plane needs finite coordinates');
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_CUT_PLANE_SAMPLES) {
    throw new Error('A cut plane needs a positive, bounded sample count');
  }
}

export class CutPlaneSampler {
  private worker: CutPlaneWorkerLike | null = null;
  private sentMesh: number | null = null;
  private lastId = 0;
  private running: Pending | null = null;
  private queued: Pending | null = null;
  private readonly createWorker: () => CutPlaneWorkerLike;

  constructor(createWorker: () => CutPlaneWorkerLike = createCutPlaneWorker) {
    this.createWorker = createWorker;
  }

  /**
   * Call once per slider step. The cut being computed is finished and drawn,
   * then the newest one after it starts; calls in between resolve to null, as
   * does a call whose signal aborts. A steady drag therefore keeps drawing.
   */
  async sample(request: CutPlaneRequest, signal?: AbortSignal): Promise<CutPlaneImage | null> {
    checkPlane(request.plane);
    if (!request.scene.shape && !request.mesh) throw new Error('A cut plane needs a shape or a mesh');
    if (signal?.aborted) return null;
    return new Promise((resolve, reject) => {
      const id = ++this.lastId;
      const abort = () => this.abort(id);
      signal?.addEventListener('abort', abort, { once: true });
      settle(this.queued, null);
      this.queued = { ...request, id, resolve, reject, release: () => signal?.removeEventListener('abort', abort) };
      this.startNext();
    });
  }

  dispose(): void {
    settle(this.running, null);
    settle(this.queued, null);
    this.running = null;
    this.queued = null;
    this.drop();
  }

  private abort(id: number): void {
    if (this.queued?.id === id) {
      settle(this.queued, null);
      this.queued = null;
    } else if (this.running?.id === id) {
      this.worker?.postMessage({ type: 'cancel', id });
      settle(this.running, null);
      this.running = null;
      this.startNext();
    }
  }

  private startNext(): void {
    const next = this.queued;
    if (this.running || !next) return;
    this.queued = null;
    this.running = next;
    const { id, scene, plane, mesh } = next;
    try {
      const worker = this.ensureWorker();
      const meshKey = scene.shape || !mesh ? null : meshKeyFor(mesh);
      const send = meshKey !== null && meshKey !== this.sentMesh && mesh;
      worker.postMessage({
        type: 'cut',
        id,
        scene,
        plane,
        meshKey,
        ...(send ? { mesh: { key: meshKey, positions: mesh.positions, normals: mesh.normals, triCount: mesh.triCount } } : {}),
      });
      if (send) this.sentMesh = meshKey;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : 'Could not start the cut plane');
    }
  }

  private fail(message: string): void {
    const failed = this.running;
    this.running = null;
    // The next cut starts afresh, whatever state this worker was left in.
    this.drop();
    failed?.release();
    failed?.reject(new Error(message));
    this.startNext();
  }

  private drop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.sentMesh = null;
  }

  private ensureWorker(): CutPlaneWorkerLike {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    this.worker = worker;
    worker.onmessage = (event) => {
      if (this.worker === worker) this.receive(event.data as CutPlaneResponse);
    };
    worker.onerror = () => {
      if (this.worker === worker) this.fail('The cut plane worker failed');
    };
    worker.onmessageerror = () => {
      if (this.worker === worker) this.fail('The cut plane worker returned an unreadable response');
    };
    return worker;
  }

  private receive(response: CutPlaneResponse): void {
    const running = this.running;
    // A cancelled cut may still reply: ignore it.
    if (!running || response?.id !== running.id) return;
    if (response.type === 'error') {
      this.fail(response.message);
      return;
    }
    const { width, height } = running.plane;
    if (response.type !== 'cut' || !(response.values instanceof Float32Array) || response.values.length !== width * height) {
      this.fail('The cut plane worker returned a malformed response');
      return;
    }
    this.running = null;
    settle(running, { values: response.values, width, height, backend: response.backend });
    this.startNext();
  }
}
