import { beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeMesh, generateCubeMesh } from '../geometry/mesh-analysis';
import { DEFAULT_PARAMS, type ValidationResult } from '../types/project';
import { buildPersistedAppState, canSelectView, hydrateFromSnapshot, switchLatticeType, useStore } from './useStore';
import { buildGenerationSnapshot } from './generation-snapshot';
import { computeStaleness, selectGenerationInputs } from './useResultStaleness';

describe('persistence hydration', () => {
  it('releases the boot gate when browser storage is unavailable', async () => {
    await expect.poll(() => useStore.getState().persistenceHydrated).toBe(true);
  });

  it('persists preferences without source or generated mesh data', () => {
    const mesh = generateCubeMesh(10);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'private-part.stl');
    useStore.getState().setResultMesh(mesh);

    const snapshot = buildPersistedAppState(useStore.getState()) as unknown as Record<string, unknown>;
    expect(snapshot).not.toHaveProperty('originalMesh');
    expect(snapshot).not.toHaveProperty('resultMesh');
    expect(snapshot).not.toHaveProperty('meshFileName');
    expect(snapshot).not.toHaveProperty('logs');
    expect(snapshot).toHaveProperty('params');
    expect(snapshot).toHaveProperty('generationSeed');
    expect(snapshot).toHaveProperty('viewerBackground');
  });

  it('drops geometry and unsafe CSS from legacy IndexedDB snapshots', () => {
    const mesh = generateCubeMesh(10);
    const legacySnapshot = {
      version: 1,
      savedAt: Date.now(),
      params: { ...DEFAULT_PARAMS, exportResolution: 1_000_000 },
      originalMesh: mesh,
      resultMesh: mesh,
      meshFileName: 'private-part.stl',
      logs: [{ time: Date.now(), level: 'info', message: 'private-part.stl' }],
      viewerBackground: 'url(https://attacker.example/pixel)',
    } as unknown as Parameters<typeof hydrateFromSnapshot>[0];

    const hydrated = hydrateFromSnapshot(legacySnapshot);
    expect(hydrated.originalMesh).toBeNull();
    expect(hydrated.resultMesh).toBeNull();
    expect(hydrated.meshFileName).toBe('');
    expect(hydrated.logs).toEqual([]);
    expect(hydrated.params?.exportResolution).toBe(DEFAULT_PARAMS.exportResolution);
    expect(hydrated.generationSeed).toBe(0);
    expect(hydrated.viewerBackground).toBe('#dfe4e8');
  });

  it('persists the build-plate grid preference, off unless it was turned on', () => {
    const base = { version: 4, savedAt: Date.now(), params: { ...DEFAULT_PARAMS } };
    type Snapshot = Parameters<typeof hydrateFromSnapshot>[0];
    expect(hydrateFromSnapshot(base as unknown as Snapshot).showBuildPlateGrid).toBe(false);
    expect(hydrateFromSnapshot({ ...base, showBuildPlateGrid: true } as unknown as Snapshot).showBuildPlateGrid).toBe(true);
    expect(hydrateFromSnapshot({ ...base, showBuildPlateGrid: 'yes' } as unknown as Snapshot).showBuildPlateGrid).toBe(false);

    const previous = useStore.getState().showBuildPlateGrid;
    useStore.getState().setShowBuildPlateGrid(true);
    expect(buildPersistedAppState(useStore.getState()).showBuildPlateGrid).toBe(true);
    useStore.getState().setShowBuildPlateGrid(previous);
  });

  it('persists lattice orientation and restores older snapshots at the identity', () => {
    type Snapshot = Parameters<typeof hydrateFromSnapshot>[0];
    const oriented = { ...DEFAULT_PARAMS, latticeRotationDeg: [0, 30, 0], cellScale: [1, 2, 1] };
    const restored = hydrateFromSnapshot({ version: 3, savedAt: Date.now(), params: oriented } as unknown as Snapshot);
    expect(restored.params?.latticeRotationDeg).toEqual([0, 30, 0]);
    expect(restored.params?.cellScale).toEqual([1, 2, 1]);

    const legacyParams: Record<string, unknown> = { ...DEFAULT_PARAMS };
    delete legacyParams.latticeRotationDeg;
    delete legacyParams.cellScale;
    const legacy = hydrateFromSnapshot({ version: 3, savedAt: Date.now(), params: legacyParams } as unknown as Snapshot);
    expect(legacy.params?.latticeRotationDeg).toEqual([0, 0, 0]);
    expect(legacy.params?.cellScale).toEqual([1, 1, 1]);

    const invalid = hydrateFromSnapshot({
      version: 3, savedAt: Date.now(), params: { ...DEFAULT_PARAMS, cellScale: [1, 1, 99] },
    } as unknown as Snapshot);
    expect(invalid.params?.cellScale).toEqual([1, 1, 1]);
  });

  describe('view settings', () => {
    type Snapshot = Parameters<typeof hydrateFromSnapshot>[0];
    const saved = {
      savedAt: Date.now(),
      params: { ...DEFAULT_PARAMS, cellSize: 6 },
      sampleShape: 'sphere',
      sphereMode: true,
      sphereRadius: 25,
      viewMode: 'xray',
      clipPlane: { axis: 'x', position: 0.2, flipped: true },
      showBuildPlateGrid: true,
      viewerBackground: '#112233',
      viewerCameraState: { position: [100, 0, 0], target: [0, 0, 0], up: [0, 0, 1], zoom: 1, savedAt: 1 },
    };

    it('come back as they were left', () => {
      const restored = hydrateFromSnapshot({ version: 4, ...saved } as unknown as Snapshot);
      expect(restored).toMatchObject({
        viewMode: 'xray', clipPlane: saved.clipPlane, showBuildPlateGrid: true, viewerBackground: '#112233',
      });
      expect(restored.viewerCameraState?.position).toEqual([100, 0, 0]);
    });

    it('from the dark, tabbed layout start over, except for a chosen backdrop', () => {
      const restored = hydrateFromSnapshot({ version: 3, ...saved } as unknown as Snapshot);
      expect(restored).toMatchObject({
        viewMode: 'cross_section',
        clipPlane: { axis: 'y', position: 0.5, flipped: false },
        showBuildPlateGrid: false,
        viewerBackground: '#112233',
        viewerCameraState: null,
      });
      // The part and its settings are not view settings.
      expect(restored).toMatchObject({ sampleShape: 'sphere', sphereMode: true });
      expect(restored.params?.cellSize).toBe(6);

      const black = hydrateFromSnapshot({ version: 3, ...saved, viewerBackground: '#000000' } as unknown as Snapshot);
      expect(black.viewerBackground).toBe('#dfe4e8');
    });

    it('fall back one by one when they are damaged', () => {
      const restored = hydrateFromSnapshot({
        version: 4, ...saved, viewMode: 'original', clipPlane: { axis: 'w', position: Number.NaN, flipped: 1 },
      } as unknown as Snapshot);
      expect(restored.viewMode).toBe('cross_section');
      expect(restored.clipPlane?.axis).toBe('y');
      expect(restored.viewerBackground).toBe('#112233');
    });
  });
});

