import { describe, expect, it } from 'vitest';
import { marchingCubes, type MarchingCubesResult } from '../geometry/marching-cubes';
import { SAMPLE_SHAPE_DIMENSIONS } from '../geometry/sample-shapes';
import { generateCubeMesh } from '../geometry/mesh-analysis';
import { checkTopology } from '../geometry/validation';
import type { Vec3 } from '../geometry/vec3';
import { DEFAULT_PARAMS, type SampleShape, type ValidationResult } from '../types/project';
import { kernelModule } from './kernel/__tests__/kernel-module';
import { LatticeKernel } from './kernel/kernel';
import {
  sampleShapeFields,
  unpackSurfaceSamples,
  validateGeneratedResult,
  type ValidationWorkerMessage,
} from './validation-core';

const SHAPES: SampleShape[] = ['sphere', 'cube', 'cylinder', 'torus', 'capsule'];
const SEED = 7;
const params = DEFAULT_PARAMS;

function bounds(shape: SampleShape): { min: Vec3; max: Vec3 } {
  const pad = params.cellSize * 0.5;
  switch (shape) {
    case 'sphere': return { min: [-25 - pad, -25 - pad, -25 - pad], max: [25 + pad, 25 + pad, 25 + pad] };
    case 'cube': {
      const e = SAMPLE_SHAPE_DIMENSIONS.cube.halfSize + pad;
      return { min: [-e, -e, -e], max: [e, e, e] };
    }
    case 'cylinder': return { min: [-15 - pad, -15 - pad, -20 - pad], max: [15 + pad, 15 + pad, 20 + pad] };
    case 'torus': return { min: [-28 - pad, -28 - pad, -8 - pad], max: [28 + pad, 28 + pad, 8 + pad] };
    case 'capsule': return { min: [-12 - pad, -12 - pad, -27 - pad], max: [12 + pad, 12 + pad, 27 + pad] };
  }
}

const meshes = new Map<SampleShape, MarchingCubesResult>();
function generated(shape: SampleShape): MarchingCubesResult {
  let mesh = meshes.get(shape);
  if (!mesh) {
    mesh = marchingCubes(sampleShapeFields(shape, 25, SEED).latticeSdf(params), bounds(shape), 72);
    meshes.set(shape, mesh);
  }
  return mesh;
}

function message(shape: SampleShape | null, mesh: MarchingCubesResult, overrides: Partial<ValidationWorkerMessage> = {}): ValidationWorkerMessage {
  return {
    type: 'validate',
    positions: mesh.positions,
    normals: mesh.normals,
    triCount: mesh.triCount,
    params,
    generationSeed: SEED,
    sphereMode: false,
    sphereRadius: 25,
    sampleShape: shape,
    ...overrides,
  };
}

function translated(mesh: MarchingCubesResult, offset: Vec3): MarchingCubesResult {
  const positions = mesh.positions.slice();
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] += offset[0];
    positions[i + 1] += offset[1];
    positions[i + 2] += offset[2];
  }
  return { ...mesh, positions };
}

