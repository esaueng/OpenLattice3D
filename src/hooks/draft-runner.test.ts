import { describe, expect, it, vi } from 'vitest';
import { trackFailureCause } from '../analytics';
import type { WorkerMessage } from '../workers/lattice-worker';
import { DraftRunner, GIVE_UP_MS, type DraftJob } from './draft-runner';
import type { GenerationWorkerLike } from './generation-worker-controller';

vi.mock('../analytics', () => ({ trackFailureCause: vi.fn() }));

class FakeWorker implements GenerationWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  message: WorkerMessage | null = null;
  terminated = false;
  postMessage(message: unknown): void { this.message = message as WorkerMessage; }
  terminate(): void { this.terminated = true; }
}

/** A clock and a line of workers that finish only when told to. */
function setup() {
  let now = 0;
  let tasks: { at: number; task: () => void }[] = [];
  const workers: FakeWorker[] = [];
  const drafts: { key: string; resolution: number }[] = [];
  const problems: string[] = [];
  let pending: string | null = null;
  const runner = new DraftRunner({
    lease: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
    now: () => now,
    schedule: (task, delayMs) => { const entry = { at: now + delayMs, task }; tasks.push(entry); return entry; },
    unschedule: (handle) => { tasks = tasks.filter((entry) => entry !== handle); },
    onPending: (key) => { pending = key; },
    onDraft: (job, _result, resolution) => drafts.push({ key: job.key, resolution }),
    onProblem: (job, reason) => problems.push(`${job.key}: ${reason}`),
  });
  const wait = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = tasks.filter((entry) => entry.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      tasks = tasks.filter((entry) => entry !== due);
      now = due.at;
      due.task();
    }
    now = end;
  };
  const finish = (triCount = 1) => workers.at(-1)!.onmessage?.({
    data: { type: 'result', positions: new Float32Array(9 * triCount), normals: new Float32Array(3 * triCount), triCount, backend: 'cpu-single' },
  });
  const working = () => {
    const worker = workers.at(-1);
    return worker && !worker.terminated && worker.onmessage ? worker.message : null;
  };
  return { runner, wait, finish, working, workers, drafts, problems, pending: () => pending };
}

function job(key: string, extra: Partial<DraftJob> = {}): DraftJob {
  return {
    key,
    modelKey: 'part',
    costKey: 'gyroid',
    range: { min: 50, max: 200 },
    keepsThinFeatures: false,
    message: (resolution) => ({ message: { type: 'generate', resolution, meshKey: key } as unknown as WorkerMessage, transfer: [] }),
    ...extra,
  };
}