describe('result record', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
  });

  function generateSphere() {
    const store = useStore.getState();
    store.setSampleShape('sphere');
    const snapshot = buildGenerationSnapshot(selectGenerationInputs(useStore.getState()));
    useStore.getState().setResultMesh(generateCubeMesh(10), snapshot);
    useStore.getState().setValidation({
      passed: true,
      outerDeviation: { passed: true, maxDeviation: 0, tolerance: 0.2 },
      minThickness: { passed: true, minMeasured: 1, required: 0.8, absoluteMin: 1, sampled: 10 },
      manifold: { passed: true, details: 'ok' },
      disconnected: { passed: true, fragmentCount: 1 },
      warnings: [],
    });
  }

  function staleness() {
    const state = useStore.getState();
    return computeStaleness(state.resultSnapshot, selectGenerationInputs(state));
  }

  it('matches the form right after generation and goes out of date on any edit', () => {
    generateSphere();
    expect(staleness()).toEqual({ stale: false, changes: [] });

    useStore.getState().updateParams({ cellSize: 12 });
    expect(staleness()).toEqual({ stale: true, changes: ['cell size'] });

    useStore.getState().updateParams({ cellSize: 8 });
    expect(staleness().stale).toBe(false);
  });

  it('keeps the previous result and verdict when the seed or parameters change', () => {
    generateSphere();
    useStore.getState().reseedGeneration();
    expect(useStore.getState().resultMesh).not.toBeNull();
    expect(useStore.getState().validation).not.toBeNull();
    expect(staleness().changes).toEqual(['seed']);

    useStore.getState().importParams({ wallThickness: 2 });
    expect(useStore.getState().resultMesh).not.toBeNull();
    expect(staleness().changes).toEqual(['wall thickness', 'seed']);
  });

  it('starts a new result without a verdict and keeps the view when it is cleared', () => {
    generateSphere();
    useStore.getState().setViewMode('xray');
    useStore.getState().setResultMesh(generateCubeMesh(12), null);
    expect(useStore.getState().validation).toBeNull();
    expect(useStore.getState().viewMode).toBe('xray');

    useStore.getState().setResultMesh(null);
    expect(useStore.getState().resultSnapshot).toBeNull();
    expect(useStore.getState().viewMode).toBe('xray');
  });

  it('survives a look at the comparison', () => {
    generateSphere();
    const { resultSnapshot, resultMesh, validation } = useStore.getState();
    useStore.getState().setComparing(true);
    useStore.getState().setComparing(false);
    expect(useStore.getState()).toMatchObject({ resultSnapshot, resultMesh, validation });
  });
});

