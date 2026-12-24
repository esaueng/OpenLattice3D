import { describe, expect, it } from 'vitest';
import {
  GenerationWorkerController,
  parseGenerationResponse,
  type GenerationResultResponse,
  type GenerationWorkerCallbacks,
  type GenerationWorkerLike,
  type WorkerErrorLike,
} from './generation-worker-controller';

class FakeWorker implements GenerationWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: WorkerErrorLike) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  posted: unknown[] = [];
  terminateCount = 0;
  postError: Error | null = null;

  postMessage(message: unknown): void {
    if (this.postError) throw this.postError;
    this.posted.push(message);
  }
  terminate(): void { this.terminateCount++; }
  emit(value: unknown): void { this.onmessage?.({ data: value }); }
  crash(message = 'boom'): void { this.onerror?.({ message }); }
  messageError(): void { this.onmessageerror?.({}); }
}

function result(marker = 1): GenerationResultResponse {
  return {
    type: 'result',
    positions: new Float32Array(9).fill(marker),
    normals: new Float32Array(3).fill(marker),
    triCount: 1,
    backend: 'cpu-single',
  };
}

function harness() {
  const failures: string[] = [];
  const results: GenerationResultResponse[] = [];
  const progress: number[] = [];
  const callbacks: GenerationWorkerCallbacks = {
    onProgress: (response) => progress.push(response.progress),
    onResult: (response) => results.push(response),
    onFailure: (message) => failures.push(message),
  };
  return { failures, results, progress, callbacks };
}

