// The kernel re-implements the field, the search tree, extraction and the
// topology census. Each is held to the TypeScript original here.
import { describe, expect, it } from 'vitest';
import { MeshBVH } from '../../geometry/bvh';
import { createDeterministicRandom } from '../../geometry/deterministic-random';
import { resolveEscapeHoleCenters, shouldApplyEscapeHoles } from '../../geometry/escape-holes';
import { buildCombinedSDF, buildSampleShapeLattice } from '../../geometry/lattice';
import { generateCubeMesh, generateSphereMesh } from '../../geometry/mesh-analysis';
import { measureCensus } from '../../geometry/mesh-topology';
import { sampleShapeBounds } from '../../geometry/sample-shapes';
import type { TriangleMesh } from '../../geometry/stl-parser';
import { checkTopology } from '../../geometry/validation';
import type { Vec3 } from '../../geometry/vec3';
import { DEFAULT_PARAMS, type LatticeParams, type LatticeType, type SampleShape } from '../../types/project';
import { analyzeTopology, signedVolume } from '../../geometry/__tests__/helpers';
import { InlineKernelWorker } from '../../backend/wasm-backend';
import { kernelModule } from './__tests__/kernel-module';
import { KERNEL_TILE_CELLS, KERNEL_TILE_SAMPLES, LatticeKernel } from './kernel';
import { KernelEngine, type KernelRequest } from './kernel-engine';
import { subsetSoup } from './mesh-distance';
import { encodeScene, gridFrame, kernelSupports } from './scene';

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

/**
 * Compare the kernel's field with the TypeScript one through what generation
 * uses of it: `signs` counts samples of an oblique grid that disagree, `worst`
 * is the largest relative difference in value at a vertex the kernel placed on
 * the surface, and `displaced` is the farthest one lies, in mm, from where the
 * TypeScript samples cross zero.
 */