describe('painting defaults and erase mode', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
  });

  it('sizes the brush to the part on import unless the user already chose one', () => {
    const mesh = generateCubeMesh(30);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    expect(useStore.getState().brushRadius).toBe(2.1);

    useStore.getState().setBrushRadius(5);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube-again.stl');
    expect(useStore.getState().brushRadius).toBe(5);
  });

  it('erases from both masks as one undoable action', () => {
    const mesh = generateCubeMesh(10);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    useStore.getState().setSelectionMode('keep_out');
    useStore.getState().paintTriangles([1, 2], true);
    useStore.getState().setSelectionMode('keep_in');
    useStore.getState().paintTriangles([3], true);

    useStore.getState().setSelectionMode('erase');
    useStore.getState().paintTriangles([2, 3, 9], true);
    expect(Array.from(useStore.getState().keepOutTris)).toEqual([1]);
    expect(useStore.getState().keepInTris.size).toBe(0);

    useStore.getState().paintTriangles([7], true);
    expect(useStore.getState().selectionUndo).toHaveLength(3);
    useStore.getState().undoSelection();
    expect(Array.from(useStore.getState().keepOutTris)).toEqual([1, 2]);
    expect(Array.from(useStore.getState().keepInTris)).toEqual([3]);
  });
});

describe('selection history', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
  });

  it('undoes and redoes keep-out painting', () => {
    useStore.getState().toggleKeepOut(4);
    expect(useStore.getState().keepOutTris.has(4)).toBe(true);
    expect(useStore.getState().selectionUndo).toHaveLength(1);

    useStore.getState().undoSelection();
    expect(useStore.getState().keepOutTris.has(4)).toBe(false);
    expect(useStore.getState().selectionRedo).toHaveLength(1);

    useStore.getState().redoSelection();
    expect(useStore.getState().keepOutTris.has(4)).toBe(true);
  });

  it('undoes and redoes lattice orientation edits by value', () => {
    useStore.getState().updateParams({ latticeRotationDeg: [10, 0, 0] });
    expect(useStore.getState().selectionUndo).toHaveLength(1);
    // A fresh array with the same values is not an edit.
    useStore.getState().updateParams({ latticeRotationDeg: [10, 0, 0] });
    expect(useStore.getState().selectionUndo).toHaveLength(1);

    useStore.getState().undoSelection();
    expect(useStore.getState().params.latticeRotationDeg).toEqual([0, 0, 0]);
    useStore.getState().redoSelection();
    expect(useStore.getState().params.latticeRotationDeg).toEqual([10, 0, 0]);
  });

  it('clears redo history after a new painting action', () => {
    useStore.getState().toggleKeepOut(1);
    useStore.getState().undoSelection();
    useStore.getState().toggleKeepIn(2);
    expect(useStore.getState().selectionRedo).toHaveLength(0);
  });

  it('bulk-paints imported faces, keeps masks exclusive, and supports erasing', () => {
    const mesh = generateCubeMesh(10);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    useStore.getState().setSelectionMode('keep_out');
    useStore.getState().paintTriangles([1, 2, 3], true);
    expect(Array.from(useStore.getState().keepOutTris)).toEqual([1, 2, 3]);

    useStore.getState().setSelectionMode('keep_in');
    useStore.getState().paintTriangles([2, 4], true);
    expect(Array.from(useStore.getState().keepOutTris)).toEqual([1, 3]);
    expect(Array.from(useStore.getState().keepInTris)).toEqual([2, 4]);

    useStore.getState().paintTriangles([2], false);
    expect(Array.from(useStore.getState().keepInTris)).toEqual([4]);
    useStore.getState().undoSelection();
    expect(Array.from(useStore.getState().keepInTris)).toEqual([2, 4]);
  });

  it('undoes a multi-segment brush stroke as one action', () => {
    const mesh = generateCubeMesh(10);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    useStore.getState().setSelectionMode('keep_in');
    useStore.getState().beginSelectionStroke();
    useStore.getState().paintTriangles([1, 2], true);
    useStore.getState().paintTriangles([2, 3, 4], true);
    useStore.getState().endSelectionStroke();

    expect(Array.from(useStore.getState().keepInTris)).toEqual([1, 2, 3, 4]);
    expect(useStore.getState().selectionUndo).toHaveLength(1);
    useStore.getState().undoSelection();
    expect(useStore.getState().keepInTris.size).toBe(0);
  });

  it('marks faces in bulk as one undo step, exclusive across regions, ignoring bad indices', () => {
    const mesh = generateCubeMesh(10);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    useStore.getState().markFaces([0, 1, 2], 'keep_in');
    useStore.getState().markFaces([2, 3, -1, 99, 1.5], 'keep_out');
    expect(Array.from(useStore.getState().keepInTris)).toEqual([0, 1]);
    expect(Array.from(useStore.getState().keepOutTris)).toEqual([2, 3]);
    expect(useStore.getState().selectionUndo).toHaveLength(2);
    // Marking what is already marked is not a new undo step.
    useStore.getState().markFaces([2, 3], 'keep_out');
    expect(useStore.getState().selectionUndo).toHaveLength(2);
    useStore.getState().undoSelection();
    expect(Array.from(useStore.getState().keepInTris)).toEqual([0, 1, 2]);
    expect(useStore.getState().keepOutTris.size).toBe(0);
  });
});

