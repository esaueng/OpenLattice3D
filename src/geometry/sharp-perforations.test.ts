import { describe, expect, it } from 'vitest';
import { analyzeTopology, signedVolume } from './__tests__/helpers';
import { MeshBVH } from './bvh';
import { buildSurfaceHexLattice, indexPerforations, type SurfaceHexSample } from './lattice';
import { marchingCubes, type MarchingCubesResult } from './marching-cubes';
import { generateCubeMesh } from './mesh-analysis';
import { layoutPerforations, perforationGeometry } from './perforation';
import { SAMPLE_SHAPE_DIMENSIONS, sampleShapeBounds, sampleShapeObjectSdf } from './sample-shapes';
import { sharpenPerforations } from './sharp-perforations';
import { checkMinThickness, checkTopology, perforatedFaces } from './validation';
import { useStore } from '../store/useStore';
import type { LatticeParams, SampleShape } from '../types/project';
import { generateShapeSurfaceSamples } from '../workers/surface-sampling';
import type { Vec3 } from './vec3';

type Sdf = (x: number, y: number, z: number) => number;
type BandType = 'hexagon' | 'triangle';

const { cube, cylinder, torus, capsule } = SAMPLE_SHAPE_DIMENSIONS;
const SHAPE_SAMPLING = {
  radius: 25, halfSize: cube.halfSize, cylRadius: cylinder.radius, cylHalfHeight: cylinder.halfHeight,
  torusMajor: torus.majorRadius, torusTube: torus.tubeRadius, capRadius: capsule.radius, capHalfHeight: capsule.halfHeight,
};

/** The parameters the app sets when the type is picked. */
function shippedParams(type: BandType): LatticeParams {
  useStore.getState().resetProject();
  useStore.getState().setLatticeType(type);
  return useStore.getState().params;
}

function band(object: Sdf, bounds: { min: Vec3; max: Vec3 }, params: LatticeParams, samples: SurfaceHexSample[], resolution: number) {
  const holes = layoutPerforations(samples, object, perforationGeometry(params));
  const sdf = buildSurfaceHexLattice(object, params, holes);
  const raw = marchingCubes(sdf, bounds, resolution);
  const cells: Vec3 = [resolution, resolution, resolution];
  const voxel = Math.max(...bounds.max.map((max, axis) => max - bounds.min[axis])) / resolution;
  const sharpen = () => sharpenPerforations(raw, object, params, holes, { bounds, cells });
  return { object, params, holes, sdf, raw, voxel, sharpen };
}

function shapeBand(type: BandType, shape: SampleShape, resolution: number) {
  const params = shippedParams(type);
  return band(
    sampleShapeObjectSdf(shape, 25), sampleShapeBounds(shape, 25, params.cellSize * 0.5), params,
    generateShapeSurfaceSamples(shape, SHAPE_SAMPLING, 320, params.cellSize * 0.75, 11), resolution,
  );
}

/** How the triangles in and around the holes lie on the exact surface, in voxels. */
function measureHoles(mesh: MarchingCubesResult, { holes, sdf, params, voxel }: ReturnType<typeof band>) {
  const geometry = perforationGeometry(params);
  const { near, halfDepth } = indexPerforations(holes, geometry, params.cellSize);
  const errors: number[] = [];
  let area = 0, foldedArea = 0, weighted = 0;
  for (let triangle = 0; triangle < mesh.triCount; triangle++) {
    const at = (corner: number, axis: number) => mesh.positions[triangle * 9 + corner * 3 + axis];
    const middle = [0, 1, 2].map((axis) => (at(0, axis) + at(1, axis) + at(2, axis)) / 3) as Vec3;
    const besideHole = near(...middle).some(({ pos, normal, circumRadius }) => {
      const offset = middle.map((value, axis) => value - pos[axis]);
      const along = offset[0] * normal[0] + offset[1] * normal[1] + offset[2] * normal[2];
      return Math.abs(along) < halfDepth + voxel
        && Math.hypot(...offset) ** 2 - along ** 2 < (circumRadius + voxel) ** 2;
    });
    if (!besideHole) continue;
    errors.push(Math.abs(sdf(...middle)) / voxel);
    const [u, v] = [1, 2].map((corner) => [0, 1, 2].map((axis) => at(corner, axis) - at(0, axis)));
    const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const size = Math.hypot(...normal) / 2;
    const step = voxel * 1e-3;
    const outward = [0, 1, 2].map((axis) => {
      const [ahead, behind] = [step, -step].map((move) => middle.map((value, i) => (i === axis ? value + move : value)) as Vec3);
      return sdf(...ahead) - sdf(...behind);
    });
    area += size;
    weighted += size * errors[errors.length - 1];
    if (normal[0] * outward[0] + normal[1] * outward[1] + normal[2] * outward[2] < 0) foldedArea += size;
  }
  errors.sort((a, b) => a - b);
  return { count: errors.length, p95: errors[Math.floor(errors.length * 0.95)], mean: weighted / area, folded: foldedArea / area };
}

