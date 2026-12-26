// Sharp rims for perforated bands. Marching cubes puts vertices on grid edges
// only, so where two faces meet it cuts the edge between them off, by up to a
// voxel and unevenly along its length. The faces of a perforated band are
// known, though: the object's surface, the floor of the band, and the flat
// sides of every hole. This puts the edges between them back into the mesh.
import { indexPerforations, type SurfaceHexSample } from './lattice';
import type { MarchingCubesResult } from './marching-cubes';
import { MAX_MESH_TRIANGLES } from './mesh-limits';
import { weldVertices } from './mesh-repair';
import { areaVector, cornersOf, inspect, pointAt, unfold, type Surface } from './patched-surface';
import { perforationGeometry } from './perforation';
import type { LatticeParams } from '../types/project';
import { cross, dot, type Vec3 } from './vec3';

type ObjectSdf = (x: number, y: number, z: number) => number;

/** The object's own surface, and the floor of the band below it. Hole faces follow. */
const OBJECT = 0;
const FLOOR = 1;
const FIRST_HOLE_FACE = 2;

/** All lengths below are fractions of a voxel. */
/** Vertices farther than this off the surface are moved along their grid edge onto it. */
const VERTEX_TOLERANCE = 0.02;
/** The farthest a cut-off edge can lie from the mesh that cuts it off. */
const REACH = 1.2;
/** A vertex this close to an edge or corner takes its place, rather than leave a sliver between them. */
const SNAP = 0.1;
/** How exactly a found edge or corner has to lie on the surface. */
const ON_SURFACE = 0.02;
/** Coordinates this close to a grid plane lie on it. */
const ON_PLANE = 1e-3;
/** How far outside its own cell or wall a corner or crossing may be found. */
const SLACK = 1e-3;
/** Times the places that came out wrong around one rim are stepped back, before all of it is. */
const REPAIR_ROUNDS = 10;
/** Rounds after which a stubborn place goes back all the way, together with the patches beside it. */
const PATIENT_ROUNDS = 3;
const NEWTON_STEPS = 6;
const BISECTIONS = 24;
/** Below this the faces nearly coincide, and their common point is not determined. */
const MIN_DETERMINANT = 1e-3;

/** The faces of a band, each as a distance that is positive on its outer side. */
interface BandFaces {
  /** The face that bounds the material at a point near the surface, and the signed distance to it. */
  at: (p: Vec3) => { face: number; value: number };
  value: (face: number, p: Vec3) => number;
  gradient: (face: number, p: Vec3) => Vec3;
}

function bandFaces(objectSdf: ObjectSdf, params: LatticeParams, samples: readonly SurfaceHexSample[], voxel: number): BandFaces {
  const geometry = perforationGeometry(params);
  const { bandDepth, sides } = geometry;
  const { halfDepth, near } = indexPerforations(samples, geometry, params.cellSize);
  const facesPerHole = sides + 2;
  const apothem = Math.cos(Math.PI / sides);
  const sideNormals = Array.from({ length: sides }, (_, side) => {
    const angle = (2 * Math.PI * (side + 0.5)) / sides;
    return [Math.cos(angle), Math.sin(angle)] as const;
  });
  // Hole faces are planes: outward normal of the material and offset, made on first use.
  const planes = new Map<number, { normal: Vec3; offset: number }>();
  const step = voxel * 0.01;

  const at = (p: Vec3) => {
    const [x, y, z] = p;
    const distance = objectSdf(x, y, z);
    let face = OBJECT;
    let value = distance;
    if (-(distance + bandDepth) > value) { face = FLOOR; value = -(distance + bandDepth); }
    // Only a hole that reaches past the other two faces bounds the material here.
    let nearest = -value;
    let nearestFace = -1;
    let owner = null as ReturnType<typeof near>[number] | null;
    for (const hole of near(x, y, z)) {
      const dx = x - hole.pos[0], dy = y - hole.pos[1], dz = z - hole.pos[2];
      const along = dx * hole.normal[0] + dy * hole.normal[1] + dz * hole.normal[2];
      let outside = Math.abs(along) - halfDepth;
      if (outside >= nearest) continue;
      const u = dx * hole.tangent[0] + dy * hole.tangent[1] + dz * hole.tangent[2];
      const v = dx * hole.bitangent[0] + dy * hole.bitangent[1] + dz * hole.bitangent[2];
      if ((Math.sqrt(u * u + v * v) - hole.circumRadius) * apothem >= nearest) continue;
      let part = along < 0 ? sides : sides + 1;
      for (let side = 0; side < sides; side++) {
        const d = u * sideNormals[side][0] + v * sideNormals[side][1] - hole.circumRadius * apothem;
        if (d > outside) { outside = d; part = side; }
      }
      if (outside < nearest) {
        nearest = outside;
        nearestFace = FIRST_HOLE_FACE + hole.index * facesPerHole + part;
        owner = hole;
      }
    }
    if (owner) {
      face = nearestFace;
      value = -nearest;
    }
    if (owner && !planes.has(face)) {
      const part = (face - FIRST_HOLE_FACE) % facesPerHole;
      const { pos, tangent, bitangent, normal, circumRadius } = owner;
      let outward: Vec3;
      let reach: number;
      if (part < sides) {
        const [c, s] = sideNormals[part];
        outward = [0, 1, 2].map((axis) => -(tangent[axis] * c + bitangent[axis] * s)) as Vec3;
        reach = circumRadius * apothem;
      } else {
        const sign = part === sides ? 1 : -1;
        outward = [normal[0] * sign, normal[1] * sign, normal[2] * sign];
        reach = halfDepth;
      }
      planes.set(face, { normal: outward, offset: reach - (outward[0] * pos[0] + outward[1] * pos[1] + outward[2] * pos[2]) });
    }
    return { face, value };
  };

  const value = (face: number, [x, y, z]: Vec3): number => {
    if (face === OBJECT) return objectSdf(x, y, z);
    if (face === FLOOR) return -(objectSdf(x, y, z) + bandDepth);
    const { normal, offset } = planes.get(face)!;
    return normal[0] * x + normal[1] * y + normal[2] * z + offset;
  };

  const gradient = (face: number, [x, y, z]: Vec3): Vec3 => {
    if (face >= FIRST_HOLE_FACE) return planes.get(face)!.normal;
    const scale = (face === OBJECT ? 1 : -1) / (2 * step);
    return [
      (objectSdf(x + step, y, z) - objectSdf(x - step, y, z)) * scale,
      (objectSdf(x, y + step, z) - objectSdf(x, y - step, z)) * scale,
      (objectSdf(x, y, z + step) - objectSdf(x, y, z - step)) * scale,
    ];
  };

  return { at, value, gradient };
}