describe('project restoration', () => {
  it('restores source geometry and masks while clearing derived results', () => {
    const mesh = generateCubeMesh(10);
    useStore.getState().restoreProject({
      params: { ...DEFAULT_PARAMS, latticeType: 'bcc' },
      generationSeed: 123,
      originalMesh: mesh,
      meshInfo: analyzeMesh(mesh),
      meshFileName: 'restored.stl',
      sampleShape: null,
      sphereRadius: 25,
      keepOutTris: [1, 2],
      keepInTris: [3],
    });
    const state = useStore.getState();
    expect(state.meshFileName).toBe('restored.stl');
    expect(state.params.latticeType).toBe('bcc');
    expect(state.generationSeed).toBe(123);
    expect(Array.from(state.keepOutTris)).toEqual([1, 2]);
    expect(Array.from(state.keepInTris)).toEqual([3]);
    expect(state.resultMesh).toBeNull();
    expect(state.validation).toBeNull();
    expect(state.selectionUndo).toEqual([]);
  });
});

describe('workspace transitions', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
  });

  it('shows a newly selected sample in the view that was chosen, and nothing left of the last part', () => {
    useStore.getState().setSampleShape('cube');
    useStore.getState().setResultMesh(generateCubeMesh(10));
    useStore.getState().setViewMode('xray');
    useStore.getState().setSelectionMode('keep_in');
    useStore.getState().setComparing(true);

    useStore.getState().setSampleShape('cylinder');

    const state = useStore.getState();
    expect(state.viewMode).toBe('xray');
    expect(state.selectionMode).toBe('none');
    expect(state.comparing).toBe(false);
    expect(state.resultMesh).toBeNull();
  });

  it('does the same for an imported mesh, and cuts it across its shorter side', () => {
    const mesh = generateCubeMesh(10);
    // 10 × 40 × 10 mm.
    for (let i = 1; i < mesh.positions.length; i += 3) mesh.positions[i] *= 4;
    useStore.getState().setViewMode('lattice');
    useStore.getState().setSelectionMode('keep_out');
    useStore.getState().setComparing(true);

    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'bar.stl');

    const state = useStore.getState();
    expect(state.viewMode).toBe('lattice');
    expect(state.selectionMode).toBe('none');
    expect(state.comparing).toBe(false);
    expect(state.clipPlane).toEqual({ axis: 'x', position: 0.5, flipped: false });
  });

  it('has views to choose from once there is a part', () => {
    expect(canSelectView(useStore.getState())).toBe(false);
    useStore.getState().setSampleShape('sphere');
    expect(canSelectView(useStore.getState())).toBe(true);
  });

  it('clears a stale persisted camera when the viewport is reset', () => {
    const beforeSignal = useStore.getState().viewportResetSignal;
    useStore.getState().setViewerCameraState({
      position: [10, 10, 10],
      target: [0, 0, 0],
      up: [0, 0, 1],
      zoom: 1,
      savedAt: Date.now(),
    });

    useStore.getState().resetViewport();

    expect(useStore.getState().viewerCameraState).toBeNull();
    expect(useStore.getState().viewportResetSignal).toBe(beforeSignal + 1);
  });

  it('normalizes programmatic viewer background updates to local colors', () => {
    useStore.getState().setViewerBackground('url(https://attacker.example/pixel)');
    expect(useStore.getState().viewerBackground).toBe('#dfe4e8');

    useStore.getState().setViewerBackground('#A1b2C3');
    expect(useStore.getState().viewerBackground).toBe('#a1b2c3');
  });
});