describe('procedural validation measures outer deviation for every sample shape', () => {
  it.each(SHAPES)('%s: the generated lattice is measured and within tolerance', (shape) => {
    const validation = validateGeneratedResult(message(shape, generated(shape)));
    expect(validation.outerDeviation.sampled).toBeGreaterThan(0);
    expect(validation.outerDeviation.passed).toBe(true);
    expect(validation.outerDeviation.maxDeviation).toBeLessThanOrEqual(params.toleranceMm);
    expect(validation.outerDeviation.maxShortfall).toBeLessThanOrEqual(params.toleranceMm);
    expect(validation.outerDeviation.tolerance).toBe(params.toleranceMm);
  });

  it('fails a surface that a coarse grid pulled inside the object', () => {
    // At 48³ the torus skin is about one voxel thick and its outer face sinks.
    const coarse = marchingCubes(sampleShapeFields('torus', 25, SEED).latticeSdf(params), bounds('torus'), 48);
    const { outerDeviation, passed } = validateGeneratedResult(message('torus', coarse));
    expect(outerDeviation.maxDeviation).toBeLessThanOrEqual(params.toleranceMm);
    expect(outerDeviation.maxShortfall).toBeGreaterThan(params.toleranceMm);
    expect(outerDeviation.passed).toBe(false);
    expect(passed).toBe(false);
  });

  it('measures and warns about edges rounded beyond the tolerance', () => {
    const coarse = marchingCubes(sampleShapeFields('cube', 25, SEED).latticeSdf(params), bounds('cube'), 48);
    const { outerDeviation, warningDetails } = validateGeneratedResult(message('cube', coarse));
    expect(outerDeviation).toMatchObject({ passed: true, maxDeviation: 0 });
    // Marching cubes cuts the corner to a 0.75 mm chamfer: 0.75·√3·(2/3) mm short.
    expect(outerDeviation.maxEdgeShortfall).toBeCloseTo(0.866, 2);
    expect(warningDetails).toContainEqual({
      code: 'rounded-edges', message: 'Sharp edges come out up to 0.87 mm short of the model (tolerance 0.2 mm)',
    });
    expect(validateGeneratedResult(message('cube', generated('cube'), { params: { ...params, toleranceMm: 1 } })).warningDetails
      ?.some((warning) => warning.code === 'rounded-edges')).toBe(false);
  });

  it.each(SHAPES)('%s: a result poking 2x the tolerance outside the object fails', (shape) => {
    // Shift along +x: the +x extreme of every shape moves out by the full offset.
    const shift = 2 * params.toleranceMm;
    const validation = validateGeneratedResult(message(shape, translated(generated(shape), [shift, 0, 0])));
    expect(validation.outerDeviation.passed).toBe(false);
    expect(validation.outerDeviation.maxDeviation).toBeGreaterThan(params.toleranceMm);
    expect(validation.passed).toBe(false);
  });

  it('keeps legacy sphere mode (no sample shape) on the sphere envelope', () => {
    const mesh = generated('sphere');
    const legacy = validateGeneratedResult(message(null, mesh, { sphereMode: true }));
    const current = validateGeneratedResult(message('sphere', mesh));
    expect(legacy.outerDeviation).toEqual(current.outerDeviation);
  });

  it('reports an empty result as unmeasured with a warning, not a 0 mm pass', () => {
    const empty = { positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0 };
    const validation = validateGeneratedResult(message('torus', empty));
    expect(validation.outerDeviation).toMatchObject({ passed: false, sampled: 0 });
    expect(validation.warnings).toContain('Outer deviation could not be measured');
    expect(validation.warningDetails).toContainEqual({ code: 'deviation-unmeasured', message: 'Outer deviation could not be measured' });
    expect(validation.warningDetails).toContainEqual({ code: 'thickness-unmeasured', message: 'Minimum thickness could not be measured' });
    expect(validation.warnings).toEqual(validation.warningDetails?.map((warning) => warning.message));
    expect(validation.passed).toBe(false);
  });

  it.each([
    ['a sample shape', 'cube' as const, {}],
    ['an imported mesh', null, {
      meshPositions: generateCubeMesh(20).positions,
      meshNormals: generateCubeMesh(20).normals,
      meshTriCount: generateCubeMesh(20).triCount,
    }],
  ])('codes a skipped thin-section filter and the FDM warning for %s', (_name, shape, extra) => {
    const skipped = 'Cannot remove features under 0.8mm at this grid: samples are 0.60mm apart.';
    const fdm = { ...params, processPreset: 'FDM' as const, variant: 'implicit_conformal' as const };
    const validation = validateGeneratedResult(message(shape, generated('cube'), { ...extra, params: fdm, thinFilterSkipped: skipped }));
    expect(validation.warningDetails).toContainEqual({ code: 'thin-filter-skipped', message: skipped });
    expect(validation.warningDetails).toContainEqual({ code: 'fdm-open-lattice', message: 'FDM with open lattice exterior can be difficult to print' });
    expect(validation.warnings).toEqual(validation.warningDetails?.map((warning) => warning.message));
  });

  it('forwards thickness progress', () => {
    const fractions: number[] = [];
    validateGeneratedResult(message('cube', generated('cube')), (fraction) => fractions.push(fraction));
    expect(fractions.length).toBeGreaterThan(0);
    expect(fractions.every((fraction) => fraction > 0 && fraction <= 1)).toBe(true);
  });

  it('measures imported meshes against the reference BVH', () => {
    const reference = generateCubeMesh(20);
    const validation = validateGeneratedResult(message(null, translated(reference, [0.5, 0, 0]), {
      meshPositions: reference.positions,
      meshNormals: reference.normals,
      meshTriCount: reference.triCount,
    }));
    expect(validation.outerDeviation.passed).toBe(false);
    expect(validation.outerDeviation.maxDeviation).toBeGreaterThan(params.toleranceMm);
    expect(validation.outerDeviation.sampled).toBeGreaterThan(0);
  });

  it('reports an empty imported-mesh result as unmeasured, like the sample-shape path', () => {
    const reference = generateCubeMesh(20);
    const empty = { positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0 };
    const imported = validateGeneratedResult(message(null, empty, {
      meshPositions: reference.positions,
      meshNormals: reference.normals,
      meshTriCount: reference.triCount,
    }));
    const procedural = validateGeneratedResult(message('cube', empty));
    expect(imported.outerDeviation).toEqual(procedural.outerDeviation);
    expect(imported.outerDeviation).toMatchObject({ passed: false, maxDeviation: 0, sampled: 0 });
    expect(imported.warnings).toContain('Outer deviation could not be measured');
    expect(imported.warningDetails).toEqual(procedural.warningDetails);
    expect(imported.passed).toBe(false);
  });

  it('rejects a mesh-path request without the reference mesh', () => {
    expect(() => validateGeneratedResult(message(null, generated('cube')))).toThrow(/original mesh or a sample shape/);
  });
});