const distance = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Something a point can lie on: a face of the band or a wall of a grid cell. */
interface Constraint {
  value: (p: Vec3) => number;
  gradient: (p: Vec3) => Vec3;
}

/** The point near `start` that lies on three constraints, or null when it is out of reach or off the surface. */
function commonPoint(faces: BandFaces, constraints: readonly Constraint[], start: Vec3, voxel: number): Vec3 | null {
  const p: Vec3 = [start[0], start[1], start[2]];
  for (let iteration = 0; iteration < NEWTON_STEPS; iteration++) {
    const values = constraints.map((constraint) => constraint.value(p));
    if (values.every((value) => Math.abs(value) < voxel * 1e-4)) break;
    const [a, b, c] = constraints.map((constraint) => constraint.gradient(p));
    const bc = cross(b, c), ca = cross(c, a), ab = cross(a, b);
    const determinant = dot(a, bc);
    if (Math.abs(determinant) < MIN_DETERMINANT) return null;
    for (let axis = 0; axis < 3; axis++) {
      p[axis] -= (values[0] * bc[axis] + values[1] * ca[axis] + values[2] * ab[axis]) / determinant;
    }
    if (!(distance(p, start) <= voxel * REACH)) return null;
  }
  return Math.abs(faces.at(p).value) <= voxel * ON_SURFACE ? p : null;
}

/** Where the outline of a patch passes from one face to another, between two mesh vertices. */
interface Crossing {
  id: number;
  low: number;
  high: number;
  /** On the straight line between the vertices. */
  plain: Vec3;
  /** On the edge of the part, or null when that is out of reach. */
  exact: Vec3 | null;
}

/** Vertices of an outline that lie on one face, after the crossing they begin at. */
interface Run {
  face: number;
  from: Crossing;
  ids: number[];
}

/** How a patch is built. A place that comes out wrong goes one step back. */
const SHARP = 0;
/** Divided between its faces, but along straight lines between the points of the grid. */
const PLAIN = 1;
/** The triangles marching cubes made. */
const ORIGINAL = 2;

/** One connected piece of the mesh within a grid cell. */
interface Patch {
  /** Its triangles in the mesh. */
  original: readonly number[];
  outline: readonly number[];
  runs: readonly Run[];
  /** Where three faces meet. */
  corner: Vec3 | null;
  detail: typeof SHARP | typeof PLAIN | typeof ORIGINAL;
}

export interface SamplingGrid {
  bounds: { min: Vec3; max: Vec3 };
  cells: Vec3;
}