describe('completed result staleness', () => {
  const mesh = generateCubeMesh(10);
  const validation: ValidationResult = {
    passed: true,
    outerDeviation: { passed: true, maxDeviation: 0, tolerance: 0.2 },
    minThickness: { passed: true, minMeasured: 1, required: 0.8, absoluteMin: 1, sampled: 10 },
    manifold: { passed: true, details: 'Mesh is manifold and watertight' },
    disconnected: { passed: true, fragmentCount: 1 },
    warnings: [],
  };

  function staleness() {
    const state = useStore.getState();
    return computeStaleness(state.resultSnapshot, selectGenerationInputs(state));
  }

  beforeEach(() => {
    useStore.getState().resetProject();
    useStore.getState().setSampleShape('cube');
    useStore.getState().setResultMesh(mesh, buildGenerationSnapshot(selectGenerationInputs(useStore.getState())));
    useStore.getState().setValidation(validation);
    useStore.getState().setViewMode('xray');
  });

  const edits = [
    ['cell size', () => useStore.getState().updateParams({ cellSize: 12 }), 'cell size'],
    ['validation tolerance', () => useStore.getState().updateParams({ toleranceMm: 0.4 }), 'tolerance'],
    ['lattice rotation', () => useStore.getState().updateParams({ latticeRotationDeg: [0, 0, 45] }), 'lattice rotation'],
    ['cell stretch', () => useStore.getState().updateParams({ cellScale: [1, 1, 2] }), 'cell stretch'],
    ['lattice type', () => useStore.getState().setLatticeType('bcc'), 'lattice type'],
    ['process preset', () => useStore.getState().setProcessPreset('SLA_DLP'), 'process'],
    ['variant', () => useStore.getState().setVariant('implicit_conformal'), 'skin'],
    ['seed', () => useStore.getState().reseedGeneration(), 'seed'],
    ['face constraints', () => useStore.getState().toggleKeepIn(1), 'painted faces'],
  ] as const;

  it.each(edits)('keeps completed geometry and its verdict, marked out of date, on %s changes', (_name, edit, change) => {
    expect(staleness().stale).toBe(false);
    edit();
    const state = useStore.getState();
    expect(state.resultMesh).toBe(mesh);
    expect(state.validation).toBe(validation);
    expect(state.viewMode).toBe('xray');
    expect(staleness().stale).toBe(true);
    expect(staleness().changes).toContain(change);
  });

  it('stays current for unchanged inputs and display-only edits', () => {
    useStore.getState().updateParams({ cellSize: 8, materialDensityGPerCm3: 1.2 });
    useStore.getState().setLatticeType('gyroid');
    useStore.getState().setViewerBackground('#112233');
    useStore.getState().setClipPlane({ axis: 'x' });
    expect(useStore.getState().resultMesh).toBe(mesh);
    expect(useStore.getState().validation).toBe(validation);
    expect(staleness().stale).toBe(false);
  });

  it('drops a completed result only when the model itself changes', () => {
    useStore.getState().setSampleShape('torus');
    expect(useStore.getState().resultMesh).toBeNull();
    expect(useStore.getState().resultSnapshot).toBeNull();
  });
});

