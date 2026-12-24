// The kernel re-implements the field, the search tree, extraction and the
// topology census. Each is held to the TypeScript original here.
import { describe, expect, it } from 'vitest';
import { MeshBVH } from '../../geometry/bvh';
import { resolveEscapeHoleCenters, shouldApplyEscapeHoles } from '../../geometry/escape-holes';
import { buildCombinedSDF, buildSampleShapeLattice } from '../../geometry/lattice';
import { generateCubeMesh, generateSphereMesh } from '../../geometry/mesh-analysis';
import { measureCensus } from '../../geometry/mesh-topology';
import { sampleShapeBounds } from '../../geometry/sample-shapes';
import type { TriangleMesh } from '../../geometry/stl-parser';
import type { Vec3 } from '../../geometry/vec3';
import { DEFAULT_PARAMS, type LatticeParams, type LatticeType, type SampleShape } from '../../types/project';
import { analyzeTopology, signedVolume } from '../../geometry/__tests__/helpers';
import { InlineKernelWorker } from '../../backend/wasm-backend';
import { kernelModule } from './__tests__/kernel-module';
import { LatticeKernel } from './kernel';
import { KernelEngine, type KernelRequest } from './kernel-engine';
import { subsetSoup } from './mesh-distance';
import { encodeScene, kernelSupports } from './scene';

const LATTICES: LatticeType[] = [
  'gyroid', 'schwarzP', 'schwarzD', 'neovius', 'iwp', 'spinodal',
  'bcc', 'octet', 'diamond', 'voronoi', 'hexagon', 'triangle',
];
const SHAPES: SampleShape[] = ['sphere', 'cube', 'cylinder', 'torus', 'capsule'];
const RADIUS = 25;
const kernel = new LatticeKernel(kernelModule);

type Field = (x: number, y: number, z: number) => number;
type Bounds = { min: Vec3; max: Vec3 };

function boundsOf(mesh: TriangleMesh): Bounds {
  return new MeshBVH(mesh.positions, mesh.normals, mesh.triCount).getBounds();
}

function grow({ min, max }: Bounds, pad: number): Bounds {
  return { min: min.map((value) => value - pad) as Vec3, max: max.map((value) => value + pad) as Vec3 };
}

/** Largest difference between the two fields, and sign disagreements, over an oblique plane. */
function comparePlane(config: Float64Array, meshes: [number, number, number], field: Field, { min, max }: Bounds) {
  const size = 40;
  const span = max.map((value, axis) => value - min[axis]);
  const u: Vec3 = [(span[0] * 0.9) / size, (span[1] * 0.1) / size, (span[2] * 0.05) / size];
  const v: Vec3 = [(-span[0] * 0.05) / size, (span[1] * 0.6) / size, (span[2] * 0.6) / size];
  const origin = min.map((low, axis) => (low + max[axis]) / 2 - (u[axis] + v[axis]) * (size / 2) + 0.37) as Vec3;
  const scene = kernel.createScene(config, ...meshes);
  const frame = new Float64Array([...origin, ...u, ...v, 0, 0, 0]);
  // A band wider than the part asks for the exact value everywhere.
  const values = kernel.samplePlane(scene, frame, size, 0, size, 1e9);
  kernel.freeScene(scene);
  let worst = 0;
  let signs = 0;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const at = [0, 1, 2].map((axis) => origin[axis] + i * u[axis] + j * v[axis]);
      const expected = field(at[0], at[1], at[2]);
      const actual = values[j * size + i];
      worst = Math.max(worst, Math.abs(expected - actual) / (1 + Math.abs(expected)));
      if (expected < 0 !== actual < 0 && Math.abs(expected) > 1e-4) signs++;
    }
  }
  return { worst, signs };
}

const VARIATIONS: [string, Partial<LatticeParams>, number][] = [
  ['shell and core', {}, 0],
  ['no shell', { noShell: true }, 0],
  ['surface only', { surfaceOnly: true, surfaceDepth: 3 }, 0],
  ['conformal', { variant: 'implicit_conformal' }, 0],
  ['graded', { gradientEnabled: true, gradientStrength: 0.8 }, 0],
  ['rotated and stretched', { latticeRotationDeg: [20, -35, 50], cellScale: [1.4, 0.7, 1] }, 0],
  ['stretched to the limit', { cellScale: [4, 0.25, 1] }, 0],
  ['seeded', {}, 12345],
  ['holes along x', { escapeHoles: true, escapeHoleCount: 4, escapeHoleAxis: 'x' }, 0],
  ['holes along y', { escapeHoles: true, escapeHoleCount: 1, escapeHoleAxis: 'y' }, 0],
  ['clicked holes', { escapeHoles: true, escapeHolePlacement: 'manual', escapeHoleManualCenters: [3, 4, 0, -6, 2, 1] }, 0],
];

