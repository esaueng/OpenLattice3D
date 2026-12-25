import { describe, expect, it } from 'vitest';
import { generateCubeMesh } from '../geometry/mesh-analysis';
import { DEFAULT_PARAMS, type LatticeParams } from '../types/project';
import type { GenerationInputs } from './generation-snapshot';
import { modelKeyFor, shapeKeyFor } from './shape-key';

function inputs(params: Partial<LatticeParams> = {}, rest: Partial<GenerationInputs> = {}): GenerationInputs {
  return {
    params: { ...DEFAULT_PARAMS, ...params },
    generationSeed: 7,
    originalMesh: null,
    meshFileName: 'Sphere',
    sampleShape: 'sphere',
    sphereMode: true,
    sphereRadius: 25,
    keepOutTris: new Set(),
    keepInTris: new Set(),
    ...rest,
  };
}

const key = (...args: Parameters<typeof inputs>) => shapeKeyFor(inputs(...args));

describe('shape key', () => {
  it.each<[string, Partial<LatticeParams>]>([
    ['detail', { exportResolution: 9 }],
    ['the process', { processPreset: 'FDM' }],
    ['the tolerance', { toleranceMm: 0.05 }],
    ['the density', { materialDensityGPerCm3: 2.7 }],
    ['the strength of a gradient that is off', { gradientStrength: 0.9 }],
    ['escape holes that are off', { escapeHoleDiameter: 9, escapeHoleCount: 4 }],
    ['the solid depth without marked faces', { keepInDepth: 6 }],
  ])('stays the same when only %s changes', (_name, params) => {
    expect(key(params)).toBe(key());
  });

  it.each<[string, Partial<LatticeParams>, Partial<GenerationInputs>?]>([
    ['the cell size', { cellSize: 9 }],
    ['the lattice', { latticeType: 'bcc' }],
    ['the rotation', { latticeRotationDeg: [0, 0, 45] }],
    ['a gradient', { gradientEnabled: true }],
    ['removal of thin features', { thinSectionFilter: 0.8 }],
    ['escape holes', { escapeHoles: true }],
    ['the seed', {}, { generationSeed: 8 }],
    ['the part', {}, { sampleShape: 'cube' }],
    ['marked faces', {}, { keepInTris: new Set([3]) }],
  ])('changes with %s', (_name, params, rest) => {
    expect(key(params, rest)).not.toBe(key());
  });

  it('counts a setting again once it takes effect', () => {
    const marked = { keepInTris: new Set([1, 2]) };
    expect(key({ keepInDepth: 6 }, marked)).not.toBe(key({}, marked));
    expect(key({ escapeHoles: true, escapeHoleDiameter: 9 })).not.toBe(key({ escapeHoles: true }));
    expect(key({ gradientEnabled: true, gradientStrength: 0.9 })).not.toBe(key({ gradientEnabled: true }));
    // Whether thin features can be removed depends on the detail.
    expect(key({ thinSectionFilter: 0.8, exportResolution: 9 })).not.toBe(key({ thinSectionFilter: 0.8 }));
  });

  it('does not depend on the order faces were marked in', () => {
    expect(key({}, { keepOutTris: new Set([5, 1, 3]) })).toBe(key({}, { keepOutTris: new Set([3, 5, 1]) }));
  });

  it('names a mesh by identity, so a rescaled copy is another part', () => {
    const [mesh, other] = [generateCubeMesh(10), generateCubeMesh(10)];
    const imported = { originalMesh: mesh, sampleShape: null, sphereRadius: 25 };
    expect(modelKeyFor(imported)).toBe(modelKeyFor({ ...imported }));
    expect(modelKeyFor(imported)).not.toBe(modelKeyFor({ ...imported, originalMesh: other }));
    expect(modelKeyFor({ originalMesh: null, sampleShape: null, sphereRadius: 25 })).toBeNull();
  });
});