describe('parameter continuity across model and type changes', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
  });

  it('keeps the user parameters when a sample part is chosen', () => {
    useStore.getState().updateParams({ cellSize: 6, wallThickness: 1.4, exportResolution: 5 });
    useStore.getState().setSampleShape('torus');
    expect(useStore.getState().params.cellSize).toBe(6);
    expect(useStore.getState().params.wallThickness).toBe(1.4);
    expect(useStore.getState().params.exportResolution).toBe(5);
  });

  it('restores the overwritten values when leaving a polygon surface type', () => {
    useStore.getState().setSampleShape('cube');
    useStore.getState().updateParams({ cellSize: 9, exportResolution: 3, minFeatureSize: 0.8 });

    useStore.getState().setLatticeType('hexagon');
    let p = useStore.getState().params;
    expect([p.cellSize, p.exportResolution, p.minFeatureSize, p.surfaceOnly, p.variant]).toEqual([5, 5, 2, true, 'implicit_conformal']);
    // The type's own values meet the minimum feature they are checked against.
    for (const size of [p.strutDiameter, p.surfaceDepth, p.shellThickness]) expect(size).toBeGreaterThanOrEqual(p.minFeatureSize);

    useStore.getState().setLatticeType('gyroid');
    p = useStore.getState().params;
    expect([p.cellSize, p.exportResolution, p.minFeatureSize, p.surfaceOnly, p.noShell, p.variant]).toEqual([9, 3, 0.8, false, false, 'shell_core']);
    expect(useStore.getState().polygonOverrideBackup).toBeNull();
  });

  it('does not clobber a value the user changed while the polygon type was active', () => {
    useStore.getState().setSampleShape('cube');
    useStore.getState().updateParams({ cellSize: 9 });
    useStore.getState().setLatticeType('triangle');
    useStore.getState().updateParams({ cellSize: 3 });
    useStore.getState().setLatticeType('hexagon');
    useStore.getState().setLatticeType('bcc');
    expect(useStore.getState().params.cellSize).toBe(3);
    expect(useStore.getState().params.surfaceOnly).toBe(false);
  });

  it('gives back the usual defaults when what a polygon type replaced is no longer known', () => {
    // After a reload the backup is gone, but the band settings are still in the parameters.
    const { params } = switchLatticeType({ params: DEFAULT_PARAMS, polygonOverrideBackup: null }, 'hexagon');
    const { params: after, polygonOverrideBackup } = switchLatticeType({ params, polygonOverrideBackup: null }, 'gyroid');
    expect(after).toEqual({ ...DEFAULT_PARAMS, latticeType: 'gyroid' });
    expect(polygonOverrideBackup).toBeNull();
  });

  it('works out the settings for another lattice without changing the current ones', () => {
    const params = { ...DEFAULT_PARAMS, cellSize: 11 };
    const before = structuredClone(params);
    expect(switchLatticeType({ params, polygonOverrideBackup: null }, 'bcc').params).toEqual({ ...params, latticeType: 'bcc' });
    expect(switchLatticeType({ params, polygonOverrideBackup: null }, 'triangle').params)
      .toMatchObject({ latticeType: 'triangle', surfaceOnly: true, cellSize: 5 });
    expect(switchLatticeType({ params, polygonOverrideBackup: null }, params.latticeType).params).toBe(params);
    expect(params).toEqual(before);
  });
});