describe('validation with the geometry kernel', () => {
  const kernel = new LatticeKernel(kernelModule);

  it('counts the same fragments when a body is right at the sliver threshold', () => {
    const cube = (size: number, at: Vec3) => Array.from(generateCubeMesh(size).positions, (value, i) => value + at[i % 3]);
    // A millionth of the first body's volume, far enough out for rounding to have decided.
    const positions = new Float32Array([...cube(100, [1001, 1002, 1003]), ...cube(1, [1076, 1077, 1078])]);
    const mesh = { positions, normals: new Float32Array(positions.length / 3), triCount: positions.length / 9 };
    const [typescript, wasm] = [checkTopology(mesh), checkTopology(mesh, (soup, triCount) => kernel.census(soup, triCount))];
    expect(wasm).toEqual(typescript);
    expect(wasm.disconnected).toMatchObject({ fragmentCount: 1, sliverCount: 1 });
  });

  it('gives an open part the same deviation where two faces are equally near', () => {
    const sheet = (z: number) => Array.from({ length: 9 }, (_, i) => 2 * i - 9).flatMap((x) => [x, -1, z, x + 2, -1, z, x + 1, 1, z]);
    const meshPositions = new Float32Array([...sheet(0.25), ...sheet(-0.25)]);
    const part = { meshPositions, meshNormals: new Float32Array(meshPositions.length / 3), meshTriCount: meshPositions.length / 9 };
    const triangle = new Float32Array([-4.1, -0.1, 0, -3.9, -0.1, 0, -4, 0.2, 0]);
    const request = message(null, { positions: triangle, normals: new Float32Array([0, 0, 1]), triCount: 1 }, part);
    const [typescript, wasm] = [validateGeneratedResult(request), validateGeneratedResult(request, undefined, kernel)];
    expect(wasm.outerDeviation).toEqual(typescript.outerDeviation);
  });

  it('gives an open part the same deviation where rounding tells two faces apart', () => {
    const corners = [[0.1, 0.1], [8.3, 3.7], [0.1, 5]];
    const sheet = (z: number, shift: number) => [0, 1, 2].flatMap((i) => [...corners[(i + shift) % 3], z]);
    const triangle = new Float32Array([1, -1, 0, 1.2, -1, 0, 1, -1.2, 0]);
    const deviations = [];
    for (let shift = 0; shift < 9; shift++) {
      const meshPositions = new Float32Array([...sheet(0.25, shift % 3), ...sheet(-0.25, Math.floor(shift / 3))]);
      const request = message(null, { positions: triangle, normals: new Float32Array([0, 0, 1]), triCount: 1 }, {
        meshPositions, meshNormals: new Float32Array(6), meshTriCount: 2,
      });
      for (const using of [undefined, kernel]) deviations.push(validateGeneratedResult(request, undefined, using).outerDeviation.maxDeviation);
    }
    // The point is under the face listed first, whatever its corner order.
    for (const deviation of deviations) expect(deviation).toBeCloseTo(deviations[0], 9);
  });

  const close = (actual: ValidationResult, expected: ValidationResult) => {
    expect(actual.manifold).toEqual(expected.manifold);
    expect(actual.disconnected).toEqual(expected.disconnected);
    expect(actual.warnings).toEqual(expected.warnings);
    expect(actual.passed).toBe(expected.passed);
    expect(actual.minThickness.minMeasured).toBeCloseTo(expected.minThickness.minMeasured, 3);
    expect(actual.minThickness.sampled).toBe(expected.minThickness.sampled);
    expect(actual.outerDeviation.maxDeviation).toBeCloseTo(expected.outerDeviation.maxDeviation, 3);
    expect(actual.outerDeviation.sampled).toBe(expected.outerDeviation.sampled);
    expect(actual.outerDeviation.maxShortfall).toBeCloseTo(expected.outerDeviation.maxShortfall!, 3);
  };

  it('reaches the same verdict on a sample shape, a holed mesh and an imported mesh', () => {
    const mesh = generated('torus');
    const holed = { positions: mesh.positions.slice(90), normals: mesh.normals.slice(30), triCount: mesh.triCount - 10 };
    const part = generateCubeMesh(SAMPLE_SHAPE_DIMENSIONS.cube.halfSize * 2);
    const imported = message(null, generated('cube'), {
      meshPositions: part.positions, meshNormals: part.normals, meshTriCount: part.triCount, keepInTris: [0], keepOutTris: [4],
    });
    for (const request of [message('torus', mesh), message('torus', holed), imported]) {
      close(validateGeneratedResult(request, undefined, kernel), validateGeneratedResult(request));
    }
  });

  it('accepts the mesh in pieces', () => {
    const { positions, normals, triCount } = generated('sphere');
    const cut = Math.floor(triCount / 3);
    const parts = [
      { positions: positions.slice(0, cut * 9), normals: normals.slice(0, cut * 3) },
      { positions: positions.slice(cut * 9), normals: normals.slice(cut * 3) },
    ];
    const whole = message('sphere', generated('sphere'));
    expect(validateGeneratedResult({ ...whole, positions: undefined, normals: undefined, parts })).toEqual(validateGeneratedResult(whole));
    expect(() => validateGeneratedResult({ ...whole, positions: undefined })).toThrow('needs the generated mesh');
  });
});

describe('unpackSurfaceSamples', () => {
  it('unpacks positions, normals and optional hole scales', () => {
    const samples = unpackSurfaceSamples(
      new Float32Array([1, 2, 3, 4, 5, 6]),
      new Float32Array([0, 0, 1, 1, 0, 0]),
      new Float32Array([0.5, 1]),
    );
    expect(samples).toEqual([
      { pos: [1, 2, 3], normal: [0, 0, 1], holeScale: 0.5 },
      { pos: [4, 5, 6], normal: [1, 0, 0], holeScale: 1 },
    ]);
    expect(unpackSurfaceSamples(undefined, new Float32Array(3))).toEqual([]);
  });
});
