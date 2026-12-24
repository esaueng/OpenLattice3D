import { describe, expect, it } from 'vitest';
import { MeshBVH } from './bvh';
import { buildCombinedSDF, buildSampleShapeLattice } from './lattice';
import { marchingCubes, marchingCubesRectangular } from './marching-cubes';
import { generateCubeMesh } from './mesh-analysis';
import { sampleShapeBounds, sampleShapeObjectSdf } from './sample-shapes';
import { withShortfall } from './shape-deviation';
import { SHORTFALL_SAMPLE_COUNT, measureSurfaceShortfall, meshSurfacePoints, sampleShapeSurfacePoints } from './surface-shortfall';
import type { Vec3 } from './vec3';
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
    expect(inset('sphere', 0).maxEdgeShortfall).toBeUndefined();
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

  /** A 30 mm cube with each face split into its own n x n grid of quads. */
  function cubeMesh(divisions: (axis: number, side: number) => number) {
    const positions: number[] = [];
    for (let axis = 0; axis < 3; axis++) {
      for (const side of [-1, 1]) {
        const n = divisions(axis, side);
        const at = (i: number, j: number) => {
          const p = [0, 0, 0];
          p[axis] = 15 * side; p[(axis + 1) % 3] = -15 + (30 * i) / n; p[(axis + 2) % 3] = side * (-15 + (30 * j) / n);
          return p;
        };
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            positions.push(...at(i, j), ...at(i + 1, j), ...at(i + 1, j + 1), ...at(i, j), ...at(i + 1, j + 1), ...at(i, j + 1));
          }
        }
      }
    }
    return { positions: new Float32Array(positions), triCount: positions.length / 9 };
  }

  it.each([99, 100, 101])('samples every face by its area next to one split %i times', (dense) => {
    const object = sampleShapeObjectSdf('cube', 25);
    // The face at x = +15 is 0.6 mm short; the one at x = -15 has about 20,000 triangles.
    const recessed = marchingCubes((x, y, z) => Math.max(object(x, y, z), x - 14.4), sampleShapeBounds('cube', 25, 2), 96);
    const points = meshSurfacePoints(cubeMesh((axis, side) => (axis === 0 && side === -1 ? dense : 1)));
    expect(points.length / 3).toBeGreaterThan(4000);
    expect(points.length / 3).toBeLessThanOrEqual(SHORTFALL_SAMPLE_COUNT);
    expect(measureSurfaceShortfall(recessed, points, object, object, solidParams).maxShortfall).toBeGreaterThan(0.58);
  });

  it.each([1, 7, 60])('tells edges from faces when the reference is split %i times', (divisions) => {
    const object = sampleShapeObjectSdf('cube', 25);
    // 0.69 mm voxels placed so that every edge is cut back 0.56 mm along its faces.
    const mesh = marchingCubes(object, { min: [-16.5, -16.5, -16.5], max: [16.5, 16.5, 16.5] }, 48);
    const measured = measureSurfaceShortfall(mesh, meshSurfacePoints(cubeMesh(() => divisions)), object, object, DEFAULT_PARAMS);
    expect(measured.maxShortfall).toBeLessThan(0.01);
    expect(measured.maxEdgeShortfall).toBeGreaterThan(0.35);
  });

  it('fails for small detail that is missing, not just rounded', () => {
    const cube = sampleShapeObjectSdf('cube', 25);
    // A pin 2 mm wide and 5 mm tall on top of the cube; no point on it is two voxels from an edge.
    const pin = (x: number, y: number, z: number) => {
      const radial = Math.hypot(x, y) - 1, axial = Math.abs(z - 15) - 5;
      return Math.hypot(Math.max(radial, 0), Math.max(axial, 0)) + Math.min(Math.max(radial, axial), 0);
    };
    const object = (x: number, y: number, z: number) => Math.min(cube(x, y, z), pin(x, y, z));
    const bounds = { min: [-16.5, -16.5, -16.5] as Vec3, max: [16.5, 16.5, 21.5] as Vec3 };
    const top = new Float64Array([0, 0, 20, 0.4, 0, 20, 0, 0.4, 20]);
    const measure = (field: typeof object) => measureSurfaceShortfall(marchingCubes(field, bounds, 48), top, object, object, DEFAULT_PARAMS);
    expect(measure(cube).maxShortfall).toBeGreaterThan(4.9);
    expect(measure(object).maxShortfall ?? 0).toBeLessThan(0.2);
  });

  /** Exact signed distance to a 30 mm long bar whose profile is a 30 mm square with a flat rib on top. */
  function ribbedBar(width: number, height: number) {
    const w = width / 2, top = 15 + height;
    const profile = [[-15, -15], [15, -15], [15, 15], [w, 15], [w, top], [-w, top], [-w, 15], [-15, 15]];
    return (x: number, y: number, z: number) => {
      let squared = Infinity, inside = false;
      for (let i = 0, j = profile.length - 1; i < profile.length; j = i++) {
        const [ax, az] = profile[i], ex = profile[j][0] - ax, ez = profile[j][1] - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez)));
        squared = Math.min(squared, (x - ax - ex * t) ** 2 + (z - az - ez * t) ** 2);
        if ((az > z) !== (profile[j][1] > z) && x < (ex * (z - az)) / ez + ax) inside = !inside;
      }
      const section = inside ? -Math.sqrt(squared) : Math.sqrt(squared), end = Math.abs(y) - 15;
      return Math.hypot(Math.max(section, 0), Math.max(end, 0)) + Math.min(Math.max(section, end), 0);
    };
  }

  // 0.69 mm voxels: every rib here is wider than one, so losing it is never rounding.
  it.each([[1.6, 0.8], [1.6, 0.3], [1, 0.8], [1, 0.4], [1, 6], [3, 0.3]])('fails for a missing flat rib %s mm wide and %s mm tall', (width, height) => {
    const object = ribbedBar(width, height);
    const cube = sampleShapeObjectSdf('cube', 25);
    const bounds = { min: [-16.5, -16.5, -16.5] as Vec3, max: [16.5, 16.5, 24.75] as Vec3 };
    const top: number[] = [];
    for (let i = 0; i <= 4; i++) for (let j = 0; j <= 12; j++) top.push(((i - 2) / 4) * width, j - 6, 15 + height);
    const measure = (field: typeof object) => measureSurfaceShortfall(
      marchingCubesRectangular(field, bounds, [48, 48, 60]), new Float64Array(top), object, object, DEFAULT_PARAMS,
    );
    expect(measure(cube).maxShortfall).toBeCloseTo(height, 2);
    // The rib itself is only rounded at its edges.
    expect(measure(object).maxShortfall ?? 0).toBeLessThan(0.01);
    expect(measure(object).maxEdgeShortfall).toBeGreaterThan(0.05);
  });

  it('does not count the rounded rim of an opening on a coarse grid', () => {
    const object = sampleShapeObjectSdf('cube', 25);
    const design = (x: number, y: number, z: number) => Math.max(object(x, y, z), 4 - Math.hypot(x, y));
    const mesh = marchingCubes(design, { min: [-16.5, -16.5, -16.5], max: [16.5, 16.5, 16.5] }, 48);
    const measured = measureSurfaceShortfall(mesh, meshSurfacePoints(cubeMesh(() => 60)), object, design, DEFAULT_PARAMS);
    expect(measured.maxShortfall).toBeLessThan(0.05);
  });

  it('reports nothing measured instead of 0 mm when there is nothing to compare', () => {
    const object = sampleShapeObjectSdf('cube', 25);
    const empty = { positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0 };
    const points = sampleShapeSurfacePoints('cube', 25);
    const unmeasured = { sampled: 0 };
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
    expect(withShortfall(outward, { maxEdgeShortfall: 0.5, sampled: 10 }, 0.2)).toEqual({ ...outward, maxEdgeShortfall: 0.5 });
    expect(withShortfall(outward, { sampled: 0 }, 0.2)).toBe(outward);
  });
});