describe('imported mesh fixes', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
  });

  it('rescales an imported mesh in place and keeps painted faces', () => {
    const mesh = generateCubeMesh(1);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'inch.stl');
    useStore.getState().toggleKeepOut(2);
    useStore.getState().setResultMesh(mesh);
    useStore.getState().pinCurrentResult();
    useStore.getState().setShowPinnedRun(true);
    useStore.getState().scaleOriginalMesh(25.4);
    const state = useStore.getState();
    // It would be shown on, and measured against, a part of another size.
    expect(state).toMatchObject({ pinnedRun: null, showPinnedRun: false });
    expect(state.meshInfo?.boundingBox.max[0]).toBeCloseTo(12.7, 5);
    expect(state.meshInfo?.volumeMm3).toBeCloseTo(25.4 ** 3, 1);
    expect(state.keepOutTris.has(2)).toBe(true);
    expect(state.resultMesh).toBeNull();
  });

  it('closes boundary loops and reports the edge counts', () => {
    const cube = generateCubeMesh(30);
    const open = {
      positions: cube.positions.slice(0, 10 * 9),
      normals: cube.normals.slice(0, 10 * 3),
      triCount: 10,
    };
    useStore.getState().setOriginalMesh(open, analyzeMesh(open), 'open.stl');
    expect(useStore.getState().closeMeshHoles()).toEqual({ before: 4, after: 0 });
    const state = useStore.getState();
    expect(state.meshInfo?.isWatertight).toBe(true);
    expect(state.meshInfo?.repaired).toBe(true);
    expect(state.originalMesh?.triCount).toBeGreaterThan(10);
    expect(useStore.getState().closeMeshHoles()).toBeNull();
  });
});