describe('live drafts', () => {
  it('make a quick draft first and a finer one once the settings rest', () => {
    const t = setup();
    t.runner.want(job('a'));
    expect(t.pending()).toBe('a');
    t.wait(30);
    expect(t.working()?.resolution).toBe(88);
    t.wait(100);
    t.finish();
    expect(t.pending()).toBeNull();
    t.wait(360);
    // 105 ms at 88 leaves room for a finer draft within 450 ms.
    expect(t.working()?.resolution).toBe(143);
    t.wait(400);
    t.finish();
    expect(t.drafts).toEqual([{ key: 'a', resolution: 88 }, { key: 'a', resolution: 143 }]);
    t.wait(5000);
    expect(t.workers).toHaveLength(2);
  });

  it('collect the steps of a drag into one run', () => {
    const t = setup();
    for (const key of ['a', 'b', 'c']) { t.runner.want(job(key)); t.wait(10); }
    t.wait(30);
    expect(t.workers).toHaveLength(1);
    expect(t.working()?.meshKey).toBe('c');
  });

  it('let a run that is nearly done finish, then go straight to the newest settings', () => {
    const t = setup();
    t.runner.want(job('a'));
    t.wait(125);
    t.runner.want(job('b'));
    t.runner.want(job('c'));
    t.wait(50);
    expect(t.working()?.meshKey).toBe('a');
    t.finish();
    expect(t.drafts.map((draft) => draft.key)).toEqual(['a']);
    expect(t.working()?.meshKey).toBe('c');
    expect(t.pending()).toBe('c');
  });

  it('drop a run that keeps newer settings waiting', () => {
    const t = setup();
    t.runner.want(job('a'));
    t.wait(125);
    t.runner.want(job('b'));
    t.wait(300);
    expect(t.workers[0].terminated).toBe(true);
    expect(t.working()?.meshKey).toBe('b');
    expect(t.drafts).toEqual([]);
  });

  it('drop a run of another part at once', () => {
    const t = setup();
    t.runner.want(job('a'));
    t.wait(30);
    t.runner.want(job('b', { modelKey: 'other part' }));
    expect(t.workers[0].terminated).toBe(true);
    t.wait(30);
    expect(t.working()?.meshKey).toBe('b');
  });

  it('start over when the same shape is wanted at another detail', () => {
    const t = setup();
    t.runner.want(job('a', { range: { min: 50, max: 120 } }));
    t.wait(125);
    t.finish();
    t.runner.want(job('a', { range: { min: 50, max: 60 } }));
    t.wait(30);
    expect(t.working()?.resolution).toBe(60);
    t.finish();
    expect(t.drafts.map((draft) => draft.resolution)).toEqual([88, 60]);
    // Wanting the same again changes nothing.
    t.runner.want(job('a', { range: { min: 50, max: 60 } }));
    t.wait(5000);
    expect(t.workers).toHaveLength(2);
  });

  it('stop when nothing is wanted, and ignore what still arrives', () => {
    const t = setup();
    t.runner.want(job('a'));
    t.wait(30);
    const { onmessage } = t.workers[0];
    t.runner.want(null);
    expect(t.runner.idle).toBe(true);
    onmessage?.({ data: { type: 'result', positions: new Float32Array(9), normals: new Float32Array(3), triCount: 1, backend: 'cpu-single' } });
    t.wait(20_000);
    expect(t.drafts).toEqual([]);
    expect(t.problems).toEqual([]);
    expect(t.workers).toHaveLength(1);
  });

  it('say why there is no draft: too slow, empty, or failed', () => {
    const t = setup();
    t.runner.want(job('slow'));
    t.wait(GIVE_UP_MS + 100);
    t.runner.want(job('empty'));
    t.wait(30);
    t.finish(0);
    t.runner.want(job('failed'));
    t.wait(30);
    t.workers.at(-1)!.onerror?.({ message: 'crash' });
    expect(t.problems).toEqual(['slow: too-slow', 'empty: empty', 'failed: failed']);
    expect(t.pending()).toBeNull();
  });

  it('report a part that no longer fits in memory instead of waiting for it', () => {
    const t = setup();
    t.runner.want(job('a', { message: () => { throw new RangeError('Array buffer allocation failed'); } }));
    t.wait(30);
    expect(t.problems).toEqual(['a: failed']);
    t.runner.want(job('b'));
    t.wait(30);
    expect(t.working()?.meshKey).toBe('b');
  });

  it('pass on why a worker failed, never its message', () => {
    const t = setup();
    t.runner.want(job('a'));
    t.wait(30);
    t.workers.at(-1)!.onmessage?.({ data: { type: 'error', message: 'private.stl', diagnostic: 'out_of_memory' } });
    expect(vi.mocked(trackFailureCause).mock.lastCall).toEqual(['out_of_memory']);
    expect(t.problems).toEqual(['a: failed']);
  });

  it('keep the first draft when the finer one fails', () => {
    const t = setup();
    t.runner.want(job('a'));
    t.wait(125);
    t.finish();
    t.wait(360);
    t.workers.at(-1)!.onerror?.({ message: 'crash' });
    expect(t.problems).toEqual([]);
    expect(t.drafts).toHaveLength(1);
  });
});
