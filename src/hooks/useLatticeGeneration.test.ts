import { trackDiagnostic, trackFailureCause, trackFeature, trackLatticeCells, trackUsage } from '../analytics';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeMesh, generateCubeMesh } from '../geometry/mesh-analysis';
import { useStore } from '../store/useStore';
import { DEFAULT_PARAMS, type ValidationResult } from '../types/project';
import type { WorkerMessage } from '../workers/lattice-worker';
import type { ValidationWorkerMessage } from '../workers/validation-worker';
import { CANCEL_GRACE_MS } from './generation-engine';
import { useLatticeGeneration, type LatticeGenerationControls } from './useLatticeGeneration';
import { computeStaleness, selectGenerationInputs } from '../store/useResultStaleness';
import { createBackendGeometryBuffers } from '../utils/browser-features';

vi.mock('../analytics', () => ({
  trackUsage: vi.fn(), trackDiagnostic: vi.fn(), trackFailure: vi.fn(), trackFailureCause: vi.fn(),
  trackFeature: vi.fn(), trackLatticeCells: vi.fn(), trackExportLatency: vi.fn(), trackProjectSize: vi.fn(),
  watchContextLoss: vi.fn(),
}));

type ViewMode = ReturnType<typeof useStore.getState>['viewMode'];

vi.mock('../utils/browser-features', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/browser-features')>();
  return { ...actual, createBackendGeometryBuffers: vi.fn(actual.createBackendGeometryBuffers) };
});

vi.mock('../utils/notifications', () => ({
  requestNotificationPermission: vi.fn(),
  sendNotification: vi.fn(),
}));

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  message: WorkerMessage | ValidationWorkerMessage | null = null;
  terminated = false;

  constructor() { FakeWorker.instances.push(this); }
  postMessage(message: WorkerMessage | ValidationWorkerMessage, transfer: Transferable[] = []) {
    this.message = structuredClone(message, { transfer });
  }
  terminate() { this.terminated = true; }
  /** The generation worker is ready for another run. */
  idle() { this.emit({ type: 'idle', keep: true }); }
  emit(data: unknown) { this.onmessage?.({ data }); }
}

const mesh = generateCubeMesh(10);
const validation: ValidationResult = {
  passed: true,
  outerDeviation: { passed: true, maxDeviation: 0, tolerance: 0.2 },
  minThickness: { passed: true, minMeasured: 1, required: 0.8, absoluteMin: 1, sampled: 10 },
  manifold: { passed: true, details: 'Mesh is manifold and watertight' },
  disconnected: { passed: true, fragmentCount: 1 },
  warnings: [],
};
let controls: LatticeGenerationControls;
function Harness({ capture }: { capture: (value: LatticeGenerationControls) => void }) {
  capture(useLatticeGeneration());
  return null;
}
function finishGeneration(worker = FakeWorker.instances[0]) {
  worker.emit({ type: 'result', ...mesh });
  return FakeWorker.instances.at(-1)!;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await expect.poll(() => useStore.getState().persistenceHydrated).toBe(true);
  useStore.getState().resetProject();
  useStore.getState().setSampleShape('sphere');
  FakeWorker.instances = [];
  vi.stubGlobal('Worker', FakeWorker);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  renderToString(createElement(Harness, { capture: (value) => { controls = value; } }));
});