/**
 * Restore the sharp edges of a perforated band extracted by marching cubes.
 *
 * Vertices are first moved along their grid edge onto the exact surface and
 * labelled with the face they lie on. Within one grid cell the mesh is a patch
 * whose outline runs over the cell's walls. Where the outline passes from one
 * face to another, an edge of the part goes through that wall: the outline gets
 * a vertex there, computed from the two faces and the wall alone, so the cells
 * on both sides agree and a closed mesh stays closed. The patch is then divided
 * along the edge, or around the corner where three faces meet, into pieces that
 * each lie on one face. Cells within a single face keep their triangles.
 *
 * Every rebuilt place is checked. Where edges of the part are closer together
 * than the grid resolves, the original triangles stay.
 *
 * `mesh` must come straight from marching cubes over `grid`, of the field
 * `buildSurfaceHexLattice` makes from the same arguments. The object's own
 * edges, such as a cube's, are not restored. Deterministic.
 */
export function sharpenPerforations(
  mesh: MarchingCubesResult,
  objectSdf: ObjectSdf,
  params: LatticeParams,
  samples: readonly SurfaceHexSample[],
  grid: SamplingGrid,
): MarchingCubesResult {
  if (mesh.triCount === 0 || samples.length === 0) return mesh;
  const origin = grid.bounds.min;
  const spacing = [0, 1, 2].map((axis) => (grid.bounds.max[axis] - origin[axis]) / grid.cells[axis]) as Vec3;
  const voxel = Math.max(...spacing);
  const faces = bandFaces(objectSdf, params, samples, voxel);
  const { ids, firstCorner, vertexCount } = weldVertices(mesh.positions, mesh.triCount);

  const points: number[] = [];
  const labels = new Int32Array(vertexCount);
  /** The grid planes each vertex lies on, per axis, or -1. New vertices are appended. */
  const planes: number[] = [];
  for (let id = 0; id < vertexCount; id++) {
    const point = originalPoint(id);
    for (let axis = 0; axis < 3; axis++) {
      const steps = (point[axis] - origin[axis]) / spacing[axis];
      const plane = Math.round(steps);
      planes.push(Math.abs(steps - plane) < ON_PLANE ? plane : -1);
    }
    const { face, value } = faces.at(point);
    labels[id] = Math.abs(value) > voxel * VERTEX_TOLERANCE
      ? moveOntoSurface(faces, point, origin, spacing)
      : face;
    points.push(point[0], point[1], point[2]);
  }
  function originalPoint(id: number): Vec3 {
    const o = firstCorner[id] * 3;
    return [mesh.positions[o], mesh.positions[o + 1], mesh.positions[o + 2]];
  }

  const wallBetween = (u: number, v: number): number => {
    for (let axis = 0; axis < 3; axis++) {
      if (planes[u * 3 + axis] >= 0 && planes[u * 3 + axis] === planes[v * 3 + axis]) return axis;
    }
    return -1;
  };
  const onFace = (face: number): Constraint => ({
    value: (p) => faces.value(face, p),
    gradient: (p) => faces.gradient(face, p),
  });
  const within = (p: Vec3, low: Vec3, high: Vec3) => [0, 1, 2].every((axis) => {
    const steps = (p[axis] - origin[axis]) / spacing[axis];
    return steps >= low[axis] - SLACK && steps <= high[axis] + SLACK;
  });

  // Where an outline passes from one face to another, per pair of vertices. The
  // wall it runs over is a grid square, found from the vertices' own positions.
  const crossings = new Map<number, Crossing>();
  const crossingAt = (u: number, v: number): Crossing => {
    const low = Math.min(u, v), high = Math.max(u, v);
    const key = low * vertexCount + high;
    let crossing = crossings.get(key);
    if (!crossing) {
      const plain = betweenFaces(faces, pointAt(points, low), pointAt(points, high), labels[low], labels[high]);
      const axis = wallBetween(low, high);
      let exact: Vec3 | null = null;
      if (axis >= 0) {
        const plane = planes[low * 3 + axis];
        const unit: Vec3 = [0, 0, 0];
        unit[axis] = 1;
        const wall: Constraint = { value: (p) => p[axis] - (origin[axis] + plane * spacing[axis]), gradient: () => unit };
        const found = commonPoint(faces, [onFace(labels[low]), onFace(labels[high]), wall], plain, voxel);
        const corner = [0, 1, 2].map((other) => (
          other === axis ? plane : Math.floor((plain[other] - origin[other]) / spacing[other]))) as Vec3;
        const opposite = corner.map((step, other) => (other === axis ? step : step + 1)) as Vec3;
        if (found && within(found, corner, opposite)) exact = found;
      }
      if (!exact) {
        // The edge misses this wall by a little: take its point nearest to the outline.
        const along = (p: Vec3) => cross(faces.gradient(labels[low], p), faces.gradient(labels[high], p));
        const across: Constraint = {
          value: (p) => dot(along(p), [p[0] - plain[0], p[1] - plain[1], p[2] - plain[2]]),
          gradient: along,
        };
        exact = commonPoint(faces, [onFace(labels[low]), onFace(labels[high]), across], plain, voxel);
      }
      const id = points.length / 3;
      points.push(...(exact ?? plain));
      planes.push(-1, -1, -1);
      if (axis >= 0) planes[id * 3 + axis] = planes[low * 3 + axis];
      crossing = { id, low, high, plain, exact };
      crossings.set(key, crossing);
    }
    return crossing;
  };

  // Triangles of every cell that more than one face passes through. Those in a
  // wall, which closed a crack between two cells, belong to neither.
  const cellOf = (triangle: number): number => {
    let cell = 0;
    for (let axis = 2; axis >= 0; axis--) {
      const a = planes[ids[triangle * 3] * 3 + axis];
      if (a >= 0 && a === planes[ids[triangle * 3 + 1] * 3 + axis] && a === planes[ids[triangle * 3 + 2] * 3 + axis]) return -1 - triangle;
      const o = triangle * 9 + axis;
      const middle = (mesh.positions[o] + mesh.positions[o + 3] + mesh.positions[o + 6]) / 3;
      cell = cell * grid.cells[axis] + Math.floor((middle - origin[axis]) / spacing[axis]);
    }
    return cell;
  };
  const crossed = new Map<number, number[]>();
  for (let triangle = 0; triangle < mesh.triCount; triangle++) {
    const a = labels[ids[triangle * 3]], b = labels[ids[triangle * 3 + 1]], c = labels[ids[triangle * 3 + 2]];
    if (a !== b || b !== c) crossed.set(cellOf(triangle), []);
  }
  if (crossed.size === 0) return mesh;
  const replaced = new Uint8Array(mesh.triCount);
  for (let triangle = 0; triangle < mesh.triCount; triangle++) {
    const inside = crossed.get(cellOf(triangle));
    if (!inside) continue;
    inside.push(triangle);
    replaced[triangle] = 1;
  }

  const patches: Patch[] = [];
  /** Per corner of the part, by the faces that meet there, the patch that comes closest to containing it. */
  const corners = new Map<string, { patch: Patch; point: Vec3; outside: number }[]>();
  for (const [cell, inside] of crossed) {
    const low = [0, 1, 2].map((axis) => {
      const stride = axis === 0 ? 1 : axis === 1 ? grid.cells[0] : grid.cells[0] * grid.cells[1];
      return Math.floor(cell / stride) % grid.cells[axis];
    }) as Vec3;
    for (const original of connected(inside, ids)) {
      const loops = outlines(original, ids);
      const runs = loops.flatMap((loop) => runsOf(loop, labels, crossingAt));
      const patch: Patch = { original, outline: loops[0], runs, corner: null, detail: loops.length === 1 ? SHARP : ORIGINAL };
      patches.push(patch);
      if (cell >= 0 && loops.length === 1) claimCorner(patch, low);
    }
  }
  for (const claims of corners.values()) {
    for (const { patch, point } of claims) patch.corner = point;
  }

  /**
   * Find the point where three faces of a patch meet. It may lie just outside
   * the cell, when the cell it is in has no vertex on one of the faces. Then
   * several patches can reach it, and the closest one gets it.
   */
  function claimCorner(patch: Patch, low: Vec3): void {
    const { runs } = patch;
    if (runs.length < 3) return;
    const middle = meanOf(runs.map((run) => pointAt(points, run.from.id)));
    let best: { key: string; point: Vec3; outside: number } | null = null;
    const tried = new Set<string>();
    for (let i = 0; i < runs.length; i++) {
      const three = [0, 1, 2].map((offset) => runs[(i + offset) % runs.length].face);
      const key = [...three].sort((a, b) => a - b).join();
      if (new Set(three).size < 3 || tried.has(key)) continue;
      tried.add(key);
      const point = commonPoint(faces, three.map(onFace), middle, voxel);
      if (!point) continue;
      const outside = Math.max(0, ...point.map((value, axis) => {
        const steps = (value - origin[axis]) / spacing[axis] - low[axis];
        return Math.max(-steps, steps - 1);
      }));
      if (!best || outside < best.outside) best = { key, point, outside };
    }
    if (!best) return;
    // Three faces can meet at more than one point, such as on both sides of a thin part.
    const { key, point, outside } = best;
    const claims = corners.get(key) ?? [];
    corners.set(key, claims);
    const same = claims.findIndex((claim) => distance(claim.point, point) < voxel * SNAP);
    if (same < 0) claims.push({ patch, point, outside });
    else if (outside < claims[same].outside) claims[same] = { patch, point, outside };
  }

  const patchesAt = new Map<number, Patch[]>();
  for (const patch of patches) {
    for (const id of new Set(patch.original.flatMap((triangle) => cornersOf(ids, triangle)))) {
      const own = patchesAt.get(id);
      if (own) own.push(patch);
      else patchesAt.set(id, [patch]);
    }
  }
  const onSurface = Float64Array.from(points);
  const context: BuildContext = {
    faces, voxel, labels, wallBetween, ids, originalPoint, surfacePoint: (id) => pointAt(onSurface, id), points, patchesAt,
  };
  const triangles: number[] = [];
  for (const rim of separateRims(patches, patchesAt, mesh, ids, replaced)) {
    for (const id of settleRim(rim, context, mesh)) triangles.push(id);
  }
  return assemble(points, triangles, mesh, ids, replaced);
}