describe('kernel field', () => {
  const part = generateCubeMesh(24);

  it.each(LATTICES)('matches the TypeScript field for %s in every mode', (latticeType) => {
    const tree = new MeshBVH(part.positions, part.normals, part.triCount);
    const packed = kernel.buildMesh(part.positions, part.triCount);
    for (const [name, change, seed] of VARIATIONS) {
      const params = { ...DEFAULT_PARAMS, latticeType, ...change };
      if (!kernelSupports(params)) continue;
      for (const shape of [null, ...SHAPES]) {
        const object = shape ? { kind: 'shape' as const, shape, sphereRadius: RADIUS } : { kind: 'mesh' as const };
        const bounds = shape ? sampleShapeBounds(shape, RADIUS, 0) : tree.getBounds();
        const holes = shouldApplyEscapeHoles(params) ? resolveEscapeHoleCenters(bounds, params) : [];
        const field = shape
          ? buildSampleShapeLattice(shape, RADIUS, params, seed)
          : buildCombinedSDF({ bvh: tree, params, generationSeed: seed });
        const { worst, signs } = comparePlane(
          encodeScene(params, seed, object, holes), [shape ? 0 : packed, 0, 0], field, grow(bounds, 4),
        );
        expect(signs, `${name} on ${shape ?? 'mesh'}: signs`).toBe(0);
        expect(worst, `${name} on ${shape ?? 'mesh'}: largest difference`).toBeLessThan(1e-4);
      }
    }
    kernel.release(packed);
  });

  const sphere = generateSphereMesh(12, 24);
  const moved: TriangleMesh = { ...sphere, positions: sphere.positions.map((value, i) => value + [4000, -2500, 900][i % 3]) };
  const open: TriangleMesh = {
    positions: sphere.positions.slice(9 * 40),
    normals: sphere.normals.slice(3 * 40),
    triCount: sphere.triCount - 40,
  };

  it.each([
    ['painted faces', part, [0, 1], [4, 5]],
    ['a part far from the origin', moved, [], []],
    ['a mesh with a hole in it', open, [], []],
  ] as const)('matches on %s', (_name, mesh, keepOutTris, keepInTris) => {
    const tree = new MeshBVH(mesh.positions, mesh.normals, mesh.triCount);
    const pack = (triangles: readonly number[]) => {
      const soup = subsetSoup(mesh.positions, mesh.triCount, triangles);
      return soup.length > 0 ? kernel.buildMesh(soup, soup.length / 9) : 0;
    };
    const meshes: [number, number, number] = [kernel.buildMesh(mesh.positions, mesh.triCount), pack(keepInTris), pack(keepOutTris)];
    for (const latticeType of ['gyroid', 'octet'] as const) {
      const params = { ...DEFAULT_PARAMS, latticeType, keepInDepth: 4 };
      const field = buildCombinedSDF({
        bvh: tree, params, generationSeed: 0, keepOutTris: new Set(keepOutTris), keepInTris: new Set(keepInTris),
      });
      const { worst, signs } = comparePlane(encodeScene(params, 0, { kind: 'mesh' }, []), meshes, field, grow(boundsOf(mesh), 4));
      expect(signs).toBe(0);
      // Single precision resolves 0.0005 mm four metres out.
      expect(worst).toBeLessThan(mesh === moved ? 1e-3 : 1e-4);
    }
    for (const pointer of meshes) kernel.release(pointer);
  });

  it('measures the same distances to a mesh as MeshBVH', () => {
    const tree = new MeshBVH(sphere.positions, sphere.normals, sphere.triCount);
    const packed = kernel.buildMesh(sphere.positions, sphere.triCount);
    for (let i = 0; i < 2000; i++) {
      const [x, y, z] = [((i * 37) % 101) - 50, ((i * 53) % 97) - 48, ((i * 71) % 89) - 44].map((value) => value * 0.6 + 0.013);
      expect(kernel.meshDistance(packed, x, y, z, true)).toBeCloseTo(tree.signedDistance([x, y, z]), 4);
      expect(kernel.meshDistance(packed, x, y, z, false)).toBeCloseTo(tree.closestDistance(x, y, z), 4);
    }
    kernel.release(packed);
  });
});

function request(params: LatticeParams, mesh: TriangleMesh | null, cells: number): KernelRequest {
  return {
    params,
    generationSeed: 7,
    object: mesh ? { kind: 'mesh' } : { kind: 'shape', shape: 'torus', sphereRadius: RADIUS },
    mesh: mesh && { key: 1, positions: mesh.positions, triCount: mesh.triCount },
    keepOutTris: [],
    keepInTris: [],
    bounds: mesh ? grow(boundsOf(mesh), 4) : sampleShapeBounds('torus', RADIUS, 4),
    gridCells: [cells, cells, cells],
    holeCenters: [],
  };
}