function compareField(config: Float64Array, meshes: [number, number, number], field: Field, bounds: Bounds) {
  const { min, max } = bounds;
  const n = KERNEL_TILE_CELLS;
  const cells: Vec3 = [n, n, n];
  const place = { grid: cells, origin: [0, 0, 0] as Vec3, cells };
  const span = max.map((value, axis) => (value - min[axis]) / n);
  const across = [
    [span[0] * 0.8, span[1] * 0.1, span[2] * 0.05],
    [span[0] * -0.05, span[1] * 0.6, span[2] * 0.5],
    [span[0] * 0.1, span[1] * -0.5, span[2] * 0.6],
  ];
  const corner = min.map((low, axis) => (low + max[axis]) / 2 + 0.37 - (n / 2) * (across[0][axis] + across[1][axis] + across[2][axis]));
  const scene = kernel.createScene(config, ...meshes);
  const { signs: inside } = kernel.sampleTile(scene, new Float64Array([...corner, ...across.flat()]), place);
  const { positions } = kernel.extractTile(scene, gridFrame(bounds, cells), place);
  kernel.freeScene(scene);

  let signs = 0;
  // Samples nearer the surface than this count as outside by design.
  const snap = Math.max(1e-4, 1.001e-4 * Math.min(...across.map((step) => Math.hypot(...step))));
  // A stride with no factor in common with the grid visits it evenly.
  for (let at = 0; at < KERNEL_TILE_SAMPLES ** 3; at += 17) {
    const index = [at % 32, (at >> 5) % 32, at >> 10];
    const [x, y, z] = corner.map((low, axis) => low + index[0] * across[0][axis] + index[1] * across[1][axis] + index[2] * across[2][axis]);
    const expected = field(x, y, z);
    if (Math.abs(expected) > snap && expected < 0 !== Boolean((inside[at >> 5] >>> index[0]) & 1)) signs++;
  }

  let worst = 0;
  let displaced = 0;
  let measured = 0;
  const every = 3 * Math.max(1, Math.floor(positions.length / 3 / 211));
  for (let i = 0; i < positions.length; i += every) {
    const grid = [0, 1, 2].map((axis) => (positions[i + axis] - min[axis]) / span[axis]);
    const off = grid.map((value) => Math.abs(value - Math.round(value)));
    const axis = off.indexOf(Math.max(...off));
    const ends = [0, 1].map((end) => grid.map((value, a) => (a === axis ? Math.floor(value) + end : Math.round(value))));
    const [a, b] = ends.map((end) => field(...(end.map((value, a) => min[a] + value * span[a]) as Vec3)));
    const t = grid[axis] - Math.floor(grid[axis]);
    // Values this near zero are deliberately moved off the grid point, where
    // the TypeScript samples may put the crossing on the next edge. Along an
    // edge that grazes the surface that is a long slide, so take the distance
    // off the surface: the field's value.
    if (Math.min(Math.abs(a), Math.abs(b)) < 1e-3) {
      displaced = Math.max(displaced, Math.abs(a + (b - a) * t));
      continue;
    }
    measured++;
    displaced = Math.max(displaced, Math.abs(a / (a - b) - t) * span[axis]);
    // Crossings are kept 1/4096 of an edge off its ends; there only `displaced` applies.
    if (Math.min(t, 1 - t) > 1 / 4000) worst = Math.max(worst, Math.abs(a + (b - a) * t) / (1 + Math.abs(b - a)));
  }
  return { signs, worst, displaced, measured };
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
        const { worst, displaced, signs, measured } = compareField(
          encodeScene(params, seed, object, holes), [shape ? 0 : packed, 0, 0], field, grow(bounds, 4),
        );
        expect(signs, `${name} on ${shape ?? 'mesh'}: signs`).toBe(0);
        expect(worst, `${name} on ${shape ?? 'mesh'}: largest difference`).toBeLessThan(1e-4);
        expect(displaced, `${name} on ${shape ?? 'mesh'}: vertex position`).toBeLessThan(1e-3);
        expect(measured, `${name} on ${shape ?? 'mesh'}: vertices compared`).toBeGreaterThan(50);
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
      const { worst, displaced, signs, measured } = compareField(encodeScene(params, 0, { kind: 'mesh' }, []), meshes, field, grow(boundsOf(mesh), 4));
      expect(signs).toBe(0);
      expect(measured).toBeGreaterThan(50);
      expect(displaced).toBeLessThan(1e-3);
      // Single precision resolves 0.0005 mm four metres out.
      expect(worst).toBeLessThan(mesh === moved ? 1e-3 : 1e-4);
    }
    for (const pointer of meshes) kernel.release(pointer);
  });

  it('takes the side of the same face as MeshBVH when two are equally near', () => {
    // Two sheets facing up, half a millimetre apart: a point midway is under one and over the other.
    const sheet = (z: number) => Array.from({ length: 9 }, (_, i) => 2 * i - 9).flatMap((x) => [x, -1, z, x + 2, -1, z, x + 1, 1, z]);
    for (const [first, second] of [[0.25, -0.25], [-0.25, 0.25]]) {
      const positions = new Float32Array([...sheet(first), ...sheet(second)]);
      const triCount = positions.length / 9;
      const tree = new MeshBVH(positions, new Float32Array(triCount * 3), triCount);
      const packed = kernel.buildMesh(positions, triCount);
      for (let x = -8; x <= 8; x += 0.5) {
        // The triangle listed first decides.
        const side = -Math.sign(first);
        expect([x, Math.sign(tree.signedDistance([x, 0, 0]))]).toEqual([x, side]);
        expect([x, Math.sign(kernel.meshDistance(packed, x, 0, 0, true))]).toEqual([x, side]);
      }
      kernel.release(packed);
    }
  });

  it('settles a tie that rounding hides the same way, whatever the corner order', () => {
    const corners = [[0.1, 0.1], [8.3, 3.7], [0.1, 5]];
    const query: Vec3 = [1, -1, 0];
    for (let upper = 0; upper < 3; upper++) {
      for (let lower = 0; lower < 3; lower++) {
        for (const first of [0.25, -0.25]) {
          const sheet = (z: number, shift: number) => [0, 1, 2].flatMap((i) => [...corners[(i + shift) % 3], z]);
          const positions = new Float32Array([...sheet(first, upper), ...sheet(-first, lower)]);
          const tree = new MeshBVH(positions, new Float32Array(6), 2);
          const packed = kernel.buildMesh(positions, 2);
          const expected = -Math.sign(first);
          expect([upper, lower, Math.sign(tree.signedDistance(query))]).toEqual([upper, lower, expected]);
          expect([upper, lower, Math.sign(kernel.meshDistance(packed, ...query, true))]).toEqual([upper, lower, expected]);
          kernel.release(packed);
        }
      }
    }
  });

  /** Squared distance straight from the corners: to the plane above the face, else to the nearest edge. */
  function distanceSquared(p: Vec3, positions: Float32Array, triangle: number): number {
    const corner = (k: number) => Array.from(positions.subarray(triangle * 9 + k * 3, triangle * 9 + k * 3 + 3));
    const [a, b, c] = [corner(0), corner(1), corner(2)];
    const minus = (u: number[], v: number[]) => u.map((value, i) => value - v[i]);
    const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    const cross = (u: number[], v: number[]) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const normal = cross(minus(b, a), minus(c, a));
    const edges = [[a, b], [b, c], [c, a]];
    if (edges.every(([from, to]) => dot(cross(minus(to, from), minus(p, from)), normal) >= 0)) {
      return dot(minus(p, a), normal) ** 2 / dot(normal, normal);
    }
    return Math.min(...edges.map(([from, to]) => {
      const edge = minus(to, from);
      const t = Math.min(1, Math.max(0, dot(minus(p, from), edge) / dot(edge, edge)));
      const off = minus(p, from.map((value, i) => value + t * edge[i]));
      return dot(off, off);
    }));
  }

  /**
   * Hold both searches to the rule: of the faces within a billionth of the
   * least squared distance, the lowest index. Only that face points at the
   * query, so a positive sign means it was chosen. A face's rank sets its size,
   * and with it the order in which the trees reach it.
   */
  function countWrongFaces(heights: number[], ranks: number[], query: Vec3): { typescript: number; wasm: number } {
    const soup = (up: number) => new Float32Array(heights.flatMap((z, i) => {
      const size = 1 + ranks[i] / 64;
      const [a, b, c] = [[0, 0, z], [size, 0, z], [0, size, z]];
      return (i === up ? [a, b, c] : [a, c, b]).flat();
    }));
    const flat = soup(-1);
    const distances = heights.map((_, i) => distanceSquared(query, flat, i));
    const least = Math.min(...distances);
    const winner = distances.findIndex((value) => value <= least * (1 + 1e-9));
    const positions = soup(winner);
    const tree = new MeshBVH(positions, new Float32Array(heights.length * 3), heights.length);
    const packed = kernel.buildMesh(positions, heights.length);
    const typescript = Number(tree.closestPoint(query).triIndex !== winner || !(tree.signedDistance(query) > 0));
    const wasm = Number(!(kernel.meshDistance(packed, ...query, true) > 0));
    kernel.release(packed);
    return { typescript, wasm };
  }

  const permutations = (items: number[]): number[][] => (items.length < 2 ? [items]
    : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])));
  const shuffled = (count: number, salt: number) => Array.from({ length: count }, (_, i) => i)
    .sort((a, b) => Math.sin(a * 12.9898 + salt * 78.233) - Math.sin(b * 12.9898 + salt * 78.233));

  it('measures ties from the nearest face, not from one that was nearest on the way', () => {
    // Each face is a tie with the next, but the first is not one with the last.
    const heights = [0, 3e-10, 6e-10];
    const positions = new Float32Array(heights.flatMap((z, i) => (i === 0 ? [0, 0, z, 0, 1, z, 1, 0, z] : [0, 0, z, 1, 0, z, 0, 1, z])));
    const tree = new MeshBVH(positions, new Float32Array(9), 3);
    const packed = kernel.buildMesh(positions, 3);
    expect(tree.signedDistance([0.2, 0.2, 1])).toBeCloseTo(1, 6);
    expect(kernel.meshDistance(packed, 0.2, 0.2, 1, true)).toBeCloseTo(1, 6);
    kernel.release(packed);
  });

  it.each([1, 100, 10_000])('takes the lowest index of the tied faces in every order, seen from %d mm', (away) => {
    // A tie spans 5e-10 of the distance; these steps are 3e-10, 1.5e-10 and 0.
    const wrong = { typescript: 0, wasm: 0 };
    // Up to four faces share a leaf of the TypeScript tree and are visited by index.
    for (const steps of [[0, 1, 2], [0, 1, 2, 3], [0, 1, 2, 3, 4], [0, 0.5, 1, 1.5, 2], [0, 0, 1, 2, 2], [0, 1, 2, 9, 10]]) {
      const count = steps.length;
      for (const order of permutations(steps)) {
        for (const ranks of [steps.map(() => 0), steps.map((_, i) => i), steps.map((_, i) => count - i), shuffled(count, 1), shuffled(count, 2)]) {
          const result = countWrongFaces(order.map((step) => step * 3e-10 * away), ranks, [0.2, 0.2, away]);
          wrong.typescript += result.typescript;
          wrong.wasm += result.wasm;
        }
      }
    }
    expect(wrong).toEqual({ typescript: 0, wasm: 0 });
  });

  it('takes the lowest index of the tied faces among many, over a face, an edge and a corner', () => {
    const wrong = { typescript: 0, wasm: 0 };
    for (let round = 0; round < 300; round++) {
      // More faces than the kernel keeps candidates for, in a shuffled order.
      const heights = shuffled(60, round).map((step) => step * (1 + (round % 5)) * 0.37e-10);
      const query = ([[0.2, 0.2, 1], [0.4, -1e-5, 1], [-1e-5, -1e-5, 1]] as Vec3[])[round % 3];
      const result = countWrongFaces(heights, shuffled(60, round + 1000), query);
      wrong.typescript += result.typescript;
      wrong.wasm += result.wasm;
    }
    expect(wrong).toEqual({ typescript: 0, wasm: 0 });
  });

  it.each([1, 100, 8000])('finds both faces of a tie on a 1 mm mesh seen from %d mm', (away) => {
    // Single precision rounds the query itself by more than the mesh's own coordinates.
    const wrong = { typescript: 0, wasm: 0 };
    const random = createDeterministicRandom(away);
    for (let round = 0; round < 500; round++) {
      // A face and its mirror image in the plane x = y, from a point on that plane: one faces it, one does not.
      const face = Array.from({ length: 9 }, (_, i) => random() / 2 + (i % 3 === 0 ? 0.5 : 0));
      const mirrored = [0, 3, 6].flatMap((o) => [face[o + 1], face[o], face[o + 2]]);
      const along = away * (random() - 0.5);
      const query: Vec3 = [along, along, away * (random() + 1) / 2];
      const positions = new Float32Array([...face, ...mirrored]);
      const tree = new MeshBVH(positions, new Float32Array(6), 2);
      const side = Math.sign(new MeshBVH(positions.slice(0, 9), new Float32Array(3), 1).signedDistance(query));
      const packed = kernel.buildMesh(positions, 2);
      if (Math.sign(tree.signedDistance(query)) !== side) wrong.typescript++;
      if (Math.sign(kernel.meshDistance(packed, ...query, true)) !== side) wrong.wasm++;
      kernel.release(packed);
    }
    expect(wrong).toEqual({ typescript: 0, wasm: 0 });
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

  it.each([0, 500, 4000, 8000])('keeps faces in place %i mm from the origin', async (offset) => {
    const part = generateCubeMesh(24);
    const positions = part.positions.map((value) => value + offset);
    const cells = 72;
    const moved = { ...part, positions };
    // Faces lie on a grid layer, where a crossing has to be kept off the grid points.
    const bounds: Bounds = { min: [offset - 16, offset - 16, offset - 16], max: [offset + 16, offset + 16, offset + 16] };
    const result = (await engine(1).generate({ ...request(DEFAULT_PARAMS, moved, cells), bounds }, () => {}))!;
    for (let axis = 0; axis < 3; axis++) {
      const along = result.positions.filter((_, i) => i % 3 === axis);
      expect(Math.abs(along.reduce((a, b) => Math.max(a, b)) - offset - 12)).toBeLessThan(1e-3);
      expect(Math.abs(along.reduce((a, b) => Math.min(a, b)) - offset + 12)).toBeLessThan(1e-3);
    }
    expect(analyzeTopology(result)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0, degenerateTriangles: 0 });
  });

  it.each([0.5, 2, 6, 20])('keeps a surface through the grid points in place with samples %d mm apart', async (step) => {
    // The sphere passes exactly through a sample on each axis.
    const sphereRadius = 11 * step;
    const half = 12 * step;
    const params: LatticeParams = { ...DEFAULT_PARAMS, shellThickness: 2 * step };
    const result = (await engine(1).generate({
      ...request(params, null, 24),
      object: { kind: 'shape', shape: 'sphere', sphereRadius },
      bounds: { min: [-half, -half, -half], max: [half, half, half] },
    }, () => {}))!;
    const outermost = result.positions.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    expect(Math.abs(outermost - sphereRadius)).toBeLessThan(1e-3);
    expect(analyzeTopology(result)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0, degenerateTriangles: 0 });
  });

  it.each([
    ['too far out for single precision', 100_000, 16],
    ['with samples closer than single precision resolves', 8000, 0.05],
  ])('leaves a grid %s to the TypeScript path', async (_name, offset, half) => {
    const part = generateCubeMesh(half);
    const moved = { ...part, positions: part.positions.map((value) => value + offset) };
    const bounds: Bounds = { min: [offset - half, offset - half, offset - half], max: [offset + half, offset + half, offset + half] };
    const run = { ...request(DEFAULT_PARAMS, moved, 72), bounds };
    // Compared outside `expect`, which would print a mesh for minutes on failure.
    expect(await engine(1).generate(run, () => {}) === null).toBe(true);
    expect(await engine(1).sampleField(run, () => {}) === null).toBe(true);
  });

  it.each(LATTICES)('caps a tile of solid shell on the grid face for %s', (latticeType) => {
    const params = { ...DEFAULT_PARAMS, latticeType, shellThickness: 15 };
    const config = encodeScene(params, 0, { kind: 'shape', shape: 'sphere', sphereRadius: 25 }, []);
    const cells: Vec3 = [31, 31, 31];
    const frame = new Float64Array([18, 0, 0, 0.05, 0, 0, 0, 0.05, 0, 0, 0, 0.05]);
    // A new instance has evaluated nothing yet; one that has must not reuse it.
    const used = new LatticeKernel(kernelModule);
    const elsewhere = used.createScene(encodeScene({ ...params, cellSize: 5 }, 0, { kind: 'shape', shape: 'sphere', sphereRadius: 25 }, []));
    used.extractTile(elsewhere, gridFrame(sampleShapeBounds('sphere', 25, 4), cells), { grid: cells, origin: [0, 0, 0], cells });
    const [first, second] = [new LatticeKernel(kernelModule), used].map((instance) => (
      instance.extractTile(instance.createScene(config), frame, { grid: cells, origin: [0, 0, 0], cells })
    ));
    expect(first.triCount).toBeGreaterThan(0);
    expect(analyzeTopology(first)).toMatchObject({ boundaryEdges: 0, nonManifoldEdges: 0 });
    expect(signedVolume(first)).toBeGreaterThan((29 * 0.05) ** 3);
    expect(signedVolume(first)).toBeLessThan((31 * 0.05) ** 3);
    // Not `toEqual`, which takes half a minute to print two meshes that differ.
    expect(second.positions.every((value, i) => value === first.positions[i])).toBe(true);
  });

  it('produces the same bytes for any number of workers', async () => {
    const params = { ...DEFAULT_PARAMS, latticeType: 'voronoi' as const };
    const mesh = generateSphereMesh(12, 24);
    const runs = await Promise.all([1, 3, 8].map((workers) => engine(workers).generate(request(params, mesh, 70), () => {})));
    expect(runs[1]!.positions).toEqual(runs[0]!.positions);
    expect(runs[2]!.positions).toEqual(runs[0]!.positions);
    expect(runs[2]!.normals).toEqual(runs[0]!.normals);
  });

  it.each([
    ['a built-in shape', null],
    ['an imported mesh', generateSphereMesh(20, 24)],
  ])('samples the field of %s, exact wherever its surface crosses the grid', async (_name, mesh) => {
    const params = { ...DEFAULT_PARAMS, latticeType: 'gyroid' as const };
    const n = 41; // Two tiles per axis, so crossings also lie on the face they share.
    const run = request(params, mesh, n - 1);
    const sampled = (await engine(2).sampleField(run, () => {}))!;
    const { min, max } = run.bounds;
    const field = mesh
      ? buildCombinedSDF({
        bvh: new MeshBVH(mesh.positions, mesh.normals, mesh.triCount), params, generationSeed: run.generationSeed, keepOutTris: new Set(), keepInTris: new Set(),
      })
      : buildSampleShapeLattice('torus', RADIUS, params, run.generationSeed);
    expect(sampled).toHaveLength(n ** 3);
    const steps = [1, n, n * n];
    let wrong = 0;
    let beside = 0;
    let worst = 0;
    for (let at = 0; at < sampled.length; at++) {
      const index = [at % n, Math.floor(at / n) % n, Math.floor(at / n ** 2)];
      const value = field(...(index.map((i, axis) => min[axis] + (i * (max[axis] - min[axis])) / (n - 1)) as Vec3));
      if (Math.abs(value) > 1e-3 && value < 0 !== sampled[at] < 0) wrong++;
      const crosses = steps.some((step, axis) => (
        (index[axis] > 0 && sampled[at - step] < 0 !== sampled[at] < 0)
        || (index[axis] < n - 1 && sampled[at + step] < 0 !== sampled[at] < 0)
      ));
      if (!crosses) continue;
      beside++;
      worst = Math.max(worst, Math.abs(value - sampled[at]));
    }
    expect(wrong).toBe(0);
    expect(beside).toBeGreaterThan(1000);
    expect(worst).toBeLessThan(1e-3);
  });
});