/** Patches that hang together, usually those along the rims of one hole, with the kept triangles that touch them. */
interface Rim {
  patches: Patch[];
  beside: number[];
}

/** Group the patches so that no triangle touches two groups. Marks the triangles beside them as replaced. */
function separateRims(
  patches: readonly Patch[],
  patchesAt: ReadonlyMap<number, readonly Patch[]>,
  mesh: MarchingCubesResult,
  ids: Int32Array,
  replaced: Uint8Array,
): Rim[] {
  const index = new Map(patches.map((patch, i) => [patch, i]));
  const parent = patches.map((_, i) => i);
  const rootOf = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  // The lowest patch leads, so the order of the groups follows that of the patches.
  const join = (a: number, b: number) => {
    const [x, y] = [rootOf(a), rootOf(b)];
    parent[Math.max(x, y)] = Math.min(x, y);
  };
  for (const together of patchesAt.values()) for (const patch of together) join(index.get(together[0])!, index.get(patch)!);
  const touching: { triangle: number; patch: number }[] = [];
  for (let triangle = 0; triangle < mesh.triCount; triangle++) {
    if (replaced[triangle]) continue;
    let touched = -1;
    for (let i = 0; i < 3; i++) {
      const own = patchesAt.get(ids[triangle * 3 + i]);
      if (!own) continue;
      const patch = index.get(own[0])!;
      if (touched >= 0) join(touched, patch);
      touched = patch;
    }
    if (touched < 0) continue;
    touching.push({ triangle, patch: touched });
    replaced[triangle] = 1;
  }
  const rims = new Map<number, Rim>();
  patches.forEach((patch, i) => {
    const root = rootOf(i);
    const rim = rims.get(root);
    if (rim) rim.patches.push(patch);
    else rims.set(root, { patches: [patch], beside: [] });
  });
  for (const { triangle, patch } of touching) rims.get(rootOf(patch))!.beside.push(triangle);
  return [...rims.values()];
}

