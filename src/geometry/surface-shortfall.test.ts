import { describe, expect, it } from 'vitest';
import { MeshBVH } from './bvh';
import { buildCombinedSDF, buildSampleShapeLattice } from './lattice';
import { marchingCubes } from './marching-cubes';
import { generateCubeMesh } from './mesh-analysis';
import { sampleShapeBounds, sampleShapeObjectSdf } from './sample-shapes';
import { withShortfall } from './shape-deviation';
import { measureSurfaceShortfall, meshSurfacePoints, sampleShapeSurfacePoints } from './surface-shortfall';
import { DEFAULT_PARAMS, type LatticeParams, type SampleShape } from '../types/project';

const SHAPES: SampleShape[] = ['sphere', 'cube', 'cylinder', 'torus', 'capsule'];
const solidParams: LatticeParams = { ...DEFAULT_PARAMS, shellThickness: 5 };

/** A solid copy of the shape shrunk by `inset` mm, against the full-size shape. */
function inset(shape: SampleShape, inset: number, grid = 96) {
  const object = sampleShapeObjectSdf(shape, 25);
  const mesh = marchingCubes((x, y, z) => object(x, y, z) + inset, sampleShapeBounds(shape, 25, 2), grid);
  return measureSurfaceShortfall(mesh, sampleShapeSurfacePoints(shape, 25), object, object, solidParams);
}

describe('surface shortfall', () => {
  it.each(SHAPES)('%s: sample points lie on the exact surface', (shape) => {
    const sdf = sampleShapeObjectSdf(shape, 25);
    const points = sampleShapeSurfacePoints(shape, 25);
    expect(points.length).toBeGreaterThan(3000);
    for (let i = 0; i < points.length; i += 3) {
      expect(Math.abs(sdf(points[i], points[i + 1], points[i + 2]))).toBeLessThan(1e-4);
    }
  });

  it.each(SHAPES)('%s: measures a uniform inset', (shape) => {
    const measured = inset(shape, 0.6);
    expect(measured.sampled).toBeGreaterThan(1000);
    expect(measured.maxShortfall).toBeGreaterThan(0.58);
    expect(measured.maxShortfall).toBeLessThan(0.68);
  });

  it('finds surface that is missing by far more than the first search radius', () => {
    expect(inset('sphere', 9).maxShortfall).toBeCloseTo(9, 1);
  });

  it('separates rounded edges from faces', () => {
    const { maxShortfall, maxEdgeShortfall } = inset('cube', 0);
    expect(maxShortfall).toBeLessThan(1e-3);
    expect(maxEdgeShortfall).toBeGreaterThan(0.02);
    expect(maxEdgeShortfall).toBeLessThan((34 / 96) * 1.2);
    expect(inset('sphere', 0).maxEdgeShortfall).toBe(0);
  });

  it('does not call an outward offset a shortfall', () => {
    expect(inset('sphere', -0.6)).toMatchObject({ maxShortfall: 0 });
  });

  it.each<[string, SampleShape, Partial<LatticeParams>]>([
    ['escape holes', 'cube', { escapeHoles: true, escapeHoleDiameter: 6 }],
    ['an open gyroid', 'cube', { noShell: true }],
    ['an open neovius', 'cylinder', { noShell: true, latticeType: 'neovius' }],
    ['an open schwarzD', 'cylinder', { noShell: true, latticeType: 'schwarzD' }],
    ['open struts', 'cylinder', { noShell: true, latticeType: 'bcc' }],
    ['a surface band', 'cube', { surfaceOnly: true, surfaceDepth: 4 }],
  ])('ignores the openings of %s and their rounded rims', (_name, shape, overrides) => {
    const params: LatticeParams = { ...DEFAULT_PARAMS, ...overrides };
    const object = sampleShapeObjectSdf(shape, 25);
    const design = buildSampleShapeLattice(shape, 25, params, 1);
    const measure = (field: typeof design) => measureSurfaceShortfall(
      marchingCubes(field, sampleShapeBounds(shape, 25, 2), 120), sampleShapeSurfacePoints(shape, 25), object, design, params,
    );
    const measured = measure(design);
    expect(measured.sampled).toBeGreaterThan(0);
    expect(measured.maxShortfall).toBeLessThan(0.1);
    // Material that really stops short is still found between the openings.
    const short = measure((x, y, z) => Math.max(design(x, y, z), object(x, y, z) + 0.6)).maxShortfall;
    expect(short).toBeGreaterThan(0.58);
    expect(short).toBeLessThan(0.8);
  });

  it('measures an imported mesh, including the corners of a 12-triangle cube', () => {
    const cube = generateCubeMesh(20);
    const bvh = new MeshBVH(cube.positions, cube.normals, cube.triCount);
    const object = (x: number, y: number, z: number) => bvh.signedDistance([x, y, z]);
    const design = buildCombinedSDF({ bvh, params: DEFAULT_PARAMS });
    const mesh = marchingCubes(design, { min: [-14, -14, -14], max: [14, 14, 14] }, 48);
    const measured = measureSurfaceShortfall(mesh, meshSurfacePoints(cube), object, design, DEFAULT_PARAMS);
    expect(measured.maxShortfall).toBeLessThan(0.05);
    expect(measured.maxEdgeShortfall).toBeGreaterThan(0.05);
  });

  it('reports nothing measured instead of 0 mm when there is nothing to compare', () => {
    const object = sampleShapeObjectSdf('cube', 25);
    const empty = { positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0 };
    const points = sampleShapeSurfacePoints('cube', 25);
    const unmeasured = { maxShortfall: 0, maxEdgeShortfall: 0, sampled: 0 };
    expect(measureSurfaceShortfall(empty, points, object, object, solidParams)).toEqual(unmeasured);
    const mesh = marchingCubes(object, sampleShapeBounds('cube', 25, 2), 24);
    expect(measureSurfaceShortfall(mesh, points, object, () => 1, solidParams)).toEqual(unmeasured);
    // The designed field does not describe struts that thin-feature removal took away.
    expect(measureSurfaceShortfall(mesh, points, object, object, { ...solidParams, noShell: true, thinSectionFilter: 1 })).toEqual(unmeasured);
  });

  it('fails the deviation check for faces only and leaves an unmeasured check alone', () => {
    const outward = { passed: true, maxDeviation: 0.01, sampled: 2000 };
    expect(withShortfall(outward, { maxShortfall: 0.1, maxEdgeShortfall: 0.5, sampled: 10 }, 0.2))
      .toEqual({ ...outward, maxShortfall: 0.1, maxEdgeShortfall: 0.5 });
    expect(withShortfall(outward, { maxShortfall: 0.3, maxEdgeShortfall: 0, sampled: 10 }, 0.2).passed).toBe(false);
    expect(withShortfall(outward, { maxShortfall: 0, maxEdgeShortfall: 0, sampled: 0 }, 0.2)).toBe(outward);
  });
});
