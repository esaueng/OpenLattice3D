import { parseFailureCause, type FailureCause } from '../utils/failure-cause';
import type { MeshPart, TileBackend } from '../workers/tile-types';

const BACKENDS: readonly unknown[] = ['cpu-single', 'cpu-tiled', 'wasm-tiled'] satisfies TileBackend[];

export type GenerationProgressResponse = {
  type: 'progress';
  progress: number;
  message: string;
  transient?: boolean;
  /** A fixed cause for a recovered internal failure (a tile worker fell back to one thread). */
  diagnostic?: FailureCause;
};

export type GenerationResultResponse = {
  type: 'result';
  positions: Float32Array;
  normals: Float32Array;
  triCount: number;
  backend?: TileBackend;
  vertexNormals?: Float32Array;
  validationPositions?: Float32Array;
  validationNormals?: Float32Array;
  validationParts?: MeshPart[];
  surfaceSamplePositions?: Float32Array;
  surfaceSampleNormals?: Float32Array;
  surfaceSampleHoleScales?: Float32Array;
  thinFilterSkipped?: string;
};

export type GenerationErrorResponse = {
  type: 'error';
  message: string;
  /** A fixed cause the worker classified locally; never the error text itself. */
  diagnostic?: FailureCause;
};

export type GenerationResponse = GenerationProgressResponse | GenerationResultResponse | GenerationErrorResponse;

export type WorkerErrorLike = {
  message?: string;
  /** Set when no worker could be started, rather than a running one crashing. */
  starting?: boolean;
  preventDefault?: () => void;
};

export interface GenerationWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: WorkerErrorLike) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface GenerationWorkerCallbacks {
  onProgress(response: GenerationProgressResponse): void;
  onResult(response: GenerationResultResponse): void;
  /** `cause` is 'worker' when the worker itself failed, or a cause the worker reported. */
  onFailure(message: string, cause?: FailureCause): void;
  /** Called first when a running worker crashed. Return true to recover; `onFailure` is then not called. */
  onCrash?(message: string): boolean;
}

type ActiveSession = {
  id: number;
  worker: GenerationWorkerLike;
  callbacks: GenerationWorkerCallbacks;
};

function optionalFloat32Array(value: unknown): boolean {
  return value === undefined || value instanceof Float32Array;
}

/** Absent, or pieces that add up to exactly the reported mesh. */
function validParts(value: unknown, triCount: number): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  let triangles = 0;
  for (const part of value as (Partial<MeshPart> | null)[]) {
    if (!(part?.positions instanceof Float32Array) || !(part.normals instanceof Float32Array)) return false;
    if (part.positions.length !== part.normals.length * 3) return false;
    triangles += part.normals.length / 3;
  }
  return triangles === triCount;
}

export function parseGenerationResponse(value: unknown): GenerationResponse | null {
  if (typeof value !== 'object' || value === null) return null;
  const response = value as Record<string, unknown>;
  if (response.type === 'progress') {
    if (
      typeof response.progress !== 'number'
      || !Number.isFinite(response.progress)
      || response.progress < 0
      || response.progress > 1
      || typeof response.message !== 'string'
      || (response.transient !== undefined && typeof response.transient !== 'boolean')
      || (response.diagnostic !== undefined && !parseFailureCause(response.diagnostic))
    ) return null;
    return response as GenerationProgressResponse;
  }
  if (response.type === 'error') {
    if (typeof response.message !== 'string' || response.message.trim().length === 0) return null;
    const diagnostic = parseFailureCause(response.diagnostic);
    return diagnostic ? { type: 'error', message: response.message, diagnostic } : { type: 'error', message: response.message };
  }
  if (response.type !== 'result') return null;
  if (
    !(response.positions instanceof Float32Array)
    || !(response.normals instanceof Float32Array)
    || !Number.isInteger(response.triCount)
    || (response.triCount as number) < 0
    || response.positions.length < (response.triCount as number) * 9
    || response.normals.length < (response.triCount as number) * 3
    || !optionalFloat32Array(response.vertexNormals)
    || !optionalFloat32Array(response.validationPositions)
    || !optionalFloat32Array(response.validationNormals)
    || (response.vertexNormals instanceof Float32Array && response.vertexNormals.length < (response.triCount as number) * 9)
    || (response.validationPositions instanceof Float32Array && response.validationPositions.length < (response.triCount as number) * 9)
    || (response.validationNormals instanceof Float32Array && response.validationNormals.length < (response.triCount as number) * 3)
    || !validParts(response.validationParts, response.triCount as number)
    || !optionalFloat32Array(response.surfaceSamplePositions)
    || !optionalFloat32Array(response.surfaceSampleNormals)
    || !optionalFloat32Array(response.surfaceSampleHoleScales)
    || (response.thinFilterSkipped !== undefined && typeof response.thinFilterSkipped !== 'string')
    || (response.backend !== undefined && !BACKENDS.includes(response.backend))
  ) return null;
  return response as unknown as GenerationResultResponse;
}