/** Build the patches of a rim, stepping back wherever that goes wrong. Returns its triangles, three points each. */
function settleRim(rim: Rim, context: BuildContext, mesh: MarchingCubesResult): number[] {
  const { faces, voxel, labels, ids, points, patchesAt } = context;
  const kept = {
    triangles: rim.beside.flatMap((triangle) => cornersOf(ids, triangle)),
    faces: rim.beside.map((triangle) => labels[ids[triangle * 3]]),
    outward: rim.beside.map((triangle) => pointAt(mesh.normals, triangle)),
  };
  const crossings = [...new Set(rim.patches.flatMap((patch) => patch.runs.map((run) => run.from)))];
  for (let round = 0; ; round++) {
    const { surface, owners } = buildPatches(rim.patches, crossings, kept, context);
    unfold(surface, (p) => faces.at(p).value, voxel);
    const { open, inverted } = inspect(surface, voxel);
    // The normals of the smallest kept triangles say little about their face; ask the face itself.
    for (const triangle of inverted) {
      if (triangle < owners.length) continue;
      const index = triangle - owners.length;
      const [a, b, c] = cornersOf(surface.triangles, triangle);
      kept.outward[index] = faces.gradient(kept.faces[index], pointAt(points, a));
      if (dot(kept.outward[index], areaVector(points, a, b, c)) > 0) inverted.delete(triangle);
    }
    let steppedBack = false;
    const stepBack = (patch: Patch) => {
      if (patch.detail === ORIGINAL) return;
      patch.detail = patch.detail === SHARP && round < PATIENT_ROUNDS ? PLAIN : ORIGINAL;
      steppedBack = true;
    };
    const besidePatch = (patch: Patch) => patch.original.flatMap((triangle) => cornersOf(ids, triangle).flatMap((id) => patchesAt.get(id)!));
    // A kept triangle only turns over when a patch beside it moves one of its points.
    const besideKept = (index: number) => cornersOf(ids, rim.beside[index]).flatMap((id) => patchesAt.get(id) ?? []);
    const wrong = new Set([...inverted, ...open].flatMap((triangle) => owners[triangle] ?? besideKept(triangle - owners.length)));
    if (wrong.size > 0 && round >= REPAIR_ROUNDS) rim.patches.forEach(stepBack);
    for (const patch of wrong) {
      // One that is already as it was has its trouble from beside it.
      if (patch.detail === ORIGINAL || round >= PATIENT_ROUNDS) new Set(besidePatch(patch)).forEach(stepBack);
      else stepBack(patch);
    }
    // What is left once nothing can step back was in the mesh before.
    if (!steppedBack) return surface.triangles;
  }
}

