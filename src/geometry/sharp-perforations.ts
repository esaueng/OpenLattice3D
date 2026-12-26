// Sharp rims for perforated bands. Marching cubes puts vertices on grid edges
// only, so where two faces meet it cuts the edge between them off, by up to a
// voxel and unevenly along its length. The faces of a perforated band are
// known, though: the object's surface, the floor of the band, and the flat
// sides of every hole. This puts the edges between them back into the mesh.
import { assertGenerationOutputBudget } from './generation-limits';
import { indexPerforations, type SurfaceHexSample } from './lattice';
import type { MarchingCubesResult } from './marching-cubes';
import { weldVertices } from './mesh-repair';
import { perforationGeometry } from './perforation';
import type { LatticeParams } from '../types/project';
import type { Vec3 } from './vec3';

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
/** Times cells whose edges do not pair up are put back before giving up. */
const REPAIR_ROUNDS = 6;
/** Rounds that also unfold; the last ones do without, in case that is what keeps edges from pairing up. */
const UNFOLDING_ROUNDS = 4;
/** Times every folded triangle is visited. */
const UNFOLDING_PASSES = 6;
/** A triangle turned from its face by more than 60 degrees counts as folded. */
const FOLDED_COSINE = 0.5;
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
    let nearest = Infinity;
    let nearestFace = -1;
    let owner = null as ReturnType<typeof near>[number] | null;
    for (const hole of near(x, y, z)) {
      const dx = x - hole.pos[0], dy = y - hole.pos[1], dz = z - hole.pos[2];
      const along = dx * hole.normal[0] + dy * hole.normal[1] + dz * hole.normal[2];
      const u = dx * hole.tangent[0] + dy * hole.tangent[1] + dz * hole.tangent[2];
      const v = dx * hole.bitangent[0] + dy * hole.bitangent[1] + dz * hole.bitangent[2];
      let outside = Math.abs(along) - halfDepth;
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
    if (owner && -nearest > value) {
      face = nearestFace;
      value = -nearest;
    }
    if (owner && face === nearestFace && !planes.has(face)) {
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

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const distance = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** Normal of a triangle, twice its area long. */
const areaVector = (a: Vec3, b: Vec3, c: Vec3): Vec3 => cross(
  [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
  [c[0] - a[0], c[1] - a[1], c[2] - a[2]],
);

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

/** One connected piece of the mesh within a grid cell. */
interface Patch {
  outline: readonly number[];
  runs: readonly Run[];
  corner: Vec3 | null;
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

  const points: Vec3[] = new Array(vertexCount);
  const labels = new Int32Array(vertexCount);
  /** The grid planes each vertex lies on, per axis, or -1. New vertices are appended. */
  const planes: number[] = new Array(vertexCount * 3);
  for (let id = 0; id < vertexCount; id++) {
    const o = firstCorner[id] * 3;
    const point: Vec3 = [mesh.positions[o], mesh.positions[o + 1], mesh.positions[o + 2]];
    for (let axis = 0; axis < 3; axis++) {
      const steps = (point[axis] - origin[axis]) / spacing[axis];
      const plane = Math.round(steps);
      planes[id * 3 + axis] = Math.abs(steps - plane) < ON_PLANE ? plane : -1;
    }
    const { face, value } = faces.at(point);
    labels[id] = Math.abs(value) > voxel * VERTEX_TOLERANCE
      ? moveOntoSurface(faces, point, origin, spacing)
      : face;
    points[id] = point;
  }

  const wallBetween = (u: number, v: number): number => {
    for (let axis = 0; axis < 3; axis++) {
      if (planes[u * 3 + axis] >= 0 && planes[u * 3 + axis] === planes[v * 3 + axis]) return axis;
    }
    return -1;
  };
  const addPoint = (point: Vec3): number => {
    points.push(point);
    planes.push(-1, -1, -1);
    return points.length - 1;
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
      const plain = betweenFaces(faces, points[low], points[high], labels[low], labels[high]);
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
      const id = addPoint(exact ?? plain);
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
      const [a, b, c] = [0, 1, 2].map((corner) => planes[ids[triangle * 3 + corner] * 3 + axis]);
      if (a >= 0 && a === b && b === c) return -1 - triangle;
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
  const kept: number[] = [];
  const keptFaces: number[] = [];
  for (let triangle = 0; triangle < mesh.triCount; triangle++) {
    const patch = crossed.get(cellOf(triangle));
    if (patch) {
      patch.push(triangle);
      continue;
    }
    kept.push(ids[triangle * 3], ids[triangle * 3 + 1], ids[triangle * 3 + 2]);
    keptFaces.push(labels[ids[triangle * 3]]);
  }

  const patches: Patch[] = [];
  /** Per corner of the part, by the faces that meet there, the patch that comes closest to containing it. */
  const corners = new Map<string, { patch: Patch; point: Vec3; outside: number }[]>();
  for (const [cell, inside] of crossed) {
    const low = [0, 1, 2].map((axis) => {
      const stride = axis === 0 ? 1 : axis === 1 ? grid.cells[0] : grid.cells[0] * grid.cells[1];
      return Math.floor(cell / stride) % grid.cells[axis];
    }) as Vec3;
    for (const outline of outlines(inside, ids)) {
      const runs = runsOf(outline, labels, crossingAt);
      const patch: Patch = { outline, runs, corner: null };
      patches.push(patch);
      if (cell >= 0) claimCorner(patch, low);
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
    const middle = meanOf(runs.map((run) => points[run.from.id]));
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

  // Build, and put back the marching-cubes outline of any patch whose edges do
  // not pair up with its neighbours'. That is rare: it takes edges of the part
  // closer together than the grid resolves.
  const plain = new Set<Crossing>();
  const plainPatches = new Set<Patch>();
  const vertexPoints = points.slice();
  for (let round = 0; round < REPAIR_ROUNDS; round++) {
    const built = buildPatches(patches, [...crossings.values()], vertexPoints, plain, plainPatches, { faces, voxel, wallBetween, labels });
    // Rebuilt triangles first, then the kept ones, which no patch owns.
    const surface: Surface = {
      points: built.points,
      triangles: built.triangles.concat(kept),
      faces: built.faces.concat(keptFaces),
      owners: built.owners,
      outward: built.outward,
    };
    if (round < UNFOLDING_ROUNDS) unfold(surface, faces, voxel);
    const { mesh: sharp, broken } = toMesh(surface);
    if (broken.size === 0) return sharp;
    for (const index of broken) {
      plainPatches.add(patches[index]);
      for (const run of patches[index].runs) plain.add(run.from);
    }
  }
  return mesh;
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

/** Triangles over shared points, those of the patches first. */
interface Surface {
  points: Vec3[];
  triangles: number[];
  /** The face of the part each triangle lies on. */
  faces: number[];
  /** Per rebuilt triangle, the patch it came from. */
  owners: number[];
  /** Per rebuilt triangle, the outward direction of its face there. */
  outward: Vec3[];
}

interface BuildContext {
  faces: BandFaces;
  voxel: number;
  labels: Int32Array;
  /** An axis whose grid plane both vertices lie on, or -1. */
  wallBetween: (u: number, v: number) => number;
}

/** Triangles of all patches, each divided along the edges of the part that run through it. */
function buildPatches(
  patches: readonly Patch[],
  crossings: readonly Crossing[],
  vertexPoints: readonly Vec3[],
  plain: ReadonlySet<Crossing>,
  plainPatches: ReadonlySet<Patch>,
  { faces, voxel, labels, wallBetween }: BuildContext,
): Surface {
  const points = vertexPoints.slice();
  const triangles: number[] = [];
  const triangleFaces: number[] = [];
  const owners: number[] = [];
  const outwards: Vec3[] = [];

  // A crossing beside a mesh vertex is that vertex, moved there.
  const standsFor = new Map<number, number>();
  const moved = new Set<number>();
  for (const crossing of crossings) {
    const { id, low, high, exact } = crossing;
    if (!exact || plain.has(crossing)) {
      points[id] = crossing.plain;
      continue;
    }
    const toLow = distance(exact, vertexPoints[low]), toHigh = distance(exact, vertexPoints[high]);
    if (Math.min(toLow, toHigh) > voxel * SNAP) continue;
    const end = toLow <= toHigh ? low : high;
    standsFor.set(id, end);
    if (moved.has(end)) continue;
    moved.add(end);
    points[end] = exact;
  }
  const at = ({ id }: Crossing) => standsFor.get(id) ?? id;

  const addPoint = (point: Vec3): number => points.push(point) - 1;

  /**
   * Fill a polygon that lies on one face. A diagonal within a wall is avoided:
   * the next cell may have the same one, and four triangles would share it.
   */
  const fill = (polygon: readonly number[], face: number, owner: number) => {
    const sides = polygon.length;
    if (sides < 3) return;
    const outward = faces.gradient(face, points[polygon[0]]);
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
        score = Math.min(score, dot(outward, areaVector(points[a], points[b], points[c])));
      }
      if (score > bestScore) { bestScore = score; best = start; }
    }
    if (best < 0) {
      const center = addPoint(meanOf(polygon.map((id) => points[id])));
      for (let i = 0; i < sides; i++) emit(center, polygon[i], polygon[(i + 1) % sides]);
      return;
    }
    for (let i = 1; i + 1 < sides; i++) emit(polygon[best], polygon[(best + i) % sides], polygon[(best + i + 1) % sides]);
  };

  patches.forEach((patch, owner) => {
    const { outline, runs } = patch;
    if (runs.length === 0) {
      fill(outline, labels[outline[0]], owner);
      return;
    }
    const pieces = runs.map((run, i) => distinct([at(run.from), ...run.ids, at(runs[(i + 1) % runs.length].from)]));
    const [a, b] = [at(runs[0].from), at(runs[1].from)];
    if (runs.length === 2 && (pieces.some((piece) => piece.length < 3) || wallBetween(a, b) < 0)) {
      pieces.forEach((piece, i) => fill(piece, runs[i].face, owner));
      return;
    }
    const rim = distinct(pieces.flat());
    let corner = plainPatches.has(patch) ? null : patch.corner;
    if (corner) {
      const beside = rim.findIndex((id) => distance(points[id], corner!) <= voxel * SNAP);
      if (beside >= 0) {
        const apart = rim.filter((_, i) => Math.min((i - beside + rim.length) % rim.length, (beside - i + rim.length) % rim.length) > 1);
        if (apart.every((id) => wallBetween(rim[beside], id) < 0)) {
          pieces.forEach((piece, i) => fill(distinct([rim[beside], ...piece]), runs[i].face, owner));
          return;
        }
        corner = null;
      }
    }
    const center = addPoint(corner ?? meanOf(runs.map((run) => points[at(run.from)])));
    pieces.forEach((piece, i) => { if (piece.length > 1) fill([center, ...piece], runs[i].face, owner); });
  });
  return { points, triangles, faces: triangleFaces, owners, outward: outwards };
}

/**
 * Straighten out triangles that fold back on their neighbours, which points
 * just outside their own cell leave behind. Two triangles on one face swap
 * their common edge for the other diagonal where that makes the worse of them
 * better. Where the edge of the part itself doubles back, the point that does
 * so is merged into the next one along it, unless that takes the mesh off the
 * surface. Neither changes the topology, and points where three faces meet stay
 * put.
 */
function unfold({ points, triangles, faces, owners, outward }: Surface, band: BandFaces, voxel: number): void {
  const cornersOf = (triangle: number) => triangles.slice(triangle * 3, triangle * 3 + 3);
  const areaOf = ([a, b, c]: readonly number[]) => areaVector(points[a], points[b], points[c]);
  /** How far the middle of a triangle is off the surface. */
  const offSurface = (corners: readonly number[]) => Math.abs(band.at(meanOf(corners.map((id) => points[id]))).value);
  const isFolded = (direction: Vec3, corners: readonly number[]) => {
    const normal = areaOf(corners);
    return dot(direction, normal) < FOLDED_COSINE * Math.hypot(...direction) * Math.hypot(...normal);
  };

  for (let pass = 0; pass < UNFOLDING_PASSES; pass++) {
    const folded: number[] = [];
    for (let triangle = 0; triangle < owners.length; triangle++) {
      if (isFolded(outward[triangle], cornersOf(triangle))) folded.push(triangle);
    }
    if (folded.length === 0) return;

    // Every triangle around the corners of the folded ones, and around their neighbours.
    const around = new Map<number, number[]>();
    const nearFold = new Set(folded.flatMap(cornersOf));
    for (let o = 0; o < triangles.length; o += 3) {
      const corners = [triangles[o], triangles[o + 1], triangles[o + 2]];
      if (corners.some((id) => nearFold.has(id))) for (const id of corners) around.set(id, []);
    }
    for (let o = 0; o < triangles.length; o += 3) {
      const a = triangles[o], b = triangles[o + 1], c = triangles[o + 2];
      // Merging points leaves triangles without area, which are no longer part of the mesh.
      if (a === b || b === c || a === c) continue;
      for (const id of [a, b, c]) around.get(id)?.push(o / 3);
    }

    // `around` holds for this pass only where nothing has changed yet.
    const changed = new Set<number>();
    const untouched = (id: number) => around.get(id)!.every((triangle) => !changed.has(triangle));
    const sharing = (u: number, v: number) => around.get(u)!.filter((triangle) => cornersOf(triangle).includes(v));
    const facesAt = (id: number) => new Set(around.get(id)!.map((triangle) => faces[triangle]));
    const neighboursOf = (id: number) => new Set(around.get(id)!.flatMap(cornersOf));
    const set = (triangle: number, corners: readonly number[]) => {
      corners.forEach((id, i) => { triangles[triangle * 3 + i] = id; });
      changed.add(triangle);
    };

    const swapEdge = (triangle: number): boolean => {
      const direction = outward[triangle];
      const own = cornersOf(triangle);
      const score = (...pair: number[][]) => Math.min(...pair.map((corners) => dot(direction, areaOf(corners))));
      let best: { neighbour: number; first: number[]; second: number[] } | null = null;
      let bestGain = 0;
      for (let i = 0; i < 3; i++) {
        const u = own[i], v = own[(i + 1) % 3], opposite = own[(i + 2) % 3];
        const pair = sharing(u, v);
        const neighbour = pair.find((other) => other !== triangle);
        if (pair.length !== 2 || neighbour === undefined || faces[neighbour] !== faces[triangle]) continue;
        const beyond = cornersOf(neighbour).find((id) => id !== u && id !== v)!;
        if (beyond === opposite || sharing(opposite, beyond).length > 0) continue;
        const first = [u, beyond, opposite], second = [beyond, v, opposite];
        const gain = score(first, second) - score(own, [v, u, beyond]);
        if (gain > bestGain) { bestGain = gain; best = { neighbour, first, second }; }
      }
      if (!best) return false;
      set(triangle, best.first);
      set(best.neighbour, best.second);
      return true;
    };

    const mergePoint = (triangle: number): boolean => {
      let best: { from: number; to: number } | null = null;
      let bestGain = 0;
      for (const from of cornersOf(triangle)) {
        const own = facesAt(from);
        if (own.size > 2) continue;
        for (const to of cornersOf(triangle)) {
          const pair = to === from ? [] : sharing(from, to);
          if (pair.length !== 2 || !untouched(to)) continue;
          // Points between two faces may only move along the edge they are on.
          if (own.size === 2 && faces[pair[0]] === faces[pair[1]]) continue;
          const beside = neighboursOf(to);
          if ([...neighboursOf(from)].filter((id) => beside.has(id)).length !== 4) continue;
          let gain = 0;
          let allowed = voxel * ON_SURFACE;
          const moved: number[][] = [];
          for (const other of around.get(from)!) {
            const before = cornersOf(other);
            const direction = other < owners.length ? outward[other] : areaOf(before);
            if (isFolded(direction, before)) gain++;
            allowed = Math.max(allowed, offSurface(before));
            if (pair.includes(other)) continue;
            const after = before.map((id) => (id === from ? to : id));
            if (isFolded(direction, after)) gain--;
            moved.push(after);
          }
          if (gain <= bestGain || moved.some((corners) => offSurface(corners) > allowed)) continue;
          bestGain = gain;
          best = { from, to };
        }
      }
      if (!best) return false;
      const { from, to } = best;
      for (const other of around.get(from)!) set(other, cornersOf(other).map((id) => (id === from ? to : id)));
      return true;
    };

    for (const triangle of folded) {
      if (cornersOf(triangle).every(untouched) && !swapEdge(triangle)) mergePoint(triangle);
    }
    if (changed.size === 0) return;
  }
}

function meanOf(points: readonly Vec3[]): Vec3 {
  return [0, 1, 2].map((axis) => points.reduce((sum, point) => sum + point[axis], 0) / points.length) as Vec3;
}

/** A closed sequence without immediate repeats. */
function distinct(loop: readonly number[]): number[] {
  return loop.filter((id, i) => id !== loop[(i + loop.length - 1) % loop.length]);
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

/**
 * The mesh of the kept and the rebuilt triangles, and which patches have an
 * edge that does not belong to exactly two triangles once equal points are one.
 */
function toMesh({ points, triangles, owners }: Surface): { mesh: MarchingCubesResult; broken: Set<number> } {
  const total = triangles.length / 3;
  assertGenerationOutputBudget(total);
  const positions = new Float32Array(total * 9);
  const normals = new Float32Array(total * 3);
  const ownerOf = new Int32Array(total);
  const rounded = new Float32Array(points.length * 3);
  points.forEach((point, id) => rounded.set(point, id * 3));
  const same = (a: number, b: number) => rounded[a * 3] === rounded[b * 3]
    && rounded[a * 3 + 1] === rounded[b * 3 + 1] && rounded[a * 3 + 2] === rounded[b * 3 + 2];
  let triCount = 0;
  const add = (a: number, b: number, c: number, owner: number) => {
    // Vertices that round to one point close up; the triangle between them has no area.
    if (same(a, b) || same(b, c) || same(a, c)) return;
    const o = triCount * 9;
    for (let axis = 0; axis < 3; axis++) {
      positions[o + axis] = rounded[a * 3 + axis];
      positions[o + 3 + axis] = rounded[b * 3 + axis];
      positions[o + 6 + axis] = rounded[c * 3 + axis];
    }
    const normal = areaVector(
      [positions[o], positions[o + 1], positions[o + 2]],
      [positions[o + 3], positions[o + 4], positions[o + 5]],
      [positions[o + 6], positions[o + 7], positions[o + 8]],
    );
    const length = Math.hypot(normal[0], normal[1], normal[2]);
    if (length > 1e-12) for (let axis = 0; axis < 3; axis++) normals[triCount * 3 + axis] = normal[axis] / length;
    ownerOf[triCount++] = owner;
  };
  let rebuiltCount = 0;
  for (let triangle = 0; triangle < total; triangle++) {
    const o = triangle * 3;
    add(triangles[o], triangles[o + 1], triangles[o + 2], owners[triangle] ?? -1);
    if (triangle < owners.length) rebuiltCount = triCount;
  }

  // Only edges of rebuilt triangles can have come apart, or together.
  const { ids, vertexCount } = weldVertices(positions, triCount);
  const uses = new Map<number, number>();
  const edgeKey = (corner: number) => {
    const u = ids[corner], v = ids[corner % 3 === 2 ? corner - 2 : corner + 1];
    return Math.min(u, v) * vertexCount + Math.max(u, v);
  };
  for (let corner = 0; corner < triCount * 3; corner++) {
    const key = edgeKey(corner);
    const count = uses.get(key);
    if (count !== undefined) uses.set(key, count + 1);
    else if (corner < rebuiltCount * 3) uses.set(key, 1);
  }
  const broken = new Set<number>();
  for (let corner = 0; corner < rebuiltCount * 3; corner++) {
    if (uses.get(edgeKey(corner)) !== 2) broken.add(ownerOf[Math.floor(corner / 3)]);
  }
  return {
    mesh: { positions: positions.slice(0, triCount * 9), normals: normals.slice(0, triCount * 3), triCount },
    broken,
  };
}