describe('kernel census', () => {
  it('counts a detached open surface as a second body, not as a sliver', () => {
    const cube = generateCubeMesh(20).positions.map((value) => value + 10);
    const flat = [100, 0, 20, 110, 0, 20, 100, 10, 20];
    // Two faces whose signed volume is that of a void, though they enclose nothing.
    const inward = [100, 0, 0, 110, 0, 0, 100, 10, 0, 100, 10, 0, 110, 0, 0, 100, 0, 10];
    // No area at all: this one is a sliver.
    const collapsed = [100, 0, 0, 100, 0, 0, 110, 0, 0];
    for (const census of [measureCensus, (soup: Float32Array, count: number) => kernel.census(soup, count)]) {
      const check = (...extra: number[]) => {
        const positions = new Float32Array([...cube, ...extra]);
        return checkTopology({ positions, normals: new Float32Array(positions.length / 3), triCount: positions.length / 9 }, census).disconnected;
      };
      expect(check(...flat)).toEqual({ passed: false, fragmentCount: 2, voidCount: 0, sliverCount: 0 });
      expect(check(...inward)).toEqual({ passed: false, fragmentCount: 2, voidCount: 0, sliverCount: 0 });
      expect(check(...collapsed)).toEqual({ passed: true, fragmentCount: 1, voidCount: 0, sliverCount: 1 });
    }
  });

  it.each([
    ['TypeScript', measureCensus],
    ['kernel', (soup: Float32Array, count: number) => kernel.census(soup, count)],
  ] as const)('classifies every mix of bodies, voids, slivers and open patches alike, wherever it is: %s', (_name, census) => {
    const flipped = (soup: number[]) => soup.flatMap((_, i) => (i % 9 === 0 ? [0, 1, 2, 6, 7, 8, 3, 4, 5].map((k) => soup[i + k]) : []));
    const cube = (size: number, x: number) => Array.from(generateCubeMesh(size).positions, (value, i) => value + (i % 3 === 0 ? x : 0));
    // Triangles ABC and CBD: a signed volume of -size cubed / 6, enclosing nothing.
    const patch = (size: number) => {
      const [a, b, c, d] = [[100, 0, 0], [100 + size, 0, 0], [100, size, 0], [100, 0, size]];
      return [a, b, c, c, b, d].flat();
    };
    const body = cube(20, 0);
    const small = cube(1, 50);
    const hollow = flipped(cube(10, 0));
    // Under a millionth of the 1 mm cube.
    const speck = cube(1 / 128, 60);
    const patches: [string, number[]][] = [
      ['none', []], ['flat', patch(10).slice(0, 9)],
      ['tiny, negative', patch(1 / 8)], ['tiny, positive', flipped(patch(1 / 8))],
      ['negative', patch(10)], ['positive', flipped(patch(10))],
      ['huge, negative', patch(300)], ['huge, positive', flipped(patch(300))],
    ];
    const wrong: unknown[] = [];
    for (let mix = 0; mix < 16; mix++) {
      const [hasBody, hasSmall, hasVoid, hasSpeck] = [1, 2, 4, 8].map((bit) => (mix & bit) !== 0);
      for (const [open, triangles] of patches) {
        const parts = [hasBody && body, hasSmall && small, hasVoid && hollow, hasSpeck && speck, triangles].filter((part) => part !== false);
        // A sliver is one next to a larger closed surface; an open one is no measure for it.
        const sliver = hasSpeck && (hasBody || hasSmall || hasVoid);
        const fragmentCount = Number(hasBody) + Number(hasSmall) + Number(hasSpeck && !sliver) + Number(triangles.length > 0);
        const expected = { passed: fragmentCount === 1, fragmentCount, voidCount: Number(hasVoid), sliverCount: Number(sliver) };
        for (const order of [parts, [...parts].reverse()]) {
          for (const at of [[0, 0, 0], [2048, -4096, 1024]]) {
            const positions = new Float32Array(order.flat().map((value, i) => value + at[i % 3]));
            if (positions.length === 0) continue;
            const triCount = positions.length / 9;
            const { disconnected } = checkTopology({ positions, normals: new Float32Array(triCount * 3), triCount }, census);
            if (JSON.stringify(disconnected) !== JSON.stringify(expected)) wrong.push({ hasBody, hasSmall, hasVoid, hasSpeck, open, at, disconnected, expected });
          }
        }
      }
    }
    expect(wrong.length, JSON.stringify(wrong[0])).toBe(0);
  });

  it('does not measure a closed body against a large open patch', () => {
    const cube = Array.from(generateCubeMesh(1).positions);
    const positions = new Float32Array([...cube, 100, 0, 0, 400, 0, 0, 100, 300, 0, 100, 300, 0, 400, 0, 0, 100, 0, 300]);
    const mesh = { positions, normals: new Float32Array(42), triCount: 14 };
    for (const census of [measureCensus, (soup: Float32Array, count: number) => kernel.census(soup, count)]) {
      expect(checkTopology(mesh, census).disconnected).toEqual({ passed: false, fragmentCount: 2, voidCount: 0, sliverCount: 0 });
    }
  });

  it('measures the same volumes far from the origin as at it', () => {
    const cube = (size: number, at: Vec3) => Array.from(generateCubeMesh(size).positions, (value, i) => value + at[i % 3]);
    const positions = new Float32Array([...cube(100, [1001, 1002, 1003]), ...cube(1, [1076, 1077, 1078])]);
    const triCount = positions.length / 9;
    expect(Array.from(measureCensus(positions, triCount).volumes)).toEqual([1_000_000, 1]);
    expect(Array.from(kernel.census(positions, triCount).volumes)).toEqual([1_000_000, 1]);
  });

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
    expect(Array.from(actual.open).sort()).toEqual(Array.from(expected.open).sort());
    const sorted = (volumes: ArrayLike<number>) => Array.from(volumes).sort((a, b) => a - b);
    const volumes = sorted(expected.volumes);
    expect(actual.volumes).toHaveLength(volumes.length);
    sorted(actual.volumes).forEach((volume, i) => expect(volume).toBeCloseTo(volumes[i], 3));
  });
});
