// How far a generated surface falls short of the object it was cut from: the
// inward half of the outer-deviation check (`shape-deviation.ts` measures the
// outward half). Marching cubes cuts edges and corners off by up to about a
// voxel, which leaves no material outside the object but still misses its size.
import type { MarchingCubesResult } from './marching-cubes';
import {
  generateCapsuleMesh,
  generateCubeMesh,
  generateCylinderMesh,
  generateSphereMesh,
  generateTorusMesh,
} from './mesh-analysis';
import { effectiveVariant } from './perforation';
import { SAMPLE_SHAPE_DIMENSIONS, sampleShapeObjectSdf, sampleSphereRadius, type ObjectSdf } from './sample-shapes';
import type { Vec3 } from './vec3';
import type { LatticeParams, SampleShape } from '../types/project';

export interface SurfaceShortfall {
  /** Largest sampled distance (mm) from the object's faces to the generated surface. */
  maxShortfall: number;
  /** The same at the object's sharp edges and corners, which voxel sampling rounds off. */
  maxEdgeShortfall: number;
  /** Object surface points that should carry material; 0 means nothing was measured. */
  sampled: number;
}

/** Budget of object surface points; corners and edges are always among them on coarse meshes. */
export const SHORTFALL_SAMPLE_COUNT = 8000;

/** What the design puts at an object surface point. */
const UNKNOWN = -1;
const OPEN = 0;
const FACE = 1;
const EDGE = 2;

interface TriangleSurface {
  positions: Float32Array;
  triCount: number;
}

/** Triangulated sample shape, with every sharp edge of the shape on mesh edges. */
function sampleShapeMesh(shape: SampleShape, sphereRadius: number): TriangleSurface {
  const { cube, cylinder, torus, capsule } = SAMPLE_SHAPE_DIMENSIONS;
  switch (shape) {
    case 'sphere': return generateSphereMesh(sampleSphereRadius(sphereRadius), 48);
    case 'cube': return generateCubeMesh(cube.halfSize * 2);
    case 'cylinder': return generateCylinderMesh(cylinder.radius, cylinder.halfHeight * 2, 96);
    case 'torus': return generateTorusMesh(torus.majorRadius, torus.tubeRadius, 64, 32);
    case 'capsule': return generateCapsuleMesh(capsule.radius, capsule.halfHeight * 2, 48);
  }
}

/** Points (xyz triples) on an imported mesh: an even grid per triangle, including its corners and edges. */
export function meshSurfacePoints(surface: TriangleSurface, budget: number = SHORTFALL_SAMPLE_COUNT): Float64Array {
  const available = Math.min(surface.triCount, Math.floor(surface.positions.length / 9));
  if (available <= 0) return new Float64Array(0);
  // At least 2 divisions, so every visited triangle gives its corners and edge midpoints.
  const divisions = Math.max(2, Math.min(64, Math.floor(Math.sqrt((2 * budget) / available)) - 1));
  const perTriangle = ((divisions + 1) * (divisions + 2)) / 2;
  const stride = Math.max(1, Math.ceil((available * perTriangle) / budget));
  const points = new Float64Array(Math.ceil(available / stride) * perTriangle * 3);
  const p = surface.positions;
  let out = 0;
  for (let triangle = 0; triangle < available; triangle += stride) {
    const o = triangle * 9;
    for (let i = 0; i <= divisions; i++) {
      for (let j = 0; i + j <= divisions; j++) {
        const u = i / divisions, v = j / divisions, w = 1 - u - v;
        for (let axis = 0; axis < 3; axis++) {
          points[out++] = p[o + axis] * w + p[o + 3 + axis] * u + p[o + 6 + axis] * v;
        }
      }
    }
  }
  return points;
}

/** Points on a built-in sample shape, moved from its triangulation onto the exact surface. */
export function sampleShapeSurfacePoints(
  shape: SampleShape,
  sphereRadius: number,
  budget: number = SHORTFALL_SAMPLE_COUNT,
): Float64Array {
  const points = meshSurfacePoints(sampleShapeMesh(shape, sphereRadius), budget);
  const sdf = sampleShapeObjectSdf(shape, sphereRadius);
  const normal: Vec3 = [0, 0, 0];
  for (let offset = 0; offset < points.length; offset += 3) {
    const x = points[offset], y = points[offset + 1], z = points[offset + 2];
    const distance = sdf(x, y, z);
    if (Math.abs(distance) < 1e-9 || !gradientDirection(sdf, x, y, z, 1e-4, normal)) continue;
    for (let axis = 0; axis < 3; axis++) points[offset + axis] -= normal[axis] * distance;
  }
  return points;
}

/** Unit gradient by central differences; false where the field has none. */
function gradientDirection(sdf: ObjectSdf, x: number, y: number, z: number, step: number, out: Vec3): boolean {
  out[0] = sdf(x + step, y, z) - sdf(x - step, y, z);
  out[1] = sdf(x, y + step, z) - sdf(x, y - step, z);
  out[2] = sdf(x, y, z + step) - sdf(x, y, z - step);
  const magnitude = Math.hypot(out[0], out[1], out[2]);
  if (!Number.isFinite(magnitude) || magnitude < 1e-12) return false;
  out[0] /= magnitude; out[1] /= magnitude; out[2] /= magnitude;
  return true;
}