export class GenerationWorkerController {
  private nextId = 0;
  private active: ActiveSession | null = null;
  private readonly schedule: (task: () => void, delayMs: number) => unknown;

  constructor(
    schedule: (task: () => void, delayMs: number) => unknown = (task, delayMs) => setTimeout(task, delayMs),
  ) {
    this.schedule = schedule;
  }

  get isActive(): boolean {
    return this.active !== null;
  }

  start(worker: GenerationWorkerLike, callbacks: GenerationWorkerCallbacks): number {
    this.terminateActive();
    const session: ActiveSession = { id: ++this.nextId, worker, callbacks };
    this.active = session;
    worker.onmessage = (event) => this.handleMessage(session, event.data);
    worker.onerror = (event) => {
      event.preventDefault?.();
      const detail = typeof event.message === 'string' && event.message.trim()
        ? `: ${event.message.trim()}`
        : '';
      if (event.starting) this.fail(session, `Could not start generation worker${detail}`, 'worker');
      else this.fail(session, `Generation worker crashed${detail}`, 'worker', true);
    };
    worker.onmessageerror = () => {
      this.fail(session, 'Generation worker returned an unreadable response', 'worker');
    };
    return session.id;
  }

  post(message: unknown, transfer: Transferable[] = []): void {
    const session = this.active;
    if (!session) throw new Error('No active generation worker');
    try {
      session.worker.postMessage(message, transfer);
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : '';
      this.fail(session, `Could not start generation worker${detail}`, 'worker');
    }
  }

  /** End the run as failed because its request could not be put together. */
  abort(message: string, cause?: FailureCause): void {
    if (this.active) this.fail(this.active, message, cause);
  }

  cancel(cancelMessage: unknown, terminateDelayMs = 50): boolean {
    const session = this.active;
    if (!session) return false;
    this.active = null;
    this.nextId++;
    try {
      session.worker.postMessage(cancelMessage);
    } catch {
      // The session is already invalidated; termination below is the fail-safe.
    } finally {
      this.schedule(() => session.worker.terminate(), terminateDelayMs);
    }
    return true;
  }

  dispose(): void {
    this.terminateActive();
    this.nextId++;
  }

  private handleMessage(session: ActiveSession, value: unknown): void {
    if (!this.isCurrent(session)) return;
    const response = parseGenerationResponse(value);
    if (!response) {
      this.fail(session, 'Generation worker returned a malformed response', 'worker');
      return;
    }
    if (response.type === 'progress') {
      session.callbacks.onProgress(response);
      return;
    }
    if (response.type === 'error') {
      this.fail(session, `Generation failed: ${response.message}`, response.diagnostic);
      return;
    }
    this.active = null;
    session.worker.terminate();
    session.callbacks.onResult(response);
  }

  private fail(session: ActiveSession, message: string, cause?: FailureCause, crashed = false): void {
    if (!this.isCurrent(session)) return;
    this.active = null;
    session.worker.terminate();
    if (crashed && session.callbacks.onCrash?.(message)) return;
    if (cause) session.callbacks.onFailure(message, cause);
    else session.callbacks.onFailure(message);
  }

  private isCurrent(session: ActiveSession): boolean {
    return this.active?.id === session.id && this.active.worker === session.worker;
  }

  private terminateActive(): void {
    const session = this.active;
    this.active = null;
    if (session) session.worker.terminate();
  }
}