afterEach(() => {
  controls.cancelGeneration();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('generation inputs and validation lifecycle', () => {
  const modelEdits = [
    ['sample', () => useStore.getState().setSampleShape('cube')],
    ['import', () => useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl')],
    ['reset', () => useStore.getState().resetProject()],
    ['project restore', () => useStore.getState().restoreProject({
      params: DEFAULT_PARAMS, generationSeed: 12, originalMesh: null, meshInfo: null,
      meshFileName: 'Cube', sampleShape: 'cube', sphereRadius: 25, keepOutTris: [], keepInTris: [],
    })],
  ] as const;
  const settingEdits = [
    ['parameters', () => useStore.getState().updateParams({ wallThickness: 2 }), 'wall thickness'],
    ['seed', () => useStore.getState().reseedGeneration(), 'seed'],
    ['constraints', () => useStore.getState().toggleKeepIn(1), 'painted faces'],
  ] as const;

  it.each(modelEdits)('cancels the run when the model changes (%s) and ignores late replies', (_name, edit) => {
    controls.startGeneration();
    const worker = FakeWorker.instances[0];
    vi.useFakeTimers();
    edit();
    // Told to stop at once; replaced if it does not.
    expect(worker.message).toEqual({ type: 'cancel' });
    vi.advanceTimersByTime(CANCEL_GRACE_MS);
    vi.useRealTimers();
    expect(worker.terminated).toBe(true);
    expect(useStore.getState().generating).toBe(false);
    worker.emit({ type: 'progress', progress: 1, message: 'stale' });
    finishGeneration(worker);
    expect(useStore.getState().resultMesh).toBeNull();
    expect(useStore.getState().validation).toBeNull();
    expect(useStore.getState().progressMessage).not.toBe('stale');
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it.each(modelEdits)('terminates pending validation when the model changes (%s)', (_name, edit) => {
    controls.startGeneration();
    const worker = finishGeneration();
    edit();
    expect(worker.terminated).toBe(true);
    worker.emit({ type: 'result', validation });
    expect(useStore.getState().resultMesh).toBeNull();
    expect(useStore.getState().validation).toBeNull();
  });

  it.each(settingEdits)('lets the run finish across %s edits and lands the result as out of date', (_name, edit, change) => {
    controls.startGeneration();
    const worker = FakeWorker.instances[0];
    edit();
    expect(worker.terminated).toBe(false);
    expect(useStore.getState().generating).toBe(true);
    const validationWorker = finishGeneration(worker);
    expect(useStore.getState().resultMesh?.triCount).toBe(mesh.triCount);
    const state = useStore.getState();
    expect(computeStaleness(state.resultSnapshot, selectGenerationInputs(state))).toEqual({ stale: true, changes: [change] });
    validationWorker.emit({ type: 'result', validation });
    expect(useStore.getState().validation).toEqual(validation);
  });

  it('keeps the previous result and verdict while a new run is in flight and after cancel', () => {
    useStore.getState().setResultMesh(mesh);
    useStore.getState().setValidation(validation);
    controls.startGeneration();
    expect(useStore.getState().resultMesh).toBe(mesh);
    expect(useStore.getState().validation).toEqual(validation);
    controls.cancelGeneration();
    expect(useStore.getState().resultMesh).toBe(mesh);
    expect(useStore.getState().validation).toEqual(validation);
    expect(useStore.getState().generating).toBe(false);
  });

  it('can generate again after invalidation without accepting an older result', () => {
    controls.startGeneration();
    const generator = FakeWorker.instances[0];
    useStore.getState().setSampleShape('cube');
    expect(controls.canGenerate()).toBe(true);
    controls.startGeneration();
    generator.emit({ type: 'result', ...mesh });
    expect(useStore.getState().generating).toBe(true);
    expect(useStore.getState().resultMesh).toBeNull();
    // The same worker takes the new run once it has wound down the old one.
    generator.idle();
    expect(generator.message).toMatchObject({ type: 'generate', sampleShape: 'cube' });
    const worker = finishGeneration(generator);
    worker.emit({ type: 'result', validation });
    expect(useStore.getState().validation).toEqual(validation);
    expect(useStore.getState().resultMesh?.triCount).toBe(mesh.triCount);
  });

  it('validates captured inputs while allowing display and mass-density edits', () => {
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    useStore.getState().toggleKeepIn(1);
    const snapshot = useStore.getState();
    controls.startGeneration();
    useStore.getState().updateParams({ materialDensityGPerCm3: 1.2 });
    useStore.getState().setViewerBackground('#123456');
    const worker = finishGeneration();
    const message = worker.message as ValidationWorkerMessage;
    expect(message.params).toEqual(snapshot.params);
    expect(message.keepInTris).toEqual([1]);
    expect(message.meshPositions).toEqual(mesh.positions);
    expect(mesh.positions.byteLength).toBeGreaterThan(0);
    worker.emit({ type: 'result', validation });
    expect(useStore.getState().validation).toEqual(validation);
  });

  it('validates parts whose positions and normals share a buffer', () => {
    controls.startGeneration();
    const buffer = new ArrayBuffer(mesh.triCount * 12 * 4);
    const positions = new Float32Array(buffer, 0, mesh.triCount * 9);
    const normals = new Float32Array(buffer, mesh.triCount * 9 * 4);
    positions.set(mesh.positions);
    FakeWorker.instances[0].emit({ type: 'result', ...mesh, validationParts: [{ positions, normals }] });
    const worker = FakeWorker.instances.at(-1)!;
    expect((worker.message as ValidationWorkerMessage).parts![0].positions).toEqual(mesh.positions);
    worker.emit({ type: 'result', validation });
    expect(useStore.getState().validation).toEqual(validation);
  });

  it('terminates validation on cancellation and ignores its late result', () => {
    controls.startGeneration();
    const worker = finishGeneration();
    controls.cancelGeneration();
    expect(worker.terminated).toBe(true);
    worker.emit({ type: 'result', validation });
    expect(useStore.getState().validation).toBeNull();
  });

  const lastLog = () => useStore.getState().logs.at(-1);

  it.each([
    ['onerror', (worker: FakeWorker) => worker.onerror?.({ message: 'crash' }), 'Validation worker failed'],
    ['onmessageerror', (worker: FakeWorker) => worker.onmessageerror?.(), 'Validation worker returned an unreadable response'],
    ['an error reply', (worker: FakeWorker) => worker.emit({ type: 'error', message: 'boom' }), 'Validation error: boom'],
  ] as const)('clears validation progress when the worker fails via %s', (_name, fail, logged) => {
    controls.startGeneration();
    const worker = finishGeneration();
    worker.emit({ type: 'progress', progress: 0.4 });
    expect(useStore.getState().validationProgress).toBe(0.4);
    fail(worker);
    expect(useStore.getState().validationProgress).toBeNull();
    expect(worker.terminated).toBe(true);
    expect(lastLog()).toMatchObject({ message: logged, level: 'error' });
    expect(useStore.getState().validation).toBeNull();
    // The run is over: a late result from the dead worker is ignored.
    worker.emit({ type: 'result', validation });
    expect(useStore.getState().validation).toBeNull();
  });

  it.each([
    ['a result without a verdict', { type: 'result' }],
    ['a result with a partial verdict', { type: 'result', validation: { passed: true } }],
    ['a result with a non-numeric deviation', {
      type: 'result',
      validation: { ...validation, outerDeviation: { passed: true, maxDeviation: 'none', tolerance: 0.2 } },
    }],
    ['out-of-range progress', { type: 'progress', progress: 7 }],
    ['an unknown message type', { type: 'validation', validation }],
    ['a non-object', 'result'],
  ])('rejects %s from the validation worker without storing a verdict', (_name, data) => {
    controls.startGeneration();
    const worker = finishGeneration();
    expect(useStore.getState().validationProgress).toBe(0);
    worker.emit(data);
    expect(useStore.getState().validation).toBeNull();
    expect(useStore.getState().validationProgress).toBeNull();
    expect(worker.terminated).toBe(true);
    expect(lastLog()).toMatchObject({ message: 'Validation worker returned a malformed response', level: 'error' });
  });

  it('stores a not-measured deviation verdict as reported', () => {
    controls.startGeneration();
    const worker = finishGeneration();
    const unmeasured: ValidationResult = {
      ...validation,
      passed: false,
      outerDeviation: { passed: false, maxDeviation: 0, tolerance: 0.2, sampled: 0 },
    };
    worker.emit({ type: 'result', validation: unmeasured });
    expect(useStore.getState().validation).toEqual(unmeasured);
    expect(useStore.getState().validationProgress).toBeNull();
  });

  it('rejects empty generation results and keeps the previous result', () => {
    useStore.getState().setResultMesh(mesh);
    useStore.getState().setValidation(validation);
    controls.startGeneration();
    FakeWorker.instances[0].emit({
      type: 'result', positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0,
    });
    expect(useStore.getState().generating).toBe(false);
    expect(useStore.getState().resultMesh).toBe(mesh);
    expect(useStore.getState().validation).toEqual(validation);
    expect(useStore.getState().generationError).toMatch(/empty mesh/);
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it('rejects empty generation results without inventing a result', () => {
    controls.startGeneration();
    FakeWorker.instances[0].emit({
      type: 'result', positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0,
    });
    expect(useStore.getState().resultMesh).toBeNull();
    expect(useStore.getState().generationError).toMatch(/empty mesh/);
  });
});

describe('a generation worker that crashes', () => {
  const messages = () => useStore.getState().logs.map((entry) => entry.message);

  it('retries once on the TypeScript path and logs the backend that finished', () => {
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    controls.startGeneration();
    const [first] = FakeWorker.instances;
    const sent = first.message as WorkerMessage;
    expect(sent.typescriptOnly).toBeUndefined();
    first.onerror?.({ message: 'boom' });
    expect(FakeWorker.instances).toHaveLength(2);
    // The same run with its own copy of the mesh; the first copy was transferred.
    expect(FakeWorker.instances[1].message).toEqual({ ...sent, typescriptOnly: true });
    expect(useStore.getState().generating).toBe(true);
    expect(useStore.getState().generationError).toBeNull();
    FakeWorker.instances[1].emit({ type: 'result', ...mesh, backend: 'cpu-tiled' });
    expect(useStore.getState().resultMesh?.triCount).toBe(mesh.triCount);
    expect(messages()).toContain('Generation worker crashed: boom. Retrying once on the TypeScript path');
    expect(messages()).toContain(`Generation complete (cpu-tiled): ${mesh.triCount} triangles`);
  });

  it('reports a second crash and stops', () => {
    controls.startGeneration();
    FakeWorker.instances[0].onerror?.({ message: 'boom' });
    FakeWorker.instances[1].onerror?.({ message: 'again' });
    expect(FakeWorker.instances).toHaveLength(2);
    expect(useStore.getState().generating).toBe(false);
    expect(useStore.getState().generationError).toBe('Generation worker crashed: again');
  });

  it('does not retry after a cancel, nor a run that never used the kernel', () => {
    controls.startGeneration();
    controls.cancelGeneration();
    FakeWorker.instances[0].onerror?.({ message: 'boom' });
    expect(FakeWorker.instances).toHaveLength(1);
    expect(useStore.getState().generating).toBe(false);

    useStore.getState().updateParams({ latticeType: 'hexagon', variant: 'implicit_conformal', surfaceOnly: true });
    controls.startGeneration();
    const worker = FakeWorker.instances.at(-1)!;
    const count = FakeWorker.instances.length;
    worker.onerror?.({ message: 'boom' });
    expect(FakeWorker.instances).toHaveLength(count);
    expect(useStore.getState().generationError).toBe('Generation worker crashed: boom');
  });

  it('can still be cancelled during the retry', () => {
    controls.startGeneration();
    FakeWorker.instances[0].onerror?.({ message: 'boom' });
    controls.cancelGeneration();
    FakeWorker.instances[1].emit({ type: 'result', ...mesh });
    expect(useStore.getState().resultMesh).toBeNull();
    expect(useStore.getState().generating).toBe(false);
  });

  it.each([['first attempt', false], ['retry', true]])('ends the run when there is no memory for the mesh copy of the %s', (_name, retry) => {
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    const refuse = () => vi.mocked(createBackendGeometryBuffers).mockImplementationOnce(() => {
      throw new RangeError('Array buffer allocation failed');
    });
    if (!retry) refuse();
    expect(() => controls.startGeneration()).not.toThrow();
    if (retry) {
      refuse();
      expect(() => FakeWorker.instances[0].onerror?.({ message: 'boom' })).not.toThrow();
    }
    const worker = FakeWorker.instances.at(-1)!;
    expect(worker.message).toBeNull();
    expect(useStore.getState()).toMatchObject({
      generating: false,
      progressMessage: 'Generation failed',
      generationError: 'Could not copy the model for generation: Array buffer allocation failed',
    });
    expect(trackUsage).toHaveBeenCalledWith('generation_failed');
    expect(trackFailureCause).toHaveBeenLastCalledWith('out_of_memory');

    // The worker is free again: the next run goes to it at once.
    controls.startGeneration();
    expect(FakeWorker.instances.at(-1)).toBe(worker);
    expect(worker.message).toMatchObject({ type: 'generate' });
    finishGeneration(worker);
    expect(useStore.getState().resultMesh?.triCount).toBe(mesh.triCount);
  });

  it('reports a run left without a worker when its replacement cannot start', () => {
    vi.useFakeTimers();
    controls.startGeneration();
    controls.cancelGeneration();
    controls.startGeneration();
    vi.stubGlobal('Worker', class { constructor() { throw new Error('blocked'); } });
    vi.advanceTimersByTime(CANCEL_GRACE_MS);
    vi.useRealTimers();
    expect(useStore.getState().generating).toBe(false);
    expect(useStore.getState().generationError).toBe('Could not start generation worker: blocked');
  });
});

describe('completed generation view', () => {
  it('shows the first result cut open', () => {
    controls.startGeneration();
    finishGeneration();
    expect(useStore.getState().viewMode).toBe('cross_section');
  });

  it('does not start behind the comparison, which would hide the run', () => {
    useStore.getState().setComparing(true);
    expect(controls.canGenerate()).toBe(false);
    useStore.getState().setComparing(false);
    expect(controls.canGenerate()).toBe(true);
  });

  it.each<ViewMode>(['lattice', 'cross_section', 'xray'])('preserves %s when regenerating', (mode) => {
    useStore.getState().setResultMesh(mesh);
    useStore.getState().setViewMode(mode);
    controls.startGeneration();
    finishGeneration();
    expect(useStore.getState().viewMode).toBe(mode);
  });
});


describe('generation analytics wiring', () => {
  it('counts a completed generation with only a coarse duration input', () => {
    controls.startGeneration();
    finishGeneration();
    expect(trackUsage).toHaveBeenCalledWith('generation_completed');
    expect(trackUsage).toHaveBeenCalledWith('operation_latency', expect.any(Number));
    expect(vi.mocked(trackUsage).mock.calls).toHaveLength(2);
  });
  it('ignores cancelled results and never calls them failures', () => {
    controls.startGeneration();
    const worker = FakeWorker.instances[0];
    controls.cancelGeneration();
    finishGeneration(worker);
    expect(trackUsage).not.toHaveBeenCalled();
  });
  it('counts worker failures without forwarding their private details', () => {
    controls.startGeneration();
    FakeWorker.instances[0].onerror?.({ message: 'private.stl' });
    FakeWorker.instances[1].onerror?.({ message: 'private.stl' });
    expect(trackUsage).toHaveBeenCalledExactlyOnceWith('generation_failed');
    // Once for the crash that was retried, once for the one that ended the run.
    expect(vi.mocked(trackFailureCause).mock.calls).toEqual([['worker'], ['worker']]);
  });
});

describe('targeted-subset wiring', () => {
  it('records a create action and the lattice size range from the run inputs on completion', () => {
    // The sphere sample is 50 mm across; 8 mm cells give 7 per axis.
    useStore.getState().updateParams({ cellSize: 8 });
    controls.startGeneration();
    useStore.getState().updateParams({ cellSize: 2 }); // A mid-run edit does not change the run's count.
    finishGeneration();
    expect(trackFeature).toHaveBeenCalledExactlyOnceWith('create');
    expect(trackLatticeCells).toHaveBeenCalledExactlyOnceWith(7 * 7 * 7);
  });
  it('records a measure action when validation completes', () => {
    controls.startGeneration();
    const validator = finishGeneration();
    validator.emit({ type: 'result', validation });
    expect(trackFeature).toHaveBeenLastCalledWith('measure');
  });
  it('passes only a fixed cause from a worker error, never its message', () => {
    controls.startGeneration();
    FakeWorker.instances[0].emit({ type: 'error', message: 'private.stl: Array buffer allocation failed', diagnostic: 'out_of_memory' });
    expect(trackFailureCause).toHaveBeenCalledExactlyOnceWith('out_of_memory');
    expect(trackLatticeCells).not.toHaveBeenCalled();
  });
  it('ignores an unknown cause and still records the v1 failure', () => {
    controls.startGeneration();
    FakeWorker.instances[0].emit({ type: 'error', message: 'failed', diagnostic: 'private.stl' });
    expect(trackUsage).toHaveBeenCalledExactlyOnceWith('generation_failed');
    expect(trackFailureCause).toHaveBeenCalledExactlyOnceWith(undefined);
  });
  it('records a tile-worker fallback reported in progress', () => {
    controls.startGeneration();
    FakeWorker.instances[0].emit({ type: 'progress', progress: 0.12, message: 'fallback', diagnostic: 'worker' });
    expect(trackFailureCause).toHaveBeenCalledWith('worker');
  });
  it.each([['out_of_memory', 'out_of_memory'], ['private.stl', undefined]])(
    'reports only allowlisted validation failure causes',
    (diagnostic, expected) => {
      controls.startGeneration();
      const validator = finishGeneration();
      validator.emit({ type: 'error', message: 'Validation failed', diagnostic });
      expect(trackFailureCause).toHaveBeenCalledExactlyOnceWith(expected);
      expect(useStore.getState().validationProgress).toBeNull();
    },
  );
  it('records a crashed validation worker', () => {
    controls.startGeneration();
    const validator = finishGeneration();
    validator.onerror?.({ message: 'private' });
    expect(trackDiagnostic).toHaveBeenCalledWith('error_worker');
  });
  it('records a generation worker that cannot be created', () => {
    vi.stubGlobal('Worker', class { constructor() { throw new Error('blocked'); } });
    controls.startGeneration();
    expect(trackUsage).toHaveBeenCalledExactlyOnceWith('generation_failed');
    expect(trackDiagnostic).toHaveBeenCalledExactlyOnceWith('error_worker');
  });
});
