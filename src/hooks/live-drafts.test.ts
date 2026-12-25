import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelKeyFor, shapeKeyFor } from '../store/shape-key';
import { useDraft } from '../store/useDraft';
import { useStore } from '../store/useStore';
import { buildGenerationSnapshot } from '../store/generation-snapshot';
import { selectGenerationInputs } from '../store/useResultStaleness';
import type { WorkerMessage } from '../workers/lattice-worker';
import type { GenerationWorkerLike } from './generation-worker-controller';
import { startLiveDrafts } from './live-drafts';
import type { FinishedMesh } from './mesh-finisher';

vi.mock('../analytics', () => ({ trackDiagnostic: vi.fn(), trackFailureCause: vi.fn() }));

class FakeWorker implements GenerationWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  message: WorkerMessage | null = null;
  postMessage(message: unknown): void { this.message = message as WorkerMessage; }
  terminate(): void { this.onmessage = null; }
  result(): void {
    this.onmessage?.({ data: { type: 'result', positions: new Float32Array(9), normals: new Float32Array(3), triCount: 1, backend: 'cpu-single' } });
  }
}

interface Finish { done: (volumeMm3: number) => Promise<void>; fail: () => Promise<void> }

let workers: FakeWorker[];
let finishes: Finish[];
let stop: () => void;

const wantedKey = () => shapeKeyFor(selectGenerationInputs(useStore.getState()));
const running = () => workers.at(-1)?.message;

beforeEach(() => {
  vi.useFakeTimers();
  useStore.getState().resetProject();
  useStore.getState().setSampleShape('sphere');
  useDraft.setState({ draft: null, pendingKey: null, problem: null });
  workers = [];
  finishes = [];
  stop = startLiveDrafts(
    () => { workers.push(new FakeWorker()); return workers.at(-1)!; },
    {
      finish: (positions) => new Promise<FinishedMesh>((resolve, reject) => {
        const settled = () => vi.advanceTimersByTimeAsync(0).then(() => undefined);
        finishes.push({
          done: (volumeMm3) => { resolve({ positions, vertexNormals: new Float32Array(9), volumeMm3 }); return settled(); },
          fail: () => { reject(new Error('no memory')); return settled(); },
        });
      }),
    },
  );
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe('live drafts', () => {
  it('draft the current settings and say which shape it is', async () => {
    vi.advanceTimersByTime(30);
    expect(useDraft.getState().pendingKey).toBe(wantedKey());
    workers[0].result();
    await finishes[0].done(1234);
    expect(useDraft.getState().draft).toMatchObject({ key: wantedKey(), modelKey: modelKeyFor(useStore.getState()), volumeMm3: 1234, keepsThinFeatures: false });
  });

  it('keep the warning about the current settings when an older draft arrives late', async () => {
    vi.advanceTimersByTime(30);
    workers[0].result();
    useStore.getState().updateParams({ wallThickness: 0.2 });
    const tooFine = { key: wantedKey(), reason: 'too-fine' };
    expect(useDraft.getState().problem).toEqual(tooFine);
    await finishes[0].done(1234);
    expect(useDraft.getState().problem).toEqual(tooFine);
    expect(useDraft.getState().draft?.key).not.toBe(wantedKey());
  });

  it('do not blame the current settings for an older mesh that could not be prepared', async () => {
    vi.advanceTimersByTime(30);
    workers[0].result();
    useStore.getState().updateParams({ cellSize: 12 });
    await finishes[0].fail();
    expect(useDraft.getState().problem).toBeNull();
  });

  it('drop a warning once its own shape has a draft', async () => {
    useDraft.setState({ problem: { key: wantedKey(), reason: 'too-slow' } });
    vi.advanceTimersByTime(30);
    workers[0].result();
    await finishes[0].done(1);
    expect(useDraft.getState().problem).toBeNull();
  });

  it('replace a result made with thin features removed once they are kept', () => {
    useStore.getState().updateParams({ thinSectionFilter: 2 });
    vi.advanceTimersByTime(400);
    expect(running()).toMatchObject({ resolution: 120, params: { thinSectionFilter: 2 } });
    const inputs = selectGenerationInputs(useStore.getState());
    useStore.getState().setResultMesh({ positions: new Float32Array(9), normals: new Float32Array(3), triCount: 1 }, buildGenerationSnapshot(inputs));
    vi.advanceTimersByTime(400);
    expect(useDraft.getState().pendingKey).toBeNull();
    const before = workers.length;

    useStore.getState().updateParams({ thinSectionFilter: 0 });
    vi.advanceTimersByTime(400);
    expect(workers.length).toBeGreaterThan(before);
    expect(running()?.params?.thinSectionFilter).toBe(0);
    expect(useDraft.getState().pendingKey).toBe(wantedKey());
  });

  it('say when a draft still has features the full run will remove', async () => {
    useStore.getState().updateParams({ thinSectionFilter: 0.8, exportResolution: 10 });
    vi.advanceTimersByTime(400);
    expect(running()?.params?.thinSectionFilter).toBe(0);
    workers.at(-1)!.result();
    await finishes[0].done(1);
    expect(useDraft.getState().draft).toMatchObject({ key: wantedKey(), keepsThinFeatures: true });
  });

  it('leave the worker to a full run', () => {
    vi.advanceTimersByTime(30);
    useStore.getState().setGenerating(true);
    expect(useDraft.getState().pendingKey).toBeNull();
    const before = workers.length;
    useStore.getState().updateParams({ cellSize: 12 });
    vi.advanceTimersByTime(1000);
    expect(workers).toHaveLength(before);
  });
});