describe('kernel extraction', () => {
  const engine = (workers: number) => new KernelEngine(
    () => workers, () => new InlineKernelWorker(), () => Promise.resolve(kernelModule),
  );

  it.each(LATTICES)('closes the %s surface across tile seams without a repair pass', async (latticeType) => {
    const one = engine(1);
    for (const mesh of [generateCubeMesh(24), null]) {
      const result = (await one.generate(request({ ...DEFAULT_PARAMS, latticeType }, mesh, 70), () => {}))!;
      expect(result.triCount).toBeGreaterThan(1000);
      expect(analyzeTopology(result)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0 });
      expect(signedVolume(result)).toBeGreaterThan(0);
    }
  });

  it.each(['gyroid', 'octet', 'voronoi'] as const)('puts %s vertices where the TypeScript samples cross zero', async (latticeType) => {
    const params = { ...DEFAULT_PARAMS, latticeType };
    const part = generateCubeMesh(24);
    const cells = 40;
    const run = request(params, part, cells);
    const { min, max } = run.bounds;
    const step = max.map((high, axis) => (high - min[axis]) / cells);
    const field = buildCombinedSDF({
      bvh: new MeshBVH(part.positions, part.normals, part.triCount), params, generationSeed: run.generationSeed,
    });
    const at = (index: readonly number[]) => field(...(index.map((i, axis) => min[axis] + i * step[axis]) as Vec3));
    const { positions } = (await engine(1).generate(run, () => {}))!;
    let worst = 0;
    for (let i = 0; i < positions.length; i += 3) {
      const grid = [0, 1, 2].map((axis) => (positions[i + axis] - min[axis]) / step[axis]);
      const off = grid.map((value) => Math.abs(value - Math.round(value)));
      const axis = off.indexOf(Math.max(...off));
      const low = grid.map((value, a) => (a === axis ? Math.floor(value) : Math.round(value)));
      const high = low.map((value, a) => (a === axis ? value + 1 : value));
      const [a, b] = [at(low), at(high)];
      worst = Math.max(worst, Math.abs(a + (b - a) * (grid[axis] - low[axis])));
    }
    expect(worst).toBeLessThan(1e-3);
  });

  it('produces the same bytes for any number of workers', async () => {
    const params = { ...DEFAULT_PARAMS, latticeType: 'voronoi' as const };
    const mesh = generateSphereMesh(12, 24);
    const runs = await Promise.all([1, 3, 8].map((workers) => engine(workers).generate(request(params, mesh, 70), () => {})));
    expect(runs[1]!.positions).toEqual(runs[0]!.positions);
    expect(runs[2]!.positions).toEqual(runs[0]!.positions);
    expect(runs[2]!.normals).toEqual(runs[0]!.normals);
  });

  it('samples signs that agree with the extracted field', async () => {
    const params = { ...DEFAULT_PARAMS, latticeType: 'gyroid' as const };
    const run = request(params, null, 40);
    const signs = (await engine(2).sampleSigns(run, () => {}))!;
    const field = buildSampleShapeLattice('torus', RADIUS, params, run.generationSeed);
    const { min, max } = run.bounds;
    expect(signs).toHaveLength(41 ** 3);
    let wrong = 0;
    for (let at = 0; at < signs.length; at++) {
      const [i, j, k] = [at % 41, Math.floor(at / 41) % 41, Math.floor(at / 41 ** 2)];
      const value = field(...([i, j, k].map((index, axis) => min[axis] + (index * (max[axis] - min[axis])) / 40) as Vec3));
      if (Math.abs(value) > 1e-3 && value < 0 !== signs[at] < 0) wrong++;
    }
    expect(wrong).toBe(0);
  });
});

describe('kernel census', () => {
  it.each([
    ['a closed mesh', generateSphereMesh(12, 24).positions],
    ['a mesh missing triangles', generateSphereMesh(12, 24).positions.slice(9 * 7)],
    ['a face used three times', new Float32Array([...generateCubeMesh(10).positions, ...generateCubeMesh(10).positions.slice(0, 9)])],
    ['two separate bodies', new Float32Array([...generateCubeMesh(10).positions, ...generateCubeMesh(10).positions.map((v) => v + 30)])],
  ])('counts %s as mesh-topology does', (_name, positions) => {
    const triCount = positions.length / 9;
    const expected = measureCensus(positions, triCount);
    const actual = kernel.census(positions, triCount);
    expect(actual.boundaryEdges).toBe(expected.boundaryEdges);
    expect(actual.nonManifoldEdges).toBe(expected.nonManifoldEdges);
    const sorted = (volumes: ArrayLike<number>) => Array.from(volumes).sort((a, b) => a - b);
    const volumes = sorted(expected.volumes);
    expect(actual.volumes).toHaveLength(volumes.length);
    sorted(actual.volumes).forEach((volume, i) => expect(volume).toBeCloseTo(volumes[i], 3));
  });
});
