// Runs drafts one at a time and always works towards the newest settings.
//
// A draft that is nearly done when the settings change is allowed to finish, so
// the picture keeps moving while a slider is dragged; one that has been running
// for a while is dropped. Once the settings rest, a finer draft replaces it.
import type { WorkerMessage } from '../workers/lattice-worker';
import { trackFailureCause } from '../analytics';
import type { DraftProblem } from '../store/useDraft';
import {
  GenerationWorkerController,
  type GenerationResultResponse,
  type GenerationWorkerLike,
} from './generation-worker-controller';
import {
  clampToRange,
  FIRST_DRAFT_RESOLUTION,
  LIVE_DRAFT_MS,
  resolutionForTime,
  SETTLED_DRAFT_MS,
  type DraftRange,
} from './draft-plan';

export interface DraftJob {
  key: string;
  modelKey: string;
  /** Jobs that cost about the same per voxel share what was measured. */
  costKey: string;
  range: DraftRange;
  keepsThinFeatures: boolean;
  /** Builds the message now, not when the job was queued: buffers are copied for each run. */
  message: (resolution: number) => { message: WorkerMessage; transfer: Transferable[] };
}

export interface DraftRunnerHost {
  lease(): GenerationWorkerLike;
  now(): number;
  schedule(task: () => void, delayMs: number): unknown;
  unschedule(handle: unknown): void;
  onPending(key: string | null): void;
  onDraft(job: DraftJob, result: GenerationResultResponse, resolution: number): void;
  onProblem(job: DraftJob, reason: DraftProblem): void;
}

/** Collects the changes of one gesture or keystroke into one run. */
const START_DELAY_MS = 25;
/** A run this old gives way to newer settings. */
const PATIENCE_MS = 320;
/** The settings have come to rest. */
const SETTLE_MS = 350;
/** Nobody waits longer than this for a preview. */
export const GIVE_UP_MS = 9000;
/** A finer draft must be worth another run. */
const REFINE_GAIN = 1.2;

export class DraftRunner {
  private readonly host: DraftRunnerHost;
  private readonly controller = new GenerationWorkerController();
  private wanted: DraftJob | null = null;
  private running: { job: DraftJob; resolution: number; startedAt: number } | null = null;
  private shown: { key: string; resolution: number } | null = null;
  private timer: unknown = null;
  private limit: unknown = null;
  private readonly measured = new Map<string, { resolution: number; elapsedMs: number }>();
  private lastMeasured: { resolution: number; elapsedMs: number } | null = null;

  constructor(host: DraftRunnerHost) {
    this.host = host;
  }

  /** Work towards this job, or stop when null. */
  want(job: DraftJob | null): void {
    if (job && job.key === this.wanted?.key && job.range.max === this.wanted.range.max) return;
    this.wanted = job;
    this.clearTimer();
    if (!job) {
      this.abandon();
      this.shown = null;
      return;
    }
    this.host.onPending(job.key);
    if (!this.running) {
      this.later(() => this.start(), START_DELAY_MS);
      return;
    }
    const age = this.host.now() - this.running.startedAt;
    if (this.running.job.modelKey !== job.modelKey || age >= PATIENCE_MS) {
      this.abandon();
      this.later(() => this.start(), START_DELAY_MS);
    } else {
      this.later(() => { this.abandon(); this.start(); }, PATIENCE_MS - age);
    }
  }

  get idle(): boolean {
    return this.wanted === null;
  }

  dispose(): void {
    this.want(null);
    this.controller.dispose();
  }

  private start(refining = false): void {
    this.clearTimer();
    const job = this.wanted;
    if (!job) return;
    const resolution = this.resolutionFor(job, refining ? SETTLED_DRAFT_MS : LIVE_DRAFT_MS);
    if (refining && resolution < (this.shown?.resolution ?? 0) * REFINE_GAIN) return;

    let worker: GenerationWorkerLike;
    try {
      worker = this.host.lease();
    } catch {
      this.settle(job, 'failed');
      return;
    }
    this.running = { job, resolution, startedAt: this.host.now() };
    this.controller.start(worker, {
      onProgress: () => undefined,
      onResult: (result) => this.finished(result),
      onFailure: (_message, cause) => {
        trackFailureCause(cause);
        this.failed('failed');
      },
    });
    this.limit = this.host.schedule(() => this.failed('too-slow'), GIVE_UP_MS);
    try {
      const { message, transfer } = job.message(resolution);
      this.controller.post(message, transfer);
    } catch {
      // No memory for this run's copy of the part.
      this.failed('failed');
    }
  }

  private resolutionFor(job: DraftJob, targetMs: number): number {
    const measured = this.measured.get(job.costKey) ?? this.lastMeasured;
    return clampToRange(measured ? resolutionForTime(measured, targetMs) : FIRST_DRAFT_RESOLUTION, job.range);
  }

  private finished(result: GenerationResultResponse): void {
    const run = this.running;
    if (!run) return;
    this.clearRun();
    this.lastMeasured = { resolution: run.resolution, elapsedMs: this.host.now() - run.startedAt };
    this.measured.set(run.job.costKey, this.lastMeasured);
    const current = this.wanted?.key === run.job.key;
    if (result.triCount === 0) {
      if (current) this.settle(run.job, 'empty');
    } else {
      this.shown = { key: run.job.key, resolution: run.resolution };
      this.host.onDraft(run.job, result, run.resolution);
    }
    if (!current) {
      this.start();
      return;
    }
    if (result.triCount === 0) return;
    this.host.onPending(null);
    this.later(() => this.start(true), SETTLE_MS);
  }

  private failed(reason: DraftProblem): void {
    const run = this.running;
    if (!run) return;
    this.abandon();
    // A finer second draft that fails leaves the first one standing.
    if (this.shown?.key === run.job.key) return;
    if (this.wanted?.key === run.job.key) this.settle(run.job, reason);
    else this.start();
  }

  private settle(job: DraftJob, reason: DraftProblem): void {
    this.host.onPending(null);
    this.host.onProblem(job, reason);
  }

  private abandon(): void {
    this.controller.dispose();
    this.clearRun();
  }

  private clearRun(): void {
    if (this.limit !== null) this.host.unschedule(this.limit);
    this.limit = null;
    this.running = null;
  }

  private later(task: () => void, delayMs: number): void {
    this.clearTimer();
    this.timer = this.host.schedule(() => { this.timer = null; task(); }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.host.unschedule(this.timer);
    this.timer = null;
  }
}