/**
 * Closest point on a triangle (Ericson, Real-Time Collision Detection 5.1.5).
 * Writes the point to `out` and returns the squared distance.
 */
function closestOnTriangleSq(px: number, py: number, pz: number, t: Float32Array, o: number, out: Float64Array): number {
  const ax = t[o], ay = t[o + 1], az = t[o + 2];
  const abx = t[o + 3] - ax, aby = t[o + 4] - ay, abz = t[o + 5] - az;
  const acx = t[o + 6] - ax, acy = t[o + 7] - ay, acz = t[o + 8] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  const d3 = d1 - (abx * abx + aby * aby + abz * abz);
  const d4 = d2 - (acx * abx + acy * aby + acz * abz);
  const d5 = d1 - (abx * acx + aby * acy + abz * acz);
  const d6 = d2 - (acx * acx + acy * acy + acz * acz);
  const va = d3 * d6 - d5 * d4;
  const vb = d5 * d2 - d1 * d6;
  const vc = d1 * d4 - d3 * d2;
  let v: number;
  let w: number;
  if (d1 <= 0 && d2 <= 0) { v = 0; w = 0; }
  else if (d3 >= 0 && d4 <= d3) { v = 1; w = 0; }
  else if (vc <= 0 && d1 >= 0 && d3 <= 0) { v = d1 / (d1 - d3); w = 0; }
  else if (d6 >= 0 && d5 <= d6) { v = 0; w = 1; }
  else if (vb <= 0 && d2 >= 0 && d6 <= 0) { v = 0; w = d2 / (d2 - d6); }
  else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { w = (d4 - d3) / (d4 - d3 + d5 - d6); v = 1 - w; }
  else { const total = va + vb + vc; v = vb / total; w = vc / total; }
  out[0] = ax + abx * v + acx * w;
  out[1] = ay + aby * v + acy * w;
  out[2] = az + abz * v + acz * w;
  return (px - out[0]) ** 2 + (py - out[1]) ** 2 + (pz - out[2]) ** 2;
}

interface Nearest {
  /** Distance per point; Infinity until a triangle is found within the search radius. */
  distances: Float64Array;
  /** Nearest result surface point per point (xyz triples). */
  closest: Float64Array;
}

/**
 * Exact nearest result surface point for every candidate that has one within
 * `radius`. One pass over the triangles against a grid of the candidates.
 */
function nearestWithin(
  points: Float64Array,
  candidates: readonly number[],
  result: MarchingCubesResult,
  radius: number,
  { distances, closest }: Nearest,
): void {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const point of candidates) {
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], points[point * 3 + axis] - radius);
      max[axis] = Math.max(max[axis], points[point * 3 + axis] + radius);
    }
  }
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const cell = Math.max(radius * 2, extent / 64);
  const dims = [0, 1, 2].map((axis) => Math.floor((max[axis] - min[axis]) / cell) + 1);
  const heads = new Int32Array(dims[0] * dims[1] * dims[2]).fill(-1);
  const next: number[] = [];
  const entries: number[] = [];
  const cellOf = (value: number, axis: number) =>
    Math.max(0, Math.min(dims[axis] - 1, Math.floor((value - min[axis]) / cell)));
  for (const point of candidates) {
    const x = points[point * 3], y = points[point * 3 + 1], z = points[point * 3 + 2];
    for (let cz = cellOf(z - radius, 2); cz <= cellOf(z + radius, 2); cz++) {
      for (let cy = cellOf(y - radius, 1); cy <= cellOf(y + radius, 1); cy++) {
        for (let cx = cellOf(x - radius, 0); cx <= cellOf(x + radius, 0); cx++) {
          const index = cx + dims[0] * (cy + dims[1] * cz);
          entries.push(point);
          next.push(heads[index]);
          heads[index] = entries.length - 1;
        }
      }
    }
  }

  const p = result.positions;
  const scratch = new Float64Array(3);
  const squared = new Float64Array(distances.length).fill(radius * radius);
  const available = Math.min(result.triCount, Math.floor(p.length / 9));
  for (let triangle = 0; triangle < available; triangle++) {
    const o = triangle * 9;
    const x0 = Math.min(p[o], p[o + 3], p[o + 6]), x1 = Math.max(p[o], p[o + 3], p[o + 6]);
    if (x1 < min[0] || x0 > max[0]) continue;
    const y0 = Math.min(p[o + 1], p[o + 4], p[o + 7]), y1 = Math.max(p[o + 1], p[o + 4], p[o + 7]);
    if (y1 < min[1] || y0 > max[1]) continue;
    const z0 = Math.min(p[o + 2], p[o + 5], p[o + 8]), z1 = Math.max(p[o + 2], p[o + 5], p[o + 8]);
    if (z1 < min[2] || z0 > max[2]) continue;
    for (let cz = cellOf(z0, 2); cz <= cellOf(z1, 2); cz++) {
      for (let cy = cellOf(y0, 1); cy <= cellOf(y1, 1); cy++) {
        for (let cx = cellOf(x0, 0); cx <= cellOf(x1, 0); cx++) {
          for (let entry = heads[cx + dims[0] * (cy + dims[1] * cz)]; entry !== -1; entry = next[entry]) {
            const point = entries[entry];
            const x = points[point * 3], y = points[point * 3 + 1], z = points[point * 3 + 2];
            // Distance to the triangle's box bounds the distance to the triangle.
            const bx = Math.max(x0 - x, 0, x - x1), by = Math.max(y0 - y, 0, y - y1), bz = Math.max(z0 - z, 0, z - z1);
            if (bx * bx + by * by + bz * bz >= squared[point]) continue;
            const distance = closestOnTriangleSq(x, y, z, p, o, scratch);
            if (distance < squared[point]) {
              squared[point] = distance;
              distances[point] = Math.sqrt(distance);
              closest.set(scratch, point * 3);
            }
          }
        }
      }
    }
  }
}

