// Keeps one generation worker alive between runs.
//
// GenerationWorkerController treats a worker as belonging to a single run and
// ends every run with terminate(). This hands it a lease on a shared worker
// with the same interface: ending a lease cancels the run and keeps the worker,
// unless the worker does not come back in time, in which case it is terminated
// for real, exactly as before.
import type { WorkerMessage, WorkerIdleMessage } from '../workers/lattice-worker';
import type { GenerationWorkerLike, WorkerErrorLike } from './generation-worker-controller';

/** How long a cancelled worker may take to become idle. A kernel run needs a few milliseconds. */
export const CANCEL_GRACE_MS = 100;

type Queued = { message: unknown; transfer: Transferable[] };

class Lease implements GenerationWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: WorkerErrorLike) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  readonly queue: Queued[] = [];
  ended = false;
  private readonly engine: GenerationEngine;

  constructor(engine: GenerationEngine) {
    this.engine = engine;
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.engine.send(this, { message, transfer });
  }

  terminate(): void {
    this.engine.end(this);
  }
}

function isIdle(value: unknown): value is WorkerIdleMessage {
  return typeof value === 'object' && value !== null && (value as WorkerIdleMessage).type === 'idle';
}

export class GenerationEngine {
  private worker: GenerationWorkerLike | null = null;
  /** The lease whose run the worker is on; it may have ended while the worker winds down. */
  private running: Lease | null = null;
  private waiting: Lease | null = null;
  private watchdog: unknown = null;
  private readonly createWorker: () => GenerationWorkerLike;
  private readonly schedule: (task: () => void, delayMs: number) => unknown;
  private readonly unschedule: (handle: unknown) => void;

  constructor(
    createWorker: () => GenerationWorkerLike,
    schedule: (task: () => void, delayMs: number) => unknown = (task, delayMs) => setTimeout(task, delayMs),
    unschedule: (handle: unknown) => void = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  ) {
    this.createWorker = createWorker;
    this.schedule = schedule;
    this.unschedule = unschedule;
  }

  /** A worker for one run. Throws if none can be created. */
  lease(): GenerationWorkerLike {
    this.ensureWorker();
    const lease = new Lease(this);
    this.waiting = lease;
    return lease;
  }

  /** Warm the worker up, and pack an imported mesh, before the first run needs it. */
  prepare(message: Omit<WorkerMessage, 'type'>, transfer: Transferable[] = []): void {
    if (this.running) return;
    try {
      this.ensureWorker().postMessage({ ...message, type: 'prepare' } satisfies WorkerMessage, transfer);
    } catch {
      // Only a head start; the run itself reports a worker that cannot start.
      this.drop();
    }
  }

  dispose(): void {
    if (this.running) this.running.ended = true;
    this.running = null;
    this.waiting = null;
    this.drop();
  }

  send(lease: Lease, item: Queued): void {
    if (lease.ended) return;
    if (this.running === lease) {
      this.worker?.postMessage(item.message, item.transfer);
      return;
    }
    lease.queue.push(item);
    // The previous run is still winding down; idle or the watchdog flushes this.
    if (!this.running) this.flush();
  }

  end(lease: Lease): void {
    if (lease.ended) return;
    lease.ended = true;
    if (this.waiting === lease) this.waiting = null;
    if (this.running !== lease || this.watchdog !== null) return;
    try {
      this.worker?.postMessage({ type: 'cancel' } satisfies WorkerMessage);
    } catch {
      // The watchdog below replaces the worker.
    }
    this.watchdog = this.schedule(() => {
      this.watchdog = null;
      this.running = null;
      this.drop();
      this.flush();
    }, CANCEL_GRACE_MS);
  }

  private flush(): void {
    const lease = this.waiting;
    if (!lease || lease.queue.length === 0) return;
    this.waiting = null;
    this.running = lease;
    const worker = this.ensureWorker();
    for (const { message, transfer } of lease.queue.splice(0)) worker.postMessage(message, transfer);
  }

  private ensureWorker(): GenerationWorkerLike {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    this.worker = worker;
    worker.onmessage = (event) => {
      if (this.worker !== worker) return;
      if (isIdle(event.data)) {
        this.settle(event.data.keep);
        return;
      }
      if (this.running && !this.running.ended) this.running.onmessage?.(event);
    };
    worker.onerror = (event) => {
      if (this.worker !== worker) return;
      const lease = this.running;
      event.preventDefault?.();
      this.settle(false);
      if (lease && !lease.ended) lease.onerror?.(event);
    };
    worker.onmessageerror = (event) => {
      if (this.worker !== worker) return;
      const lease = this.running;
      this.settle(false);
      if (lease && !lease.ended) lease.onmessageerror?.(event);
    };
    return worker;
  }

  /** The run is over: keep or replace the worker, then start the next run if one waits. */
  private settle(keep: boolean): void {
    if (this.watchdog !== null) this.unschedule(this.watchdog);
    this.watchdog = null;
    this.running = null;
    if (!keep) this.drop();
    this.flush();
  }

  private drop(): void {
    if (this.watchdog !== null) this.unschedule(this.watchdog);
    this.watchdog = null;
    this.worker?.terminate();
    this.worker = null;
  }
}