describe('parameter undo', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
    useStore.getState().setSampleShape('cube');
  });

  it('undoes and redoes parameter edits and seed changes on the shared stack', () => {
    useStore.getState().updateParams({ cellSize: 12 });
    useStore.getState().setLatticeType('bcc');
    const seedBefore = useStore.getState().generationSeed;
    useStore.getState().reseedGeneration();
    expect(useStore.getState().selectionUndo).toHaveLength(3);

    useStore.getState().undoSelection();
    expect(useStore.getState().generationSeed).toBe(seedBefore);
    useStore.getState().undoSelection();
    expect(useStore.getState().params.latticeType).toBe('gyroid');
    useStore.getState().undoSelection();
    expect(useStore.getState().params.cellSize).toBe(8);

    useStore.getState().redoSelection();
    expect(useStore.getState().params.cellSize).toBe(12);
  });

  it('undoes graded-density edits like other parameters', () => {
    useStore.getState().updateParams({ gradientEnabled: true });
    useStore.getState().updateParams({ gradientStrength: 0.8 });
    expect(useStore.getState().selectionUndo).toHaveLength(2);
    useStore.getState().undoSelection();
    expect(useStore.getState().params.gradientStrength).toBe(0.5);
    expect(useStore.getState().params.gradientEnabled).toBe(true);
    useStore.getState().undoSelection();
    expect(useStore.getState().params.gradientEnabled).toBe(false);
    useStore.getState().redoSelection();
    expect(useStore.getState().params.gradientEnabled).toBe(true);
  });

  it('collapses rapid edits of one field into a single undo step', () => {
    useStore.getState().updateParams({ cellSize: 9 });
    useStore.getState().updateParams({ cellSize: 9.5 });
    useStore.getState().updateParams({ cellSize: 10 });
    expect(useStore.getState().selectionUndo).toHaveLength(1);
    useStore.getState().updateParams({ wallThickness: 1.2 });
    expect(useStore.getState().selectionUndo).toHaveLength(2);
    useStore.getState().undoSelection();
    useStore.getState().undoSelection();
    expect(useStore.getState().params.cellSize).toBe(8);
    expect(useStore.getState().params.wallThickness).toBe(1);
  });

  it('discards a cancelled live edit even after the undo coalescing window', () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(0);
      useStore.getState().updateParams({ cellSize: 12 });
      const restoreUndo = useStore.getState().captureUndoCheckpoint();
      clock.mockReturnValue(2000);
      useStore.getState().updateParams({ cellSize: 24 });
      clock.mockReturnValue(4000);
      // NumericInput restores the focus-time value before restoring history.
      useStore.getState().updateParams({ cellSize: 12 });
      restoreUndo();
      useStore.getState().undoSelection();
      expect(useStore.getState().params.cellSize).toBe(8);
      useStore.getState().redoSelection();
      expect(useStore.getState().params.cellSize).toBe(12);
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves the pre-edit redo branch when a numeric edit is cancelled', () => {
    useStore.getState().setLatticeType('bcc');
    useStore.getState().undoSelection();
    const restoreUndo = useStore.getState().captureUndoCheckpoint();
    useStore.getState().updateParams({ cellSize: 24 });
    useStore.getState().updateParams({ cellSize: 8 });
    restoreUndo();
    expect(useStore.getState().selectionUndo).toHaveLength(0);
    useStore.getState().redoSelection();
    expect(useStore.getState().params.latticeType).toBe('bcc');
    expect(useStore.getState().params.cellSize).toBe(8);
  });

  it('ignores no-op edits and interleaves with painting history', () => {
    useStore.getState().updateParams({ cellSize: 8 });
    expect(useStore.getState().selectionUndo).toHaveLength(0);
    const mesh = generateCubeMesh(10);
    useStore.getState().setOriginalMesh(mesh, analyzeMesh(mesh), 'cube.stl');
    useStore.getState().toggleKeepOut(1);
    useStore.getState().updateParams({ cellSize: 6 });
    useStore.getState().undoSelection();
    expect(useStore.getState().params.cellSize).toBe(8);
    expect(useStore.getState().keepOutTris.has(1)).toBe(true);
    useStore.getState().undoSelection();
    expect(useStore.getState().keepOutTris.has(1)).toBe(false);
  });
});

describe('pinned run', () => {
  beforeEach(() => {
    useStore.getState().resetProject();
    useStore.getState().setSampleShape('cube');
  });

  it('keeps a pinned result across a regeneration and drops it with the model', () => {
    const first = generateCubeMesh(10);
    useStore.getState().setResultMesh(first, buildGenerationSnapshot(selectGenerationInputs(useStore.getState())));
    useStore.getState().pinCurrentResult();
    expect(useStore.getState().pinnedRun?.resultMesh).toBe(first);

    useStore.getState().updateParams({ cellSize: 12 });
    const second = generateCubeMesh(12);
    useStore.getState().setResultMesh(second, buildGenerationSnapshot(selectGenerationInputs(useStore.getState())));
    expect(useStore.getState().pinnedRun?.resultMesh).toBe(first);
    expect(useStore.getState().pinnedRun?.snapshot?.params.cellSize).toBe(8);

    useStore.getState().setShowPinnedRun(true);
    expect(useStore.getState().showPinnedRun).toBe(true);
    useStore.getState().setSampleShape('torus');
    expect(useStore.getState().pinnedRun).toBeNull();
    expect(useStore.getState().showPinnedRun).toBe(false);
  });

  it('cannot show a pinned run that does not exist', () => {
    useStore.getState().setShowPinnedRun(true);
    expect(useStore.getState().showPinnedRun).toBe(false);
  });
});