/**
 * Largest distance from the object's surface to the generated surface, over
 * object surface points where the design asks for solid material. Faces and
 * sharp edges are kept apart: a face that falls short is a wrong dimension,
 * while an edge is always rounded by a fraction of a voxel.
 *
 * Lattice openings, escape holes and hollow regions reach the object surface on
 * purpose, and the thin rims they leave there are rounded like any other edge.
 * A point counts only when the object's own surface is the nearest boundary of
 * the designed field a little way below it, so neither openings nor their rims
 * are reported as missing material.
 *
 * Returns `sampled: 0` when nothing could be measured: an empty mesh, a design
 * with no material at the surface, or an open lattice after thin-feature
 * removal, whose removed struts the designed field does not describe.
 */
export function measureSurfaceShortfall(
  result: MarchingCubesResult,
  points: Float64Array,
  objectSdf: ObjectSdf,
  designSdf: ObjectSdf,
  params: LatticeParams,
): SurfaceShortfall {
  const unmeasured = { maxShortfall: 0, maxEdgeShortfall: 0, sampled: 0 };
  const solidSkin = !params.noShell && !params.surfaceOnly && effectiveVariant(params) === 'shell_core';
  if (result.triCount <= 0 || (params.thinSectionFilter > 0 && !solidSkin)) return unmeasured;
  const count = points.length / 3;
  if (count === 0) return unmeasured;

  // Look half a minimum feature deep, but stay inside the skin when there is one.
  const depth = 0.5 * (solidSkin && params.shellThickness > 0
    ? Math.min(params.minFeatureSize, params.shellThickness)
    : params.minFeatureSize);
  const step = Math.max(1e-4, depth * 0.05);
  const normal: Vec3 = [0, 0, 0];
  const kinds = new Int8Array(count).fill(UNKNOWN);
  const kindOf = (point: number): number => {
    if (kinds[point] !== UNKNOWN) return kinds[point];
    kinds[point] = OPEN;
    const x = points[point * 3], y = points[point * 3 + 1], z = points[point * 3 + 2];
    if (gradientDirection(objectSdf, x, y, z, step, normal)) {
      const px = x - normal[0] * depth, py = y - normal[1] * depth, pz = z - normal[2] * depth;
      // A quarter of the depth still accepts edges down to about 30 degrees.
      const objectDepth = -objectSdf(px, py, pz);
      if (objectDepth >= depth * 0.25 && -designSdf(px, py, pz) >= objectDepth - depth * 0.05) {
        // Going straight in from a face gains the full depth; near a sharp edge
        // the adjoining face is closer than that.
        kinds[point] = objectDepth >= depth * 0.95 ? FACE : EDGE;
      }
    }
    return kinds[point];
  };

  const nearest: Nearest = {
    distances: new Float64Array(count).fill(Infinity),
    closest: new Float64Array(count * 3),
  };
  const { distances, closest } = nearest;
  let candidates = Array.from({ length: count }, (_, index) => index);
  let radius = Math.max(params.toleranceMm * 2, 0.05);
  // Few points are farther than this from the mesh unless the design is open
  // there, so only the ones that should be solid are searched for again.
  for (;;) {
    nearestWithin(points, candidates, result, radius, nearest);
    const far = candidates.filter((point) => distances[point] === Infinity && kindOf(point) !== OPEN);
    if (far.length === 0) break;
    candidates = far;
    radius *= 4;
  }

  // Largest first, so the fields are only evaluated until one point qualifies.
  // Where the generated surface lies outside the object it is not short of it.
  const order = Array.from({ length: count }, (_, index) => index)
    .filter((point) => distances[point] !== Infinity)
    .sort((a, b) => distances[b] - distances[a]);
  if (!order.some((point) => kindOf(point) !== OPEN)) return unmeasured;
  const worst = (kind: number): number => {
    const point = order.find((candidate) => kindOf(candidate) === kind
      && objectSdf(closest[candidate * 3], closest[candidate * 3 + 1], closest[candidate * 3 + 2]) < 0);
    return point === undefined ? 0 : distances[point];
  };
  return { maxShortfall: worst(FACE), maxEdgeShortfall: worst(EDGE), sampled: count };
}
