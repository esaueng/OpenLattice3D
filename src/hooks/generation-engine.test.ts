import { describe, expect, it, vi } from 'vitest';
import { CANCEL_GRACE_MS, GenerationEngine } from './generation-engine';
import type { GenerationWorkerLike, WorkerErrorLike } from './generation-worker-controller';

class FakeWorker implements GenerationWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: WorkerErrorLike) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  sent: unknown[] = [];
  terminated = false;
  postMessage(message: unknown) { this.sent.push(message); }
  terminate() { this.terminated = true; }
  idle(keep = true) { this.onmessage?.({ data: { type: 'idle', keep } }); }
}

function setup() {
  const workers: FakeWorker[] = [];
  const timers = new Map<number, { task: () => void; delayMs: number }>();
  let handles = 0;
  const engine = new GenerationEngine(
    () => {
      workers.push(new FakeWorker());
      return workers.at(-1)!;
    },
    (task, delayMs) => {
      timers.set(++handles, { task, delayMs });
      return handles;
    },
    (handle) => timers.delete(handle as number),
  );
  const elapse = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const { task } of due) task();
  };
  const start = (message: unknown) => {
    const lease = engine.lease();
    lease.onmessage = vi.fn();
    lease.onerror = vi.fn();
    lease.postMessage(message);
    return lease;
  };
  return { engine, workers, timers, elapse, start };
}

describe('GenerationEngine', () => {
  it('runs one generation after another on the same worker', () => {
    const { workers, start } = setup();
    const first = start('a');
    workers[0].onmessage?.({ data: 'result a' });
    first.terminate();
    workers[0].idle();
    const second = start('b');
    workers[0].onmessage?.({ data: 'result b' });
    expect(workers).toHaveLength(1);
    expect(workers[0].terminated).toBe(false);
    expect(first.onmessage).toHaveBeenCalledExactlyOnceWith({ data: 'result a' });
    expect(second.onmessage).toHaveBeenCalledExactlyOnceWith({ data: 'result b' });
  });

  it('cancels a run, drops its late replies and starts the next once the worker is idle', () => {
    const { workers, timers, start } = setup();
    const first = start('a');
    first.terminate();
    expect(workers[0].sent).toEqual(['a', { type: 'cancel' }]);
    const second = start('b');
    expect(workers[0].sent).toHaveLength(2);
    workers[0].onmessage?.({ data: 'late result a' });
    expect(first.onmessage).not.toHaveBeenCalled();
    expect(second.onmessage).not.toHaveBeenCalled();
    workers[0].idle();
    expect(workers[0].sent.at(-1)).toBe('b');
    expect(timers.size).toBe(0);
  });

  it('replaces a worker that does not stop in time', () => {
    const { workers, timers, elapse, start } = setup();
    start('a').terminate();
    expect([...timers.values()][0].delayMs).toBe(CANCEL_GRACE_MS);
    const second = start('b');
    elapse();
    expect(workers[0].terminated).toBe(true);
    expect(workers[1].sent).toEqual(['b']);
    workers[0].onmessage?.({ data: 'late' });
    expect(second.onmessage).not.toHaveBeenCalled();
  });

  it('starts only the newest of the runs waiting for the worker', () => {
    const { workers, start } = setup();
    start('a').terminate();
    start('b').terminate();
    start('c');
    workers[0].idle();
    expect(workers[0].sent).toEqual(['a', { type: 'cancel' }, 'c']);
  });

  it('replaces a worker that asks for it, or that crashes', () => {
    const { workers, start } = setup();
    start('a');
    workers[0].idle(false);
    expect(workers[0].terminated).toBe(true);
    const second = start('b');
    workers[1].onerror?.({ message: 'crash' });
    expect(second.onerror).toHaveBeenCalledOnce();
    expect(workers[1].terminated).toBe(true);
    start('c');
    expect(workers[2].sent).toEqual(['c']);
  });

  it('warms up only while nothing is running, and survives a worker that cannot start', () => {
    const { engine, workers, start } = setup();
    engine.prepare({ meshKey: 3 });
    expect(workers[0].sent).toEqual([{ type: 'prepare', meshKey: 3 }]);
    start('a');
    engine.prepare({ meshKey: 4 });
    expect(workers[0].sent).toHaveLength(2);

    const failing = new GenerationEngine(() => { throw new Error('blocked'); });
    expect(() => failing.prepare({})).not.toThrow();
    expect(() => failing.lease()).toThrow('blocked');
  });

  it('stops the worker when disposed', () => {
    const { engine, workers, timers, start } = setup();
    const lease = start('a');
    lease.terminate();
    engine.dispose();
    expect(workers[0].terminated).toBe(true);
    expect(timers.size).toBe(0);
  });
});