describe('main generation worker lifecycle', () => {
  it('recovers from crashes and unreadable messages without duplicate errors', () => {
    for (const fail of [(worker: FakeWorker) => worker.crash(), (worker: FakeWorker) => worker.messageError()]) {
      const worker = new FakeWorker();
      const state = harness();
      const controller = new GenerationWorkerController();
      controller.start(worker, state.callbacks);
      fail(worker);
      worker.crash('late duplicate');
      expect(controller.isActive).toBe(false);
      expect(worker.terminateCount).toBe(1);
      expect(state.failures).toHaveLength(1);
      expect(state.results).toEqual([]);
    }
  });

  it('reports a fixed cause: worker for its own failures, else only a valid cause the worker sent', () => {
    const cases: [(worker: FakeWorker) => void, unknown][] = [
      [(worker) => worker.crash('private.stl'), 'worker'],
      [(worker) => worker.messageError(), 'worker'],
      [(worker) => worker.emit({ type: 'bogus' }), 'worker'],
      [(worker) => worker.emit({ type: 'error', message: 'allocation', diagnostic: 'out_of_memory' }), 'out_of_memory'],
      [(worker) => worker.emit({ type: 'error', message: 'too thin', diagnostic: 'private.stl' }), undefined],
      [(worker) => worker.emit({ type: 'error', message: 'too thin' }), undefined],
    ];
    for (const [fail, expected] of cases) {
      const worker = new FakeWorker();
      const causes: unknown[] = [];
      const controller = new GenerationWorkerController();
      controller.start(worker, { onProgress: () => undefined, onResult: () => undefined, onFailure: (_message, cause) => causes.push(cause) });
      fail(worker);
      expect(causes).toEqual([expected]);
    }
    const posting = new FakeWorker();
    posting.postError = new Error('DataCloneError');
    const causes: unknown[] = [];
    const controller = new GenerationWorkerController();
    controller.start(posting, { onProgress: () => undefined, onResult: () => undefined, onFailure: (_message, cause) => causes.push(cause) });
    controller.post({});
    expect(causes).toEqual(['worker']);
  });

  it('offers a crash for recovery before reporting it, but no other failure and never after a cancel', () => {
    const cases: [(worker: FakeWorker) => void, boolean][] = [
      [(worker) => worker.crash('boom'), true],
      [(worker) => worker.onerror?.({ message: 'blocked', starting: true }), false],
      [(worker) => worker.messageError(), false],
      [(worker) => worker.emit({ type: 'error', message: 'too thin', diagnostic: 'worker' }), false],
    ];
    for (const [fail, offered] of cases) {
      for (const recovers of [true, false]) {
        const worker = new FakeWorker();
        const controller = new GenerationWorkerController();
        const state = harness();
        const crashes: string[] = [];
        controller.start(worker, { ...state.callbacks, onCrash: (message) => { crashes.push(message); return recovers; } });
        fail(worker);
        expect(crashes).toEqual(offered ? ['Generation worker crashed: boom'] : []);
        expect(state.failures).toHaveLength(offered && recovers ? 0 : 1);
      }
    }
    const worker = new FakeWorker();
    const controller = new GenerationWorkerController(() => undefined);
    const crashes: string[] = [];
    controller.start(worker, { ...harness().callbacks, onCrash: (message) => { crashes.push(message); return true; } });
    controller.cancel({ type: 'cancel' });
    worker.crash();
    expect(crashes).toEqual([]);
  });

  it('accepts a fixed progress cause and rejects any other value as malformed', () => {
    const worker = new FakeWorker();
    const seen: unknown[] = [];
    const controller = new GenerationWorkerController();
    controller.start(worker, { onProgress: (response) => seen.push(response.diagnostic), onResult: () => undefined, onFailure: (message) => seen.push(message) });
    worker.emit({ type: 'progress', progress: 0.1, message: 'fallback', diagnostic: 'worker' });
    worker.emit({ type: 'progress', progress: 0.2, message: 'x', diagnostic: 'private' });
    expect(seen).toEqual(['worker', 'Generation worker returned a malformed response']);
  });

  it('rejects malformed responses and leaves the UI recoverable', () => {
    const worker = new FakeWorker();
    const ui = { generating: true, error: '' };
    const controller = new GenerationWorkerController();
    controller.start(worker, {
      onProgress: () => undefined,
      onResult: () => { ui.generating = false; },
      onFailure: (message) => { ui.generating = false; ui.error = message; },
    });
    worker.emit({ type: 'result', positions: new Float32Array(9), triCount: 1 });
    expect(ui.generating).toBe(false);
    expect(ui.error).toMatch(/malformed/);
    expect(controller.isActive).toBe(false);
  });

  it('accepts the validation copy in pieces only when they add up to the mesh', () => {
    const part = (triangles: number) => ({ positions: new Float32Array(triangles * 9), normals: new Float32Array(triangles * 3) });
    const mesh = { type: 'result', ...part(3), triCount: 3, backend: 'wasm-tiled' };
    expect(parseGenerationResponse({ ...mesh, validationParts: [part(1), part(2)] })).not.toBeNull();
    for (const validationParts of [[part(1)], [part(3), null], 'parts', [{ ...part(3), positions: new Float32Array(9) }]]) {
      expect(parseGenerationResponse({ ...mesh, validationParts })).toBeNull();
    }
    expect(parseGenerationResponse({ ...mesh, backend: 'other' })).toBeNull();
  });

  it('reports a generation request that cannot be posted', () => {
    const worker = new FakeWorker();
    const state = harness();
    const controller = new GenerationWorkerController();
    controller.start(worker, state.callbacks);
    worker.postError = new Error('worker channel closed');

    controller.post({ type: 'generate' });

    expect(state.failures).toEqual(['Could not start generation worker: worker channel closed']);
    expect(controller.isActive).toBe(false);
    expect(worker.terminateCount).toBe(1);
  });

  it('invalidates cancellation races before a late result can commit', () => {
    const scheduled: (() => void)[] = [];
    const worker = new FakeWorker();
    const state = harness();
    const controller = new GenerationWorkerController((task) => scheduled.push(task));
    controller.start(worker, state.callbacks);
    expect(controller.cancel({ type: 'cancel' })).toBe(true);
    worker.emit(result());
    expect(state.results).toEqual([]);
    expect(worker.posted).toEqual([{ type: 'cancel' }]);
    expect(worker.terminateCount).toBe(0);
    scheduled[0]();
    expect(worker.terminateCount).toBe(1);
  });

  it('still terminates an invalidated worker when cancellation cannot be posted', () => {
    const scheduled: (() => void)[] = [];
    const worker = new FakeWorker();
    const state = harness();
    const controller = new GenerationWorkerController((task) => scheduled.push(task));
    controller.start(worker, state.callbacks);
    worker.postError = new Error('worker channel closed');

    expect(controller.cancel({ type: 'cancel' })).toBe(true);
    expect(controller.isActive).toBe(false);
    expect(scheduled).toHaveLength(1);
    scheduled[0]();
    expect(worker.terminateCount).toBe(1);
  });

  it('ignores stale messages after a replacement generation starts', () => {
    const first = new FakeWorker();
    const second = new FakeWorker();
    const state = harness();
    const controller = new GenerationWorkerController();
    controller.start(first, state.callbacks);
    controller.start(second, state.callbacks);
    first.emit(result(1));
    second.emit(result(2));
    expect(first.terminateCount).toBe(1);
    expect(state.results).toHaveLength(1);
    expect(state.results[0].positions[0]).toBe(2);
  });
});