const SHIPPED = (['hexagon', 'triangle'] as const).flatMap((type) => (
  ['sphere', 'cube', 'cylinder', 'torus', 'capsule'] as const).map((shape) => [type, shape] as const));

describe('sharp hole edges', () => {
  it.each(SHIPPED)('%s on the %s: puts the edges back without opening the mesh', (type, shape) => {
    // Regression: hole rims were saw-toothed, up to a voxel deep.
    const made = shapeBand(type, shape, 96);
    const sharp = made.sharpen();
    const before = measureHoles(made.raw, made), after = measureHoles(sharp, made);
    expect(before.count).toBeGreaterThan(5000);
    expect(before.p95).toBeGreaterThan(0.1);
    expect(after.p95).toBeLessThan(0.02);
    expect(after.mean).toBeLessThan(before.mean * 0.1);
    expect(after.folded).toBeLessThan(2.5e-3);

    const topology = analyzeTopology(sharp);
    expect(topology).toMatchObject({
      boundaryEdges: 0, nonManifoldEdges: 0, degenerateTriangles: 0,
      eulerCharacteristic: analyzeTopology(made.raw).eulerCharacteristic,
    });
    expect(sharp.triCount).toBeLessThan(made.raw.triCount * 1.5);
    expect(signedVolume(sharp) / signedVolume(made.raw)).toBeCloseTo(1, 2);

    const { params, object, sdf } = made;
    const thickness = checkMinThickness(sdf, sharp, params.minFeatureSize, 600, undefined, perforatedFaces(object, null, params));
    expect(thickness.passed).toBe(true);
    const { manifold, disconnected } = checkTopology(sharp);
    expect(manifold.passed).toBe(true);
    expect(disconnected).toMatchObject({ passed: true, voidCount: 0 });
  });

  it.each(SHIPPED)('%s on the %s: stays closed on a coarse grid', (type, shape) => {
    const { raw, sharpen } = shapeBand(type, shape, 40);
    expect(analyzeTopology(sharpen())).toMatchObject({
      boundaryEdges: 0, nonManifoldEdges: 0, eulerCharacteristic: analyzeTopology(raw).eulerCharacteristic,
    });
  });

  it('works on an imported mesh', () => {
    const part = generateCubeMesh(24);
    const bvh = new MeshBVH(part.positions, part.normals, part.triCount);
    const params = shippedParams('hexagon');
    const samples: SurfaceHexSample[] = [];
    for (const x of [-5, 5]) {
      for (const y of [-5, 5]) {
        samples.push({ pos: [x, y, 12], normal: [0, 0, 1] }, { pos: [12, x, y], normal: [1, 0, 0] });
      }
    }
    const made = band((x, y, z) => bvh.signedDistance([x, y, z]), { min: [-14, -14, -14], max: [14, 14, 14] }, params, samples, 64);
    expect(made.holes.length).toBeGreaterThan(0);
    const sharp = made.sharpen();
    expect(analyzeTopology(sharp)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0 });
    expect(measureHoles(sharp, made).mean).toBeLessThan(measureHoles(made.raw, made).mean * 0.1);
  });

  it('is deterministic and leaves its input alone', () => {
    const { raw, sharpen } = shapeBand('triangle', 'torus', 64);
    const before = raw.positions.slice();
    expect(sharpen()).toEqual(sharpen());
    expect(raw.positions).toEqual(before);
  });

  it('returns a mesh without holes as it is', () => {
    const params = shippedParams('hexagon');
    const made = band(sampleShapeObjectSdf('sphere', 25), sampleShapeBounds('sphere', 25, 3), params, [], 32);
    expect(made.sharpen()).toBe(made.raw);
  });
});