/** The rebuilt triangles together with the untouched rest of the mesh, or the mesh itself when that is too large. */
function assemble(
  points: readonly number[],
  triangles: readonly number[],
  mesh: MarchingCubesResult,
  ids: Int32Array,
  replaced: Uint8Array,
): MarchingCubesResult {
  let total = 0;
  for (let o = 0; o < triangles.length; o += 3) if (triangles[o] !== triangles[o + 1]) total++;
  for (let triangle = 0; triangle < mesh.triCount; triangle++) if (!replaced[triangle]) total++;
  if (total > MAX_MESH_TRIANGLES) return mesh;
  const positions = new Float32Array(total * 9);
  const normals = new Float32Array(total * 3);
  let triCount = 0;
  const add = (a: number, b: number, c: number) => {
    const o = triCount * 9;
    for (let axis = 0; axis < 3; axis++) {
      positions[o + axis] = points[a * 3 + axis];
      positions[o + 3 + axis] = points[b * 3 + axis];
      positions[o + 6 + axis] = points[c * 3 + axis];
    }
    const ux = positions[o + 3] - positions[o], uy = positions[o + 4] - positions[o + 1], uz = positions[o + 5] - positions[o + 2];
    const vx = positions[o + 6] - positions[o], vy = positions[o + 7] - positions[o + 1], vz = positions[o + 8] - positions[o + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (length > 0) {
      normals[triCount * 3] = nx / length;
      normals[triCount * 3 + 1] = ny / length;
      normals[triCount * 3 + 2] = nz / length;
    }
    triCount++;
  };
  for (let o = 0; o < triangles.length; o += 3) {
    if (triangles[o] !== triangles[o + 1]) add(triangles[o], triangles[o + 1], triangles[o + 2]);
  }
  for (let triangle = 0; triangle < mesh.triCount; triangle++) {
    if (!replaced[triangle]) add(ids[triangle * 3], ids[triangle * 3 + 1], ids[triangle * 3 + 2]);
  }
  return { positions, normals, triCount };
}

/** The parts of an outline that lie on one face each; empty when all of it does. */
function runsOf(outline: readonly number[], labels: Int32Array, crossingAt: (u: number, v: number) => Crossing): Run[] {
  const first = outline.findIndex((id, i) => labels[id] !== labels[outline[(i + 1) % outline.length]]);
  const runs: Run[] = [];
  if (first < 0) return runs;
  for (let i = 1; i <= outline.length; i++) {
    const previous = outline[(first + i - 1) % outline.length];
    const id = outline[(first + i) % outline.length];
    if (labels[id] !== labels[previous]) runs.push({ face: labels[id], from: crossingAt(previous, id), ids: [] });
    runs[runs.length - 1].ids.push(id);
  }
  return runs;
}

interface BuildContext {
  faces: BandFaces;
  voxel: number;
  labels: Int32Array;
  /** An axis whose grid plane both vertices lie on, or -1. */
  wallBetween: (u: number, v: number) => number;
  /** Vertices of the mesh per triangle corner, and where marching cubes put them. */
  ids: Int32Array;
  originalPoint: (id: number) => Vec3;
  /** Where they lie on the exact surface. */
  surfacePoint: (id: number) => Vec3;
  /** Vertices on the surface, the crossings, and points added to patches, which are never reused. */
  points: number[];
  patchesAt: ReadonlyMap<number, readonly Patch[]>;
}

/** Triangles of all patches, each divided along the edges of the part that run through it, then the kept ones beside them. */
function buildPatches(
  patches: readonly Patch[],
  crossings: readonly Crossing[],
  kept: Pick<Surface, 'triangles' | 'faces' | 'outward'>,
  { faces, voxel, labels, wallBetween, ids, originalPoint, surfacePoint, points, patchesAt }: BuildContext,
): { surface: Surface; owners: Patch[] } {
  const triangles: number[] = [];
  const triangleFaces: number[] = [];
  const outwards: (Vec3 | null)[] = [];
  /** The patch of each triangle. */
  const owners: Patch[] = [];
  const put = (id: number, point: Vec3) => { for (let axis = 0; axis < 3; axis++) points[id * 3 + axis] = point[axis]; };

  // Every round starts from the same points. Those of patches that stay as they were go back too.
  const fixed = new Set<number>();
  for (const patch of patches) {
    for (const triangle of patch.original) {
      for (const id of cornersOf(ids, triangle)) {
        if (patch.detail === ORIGINAL) fixed.add(id);
        else if (!fixed.has(id)) put(id, surfacePoint(id));
      }
    }
  }
  for (const id of fixed) put(id, originalPoint(id));

  // A crossing beside a mesh vertex is that vertex, moved there.
  const standsFor = new Map<number, number>();
  const moved = new Set<number>();
  for (const { id, low, high, plain, exact } of crossings) {
    const sharing = patchesAt.get(low)!.filter((patch) => patchesAt.get(high)!.includes(patch));
    const detail = Math.max(...sharing.map((patch) => patch.detail));
    if (detail === ORIGINAL) {
      standsFor.set(id, low);
      continue;
    }
    if (!exact || detail === PLAIN) {
      put(id, plain);
      continue;
    }
    put(id, exact);
    const toLow = distance(exact, surfacePoint(low)), toHigh = distance(exact, surfacePoint(high));
    if (Math.min(toLow, toHigh) > voxel * SNAP) continue;
    const end = toLow <= toHigh ? low : high;
    if (fixed.has(end)) continue;
    standsFor.set(id, end);
    if (moved.has(end)) continue;
    moved.add(end);
    put(end, exact);
  }
  const at = ({ id }: Crossing) => standsFor.get(id) ?? id;

  const addPoint = (point: Vec3): number => {
    points.push(point[0], point[1], point[2]);
    return points.length / 3 - 1;
  };

  /**
   * Fill a polygon that lies on one face. A diagonal within a wall is avoided:
   * the next cell may have the same one, and four triangles would share it.
   */
  const fill = (polygon: readonly number[], face: number, owner: Patch) => {
    const sides = polygon.length;
    if (sides < 3) return;
    const outward = faces.gradient(face, pointAt(points, polygon[0]));
    const emit = (a: number, b: number, c: number) => {
      triangles.push(a, b, c);
      triangleFaces.push(face);
      owners.push(owner);
      outwards.push(outward);
    };
    let best = -1;
    let bestScore = -Infinity;
    for (let start = 0; start < sides; start++) {
      const a = polygon[start];
      let score = Infinity;
      for (let i = 1; i + 1 < sides; i++) {
        const b = polygon[(start + i) % sides], c = polygon[(start + i + 1) % sides];
        if (i > 1 && wallBetween(a, b) >= 0) { score = -Infinity; break; }
        score = Math.min(score, dot(outward, areaVector(points, a, b, c)));
      }
      if (score > bestScore) { bestScore = score; best = start; }
    }
    if (best < 0) {
      const center = addPoint(meanOf(polygon.map((id) => pointAt(points, id))));
      for (let i = 0; i < sides; i++) emit(center, polygon[i], polygon[(i + 1) % sides]);
      return;
    }
    for (let i = 1; i + 1 < sides; i++) emit(polygon[best], polygon[(best + i) % sides], polygon[(best + i + 1) % sides]);
  };

  for (const patch of patches) {
    const { outline, runs } = patch;
    if (patch.detail === ORIGINAL) {
      for (const triangle of patch.original) {
        triangles.push(ids[triangle * 3], ids[triangle * 3 + 1], ids[triangle * 3 + 2]);
        triangleFaces.push(labels[ids[triangle * 3]]);
        owners.push(patch);
        outwards.push(null);
      }
      continue;
    }
    if (runs.length === 0) {
      fill(outline, labels[outline[0]], patch);
      continue;
    }
    const pieces = runs.map((run, i) => distinct([at(run.from), ...run.ids, at(runs[(i + 1) % runs.length].from)]));
    const [a, b] = [at(runs[0].from), at(runs[1].from)];
    if (runs.length === 2 && (pieces.some((piece) => piece.length < 3) || wallBetween(a, b) < 0)) {
      pieces.forEach((piece, i) => fill(piece, runs[i].face, patch));
      continue;
    }
    const rim = distinct(pieces.flat());
    let corner = patch.detail === SHARP ? patch.corner : null;
    if (corner) {
      const beside = rim.findIndex((id) => distance(pointAt(points, id), corner!) <= voxel * SNAP);
      if (beside >= 0) {
        const apart = rim.filter((_, i) => Math.min((i - beside + rim.length) % rim.length, (beside - i + rim.length) % rim.length) > 1);
        if (apart.every((id) => wallBetween(rim[beside], id) < 0)) {
          pieces.forEach((piece, i) => fill(distinct([rim[beside], ...piece]), runs[i].face, patch));
          continue;
        }
        corner = null;
      }
    }
    const center = addPoint(corner ?? meanOf(runs.map((run) => pointAt(points, at(run.from)))));
    pieces.forEach((piece, i) => { if (piece.length > 1) fill([center, ...piece], runs[i].face, patch); });
  }
  const surface: Surface = {
    points,
    triangles: triangles.concat(kept.triangles),
    faces: triangleFaces.concat(kept.faces),
    outward: outwards.concat(kept.outward),
    rebuilt: owners.length,
    isShared: (id) => id < labels.length && !patchesAt.has(id),
  };
  return { surface, owners };
}

function meanOf(points: readonly Vec3[]): Vec3 {
  return [0, 1, 2].map((axis) => points.reduce((sum, point) => sum + point[axis], 0) / points.length) as Vec3;
}

/** A closed sequence without immediate repeats. */
function distinct(loop: readonly number[]): number[] {
  return loop.filter((id, i) => id !== loop[(i + loop.length - 1) % loop.length]);
}

/** Triangles grouped into pieces that hang together by their edges. */
function connected(inside: readonly number[], ids: Int32Array): number[][] {
  const groups: number[][] = [];
  const cornersIn = (triangle: number) => [ids[triangle * 3], ids[triangle * 3 + 1], ids[triangle * 3 + 2]];
  for (const triangle of inside) {
    const own = cornersIn(triangle);
    const joined = groups.filter((group) => group.some((other) => cornersIn(other).filter((id) => own.includes(id)).length > 1));
    for (const group of joined) groups.splice(groups.indexOf(group), 1);
    groups.push([...joined.flat(), triangle]);
  }
  return groups;
}

/** The closed outlines of a set of triangles, in their winding. */
function outlines(patch: readonly number[], ids: Int32Array): number[][] {
  const next = new Map<number, number[]>();
  for (const triangle of patch) {
    for (let i = 0; i < 3; i++) {
      const u = ids[triangle * 3 + i], v = ids[triangle * 3 + (i + 1) % 3];
      const back = next.get(v);
      const shared = back ? back.indexOf(u) : -1;
      if (shared >= 0) back!.splice(shared, 1);
      else if (next.has(u)) next.get(u)!.push(v);
      else next.set(u, [v]);
    }
  }
  const loops: number[][] = [];
  for (const start of next.keys()) {
    while (next.get(start)!.length > 0) {
      const loop: number[] = [];
      let at = start;
      do {
        loop.push(at);
        at = next.get(at)!.pop()!;
      } while (at !== start);
      loops.push(loop);
    }
  }
  return loops;
}

/**
 * Move a vertex along the grid edge it was interpolated on to where the surface
 * really crosses it. Returns the face it is on there.
 */
function moveOntoSurface(faces: BandFaces, point: Vec3, origin: Vec3, spacing: Vec3): number {
  let axis = 0;
  let offGrid = -1;
  for (let candidate = 0; candidate < 3; candidate++) {
    const steps = (point[candidate] - origin[candidate]) / spacing[candidate];
    const off = Math.abs(steps - Math.round(steps));
    if (off > offGrid) { offGrid = off; axis = candidate; }
  }
  const cell = Math.floor((point[axis] - origin[axis]) / spacing[axis]);
  let low = origin[axis] + cell * spacing[axis];
  let high = low + spacing[axis];
  const probe = (coordinate: number) => {
    const p: Vec3 = [point[0], point[1], point[2]];
    p[axis] = coordinate;
    return faces.at(p);
  };
  const lowInside = probe(low).value < 0;
  // Without a crossing on this edge the vertex is where another step put it; leave it.
  if (lowInside === (probe(high).value < 0)) return faces.at(point).face;
  for (let i = 0; i < BISECTIONS; i++) {
    const middle = (low + high) / 2;
    if ((probe(middle).value < 0) === lowInside) low = middle;
    else high = middle;
  }
  point[axis] = (low + high) / 2;
  return faces.at(point).face;
}

/** Where a mesh edge passes from one face to the other. */
function betweenFaces(faces: BandFaces, u: Vec3, v: Vec3, faceU: number, faceV: number): Vec3 {
  const at = (t: number): Vec3 => [u[0] + (v[0] - u[0]) * t, u[1] + (v[1] - u[1]) * t, u[2] + (v[2] - u[2]) * t];
  const lead = (t: number) => faces.value(faceU, at(t)) - faces.value(faceV, at(t));
  const startsAhead = lead(0) > 0;
  if (startsAhead === (lead(1) > 0)) return at(0.5);
  let low = 0, high = 1;
  for (let i = 0; i < BISECTIONS; i++) {
    const middle = (low + high) / 2;
    if ((lead(middle) > 0) === startsAhead) low = middle;
    else high = middle;
  }
  return at((low + high) / 2);
}
