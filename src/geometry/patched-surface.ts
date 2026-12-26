// A mesh in which patches have been rebuilt: straightening their triangles out
// and finding what is still wrong with them. Used by sharp-perforations.ts.
import { weldVertices } from './mesh-repair';
import { cross, dot, type Vec3 } from './vec3';

/** Times every folded triangle is visited. */
const UNFOLDING_PASSES = 6;
/** A triangle turned from its face by more than 60 degrees counts as folded. */
const FOLDED_COSINE = 0.5;
/** Twice the area below which a triangle counts as a line, in square voxels. */
const NO_AREA = 1e-4;
/** Rebuilt triangles at least this large, as twice their area in square voxels, have to face within about 84 degrees of their face. */
const JUDGED_AREA = 0.01;
const EDGE_ON_COSINE = 0.1;
/** How far the middle of a triangle may be off the surface after merging points, in voxels. */
const MERGE_TOLERANCE = 0.02;

/** Triangles over shared points: rebuilt ones first, then those around them that were kept. */
export interface Surface {
  /** Three coordinates per point. */
  points: number[];
  /** Three points per triangle. Repeated points mean the triangle is gone. */
  triangles: number[];
  /** The face of the part each triangle lies on. */
  faces: number[];
  /** The outward direction of the face at each triangle; null leaves the triangle as it is. */
  outward: (Vec3 | null)[];
  /** How many of the triangles are rebuilt. */
  rebuilt: number;
  /** Whether a point also belongs to triangles that are not listed here. */
  isShared: (id: number) => boolean;
}

export const pointAt = (points: ArrayLike<number>, id: number): Vec3 => [points[id * 3], points[id * 3 + 1], points[id * 3 + 2]];
export const cornersOf = (triangles: ArrayLike<number>, triangle: number): number[] => [
  triangles[triangle * 3], triangles[triangle * 3 + 1], triangles[triangle * 3 + 2],
];

/** Normal of a triangle, twice its area long. */
export function areaVector(points: readonly number[], a: number, b: number, c: number): Vec3 {
  const x = points[a * 3], y = points[a * 3 + 1], z = points[a * 3 + 2];
  return cross(
    [points[b * 3] - x, points[b * 3 + 1] - y, points[b * 3 + 2] - z],
    [points[c * 3] - x, points[c * 3 + 1] - y, points[c * 3 + 2] - z],
  );
}

/**
 * Straighten out triangles that fold back on their neighbours or have no area,
 * which points just outside their own cell leave behind. Two triangles on one
 * face swap their common edge for the other diagonal where that makes the worse
 * of them better. Where the edge of the part itself doubles back, the point that
 * does so is merged into the next one along it, unless that takes the mesh off
 * the surface. Neither changes the topology, and points where three faces meet
 * stay put.
 */
export function unfold({ points, triangles, faces, outward, rebuilt, isShared }: Surface, distanceToSurface: (p: Vec3) => number, voxel: number): void {
  const corners = (triangle: number) => cornersOf(triangles, triangle);
  const areaOf = ([a, b, c]: readonly number[]) => areaVector(points, a, b, c);
  const isLine = (normal: Vec3) => Math.hypot(...normal) < NO_AREA * voxel * voxel;
  /** How far the middle of a triangle is off the surface. */
  const offSurface = ([a, b, c]: readonly number[]) => Math.abs(distanceToSurface(
    [0, 1, 2].map((axis) => (points[a * 3 + axis] + points[b * 3 + axis] + points[c * 3 + axis]) / 3) as Vec3,
  ));
  const isFolded = (direction: Vec3, ids: readonly number[]) => {
    const normal = areaOf(ids);
    return isLine(normal) || dot(direction, normal) < FOLDED_COSINE * Math.hypot(...direction) * Math.hypot(...normal);
  };

  for (let pass = 0; pass < UNFOLDING_PASSES; pass++) {
    const folded: number[] = [];
    const nearFold = new Set<number>();
    for (let triangle = 0; triangle < rebuilt; triangle++) {
      const direction = outward[triangle];
      const a = triangles[triangle * 3], b = triangles[triangle * 3 + 1], c = triangles[triangle * 3 + 2];
      if (!direction || a === b || b === c || a === c || !isFolded(direction, [a, b, c])) continue;
      folded.push(triangle);
      nearFold.add(a).add(b).add(c);
    }
    if (folded.length === 0) return;

    // Every triangle around the corners of the folded ones, and around their neighbours.
    const around = new Map<number, number[]>();
    for (let o = 0; o < triangles.length; o += 3) {
      if (!nearFold.has(triangles[o]) && !nearFold.has(triangles[o + 1]) && !nearFold.has(triangles[o + 2])) continue;
      for (let i = 0; i < 3; i++) around.set(triangles[o + i], []);
    }
    for (let o = 0; o < triangles.length; o += 3) {
      const a = triangles[o], b = triangles[o + 1], c = triangles[o + 2];
      if (a === b || b === c || a === c) continue;
      around.get(a)?.push(o / 3);
      around.get(b)?.push(o / 3);
      around.get(c)?.push(o / 3);
    }

    // `around` holds for this pass only where nothing has changed yet.
    const changed = new Set<number>();
    const untouched = (id: number) => around.get(id)!.every((triangle) => !changed.has(triangle));
    const sharing = (u: number, v: number) => around.get(u)!.filter((triangle) => corners(triangle).includes(v));
    const facesAt = (id: number) => new Set(around.get(id)!.map((triangle) => faces[triangle]));
    const neighboursOf = (id: number) => new Set(around.get(id)!.flatMap(corners));
    const directionOf = (triangle: number): Vec3 => outward[triangle]!;
    const set = (triangle: number, ids: readonly number[]) => {
      ids.forEach((id, i) => { triangles[triangle * 3 + i] = id; });
      changed.add(triangle);
    };

    const swapEdge = (triangle: number): boolean => {
      const own = corners(triangle);
      const line = isLine(areaOf(own));
      let best: { neighbour: number; first: number[]; second: number[]; direction: Vec3 } | null = null;
      let bestGain = 0;
      for (let i = 0; i < 3; i++) {
        const u = own[i], v = own[(i + 1) % 3], opposite = own[(i + 2) % 3];
        const pair = sharing(u, v);
        const neighbour = pair.find((other) => other !== triangle);
        if (pair.length !== 2 || neighbour === undefined || !outward[neighbour]) continue;
        // A line lies on the neighbour's face as well as on its own.
        if (faces[neighbour] !== faces[triangle] && !line) continue;
        const direction = line ? directionOf(neighbour) : outward[triangle]!;
        const beyond = corners(neighbour).find((id) => id !== u && id !== v)!;
        if (beyond === opposite || sharing(opposite, beyond).length > 0 || (isShared(opposite) && isShared(beyond))) continue;
        const score = (...pairOf: number[][]) => Math.min(...pairOf.map((ids) => dot(direction, areaOf(ids)))) / Math.hypot(...direction);
        const first = [u, beyond, opposite], second = [beyond, v, opposite];
        const gain = score(first, second) - score(own, [v, u, beyond]);
        if (gain > bestGain) { bestGain = gain; best = { neighbour, first, second, direction }; }
      }
      if (!best) return false;
      set(triangle, best.first);
      set(best.neighbour, best.second);
      if (faces[triangle] !== faces[best.neighbour]) {
        faces[triangle] = faces[best.neighbour];
        outward[triangle] = best.direction;
      }
      return true;
    };

    const mergePoint = (triangle: number): boolean => {
      let best: { from: number; to: number } | null = null;
      let bestGain = 0;
      for (const from of corners(triangle)) {
        const own = facesAt(from);
        if (own.size > 2 || isShared(from) || around.get(from)!.some((other) => !outward[other])) continue;
        for (const to of corners(triangle)) {
          const pair = to === from ? [] : sharing(from, to);
          if (pair.length !== 2) continue;
          // Points between two faces may only move along the edge they are on.
          if (own.size === 2 && faces[pair[0]] === faces[pair[1]]) continue;
          // An edge from `to` to a neighbour of `from` may be out of sight only when both are shared.
          if (isShared(to) && [...neighboursOf(from)].filter(isShared).length > 1) continue;
          const beside = neighboursOf(to);
          if ([...neighboursOf(from)].filter((id) => beside.has(id)).length !== 4) continue;
          let gain = 0;
          let allowed = voxel * MERGE_TOLERANCE;
          const moved: number[][] = [];
          for (const other of around.get(from)!) {
            const before = corners(other);
            const direction = directionOf(other);
            if (isFolded(direction, before)) gain++;
            allowed = Math.max(allowed, offSurface(before));
            if (pair.includes(other)) continue;
            const after = before.map((id) => (id === from ? to : id));
            // Folding a kept triangle over is never worth it.
            if (isFolded(direction, after)) gain -= other < rebuilt || isFolded(direction, before) ? 1 : Infinity;
            moved.push(after);
          }
          if (gain <= bestGain || moved.some((ids) => offSurface(ids) > allowed)) continue;
          bestGain = gain;
          best = { from, to };
        }
      }
      if (!best) return false;
      const { from, to } = best;
      for (const other of around.get(from)!) set(other, corners(other).map((id) => (id === from ? to : id)));
      return true;
    };

    for (const triangle of folded) {
      if (corners(triangle).every(untouched) && !swapEdge(triangle)) mergePoint(triangle);
    }
    if (changed.size === 0) return;
  }
}

/** What is wrong with a surface, as triangles of it. */
export interface Flaws {
  /** Beside an edge that does not join exactly two triangles, or a point where separate sheets touch. */
  open: Set<number>;
  /** Facing into the material, edge-on to its face, or without area. */
  inverted: Set<number>;
}

/**
 * Check the triangles once coordinates are rounded to 32 bits and
 * equal points are one. Triangles between points that have become one are
 * removed from the surface.
 */
export function inspect({ points, triangles, outward, rebuilt: rebuiltTriangles, isShared }: Surface, voxel: number): Flaws {
  const total = triangles.length / 3;
  const open = new Set<number>();
  const inverted = new Set<number>();
  const rounded = new Float32Array(triangles.length * 3);
  const source = new Int32Array(total);
  let count = 0;
  let rebuilt = 0;
  for (let triangle = 0; triangle < total; triangle++) {
    const o = count * 9;
    for (let corner = 0; corner < 3; corner++) {
      const id = triangles[triangle * 3 + corner] * 3;
      rounded[o + corner * 3] = points[id];
      rounded[o + corner * 3 + 1] = points[id + 1];
      rounded[o + corner * 3 + 2] = points[id + 2];
    }
    const same = (a: number, b: number) => rounded[o + a * 3] === rounded[o + b * 3]
      && rounded[o + a * 3 + 1] === rounded[o + b * 3 + 1] && rounded[o + a * 3 + 2] === rounded[o + b * 3 + 2];
    if (same(0, 1) || same(1, 2) || same(0, 2)) {
      triangles[triangle * 3 + 1] = triangles[triangle * 3 + 2] = triangles[triangle * 3];
      continue;
    }
    const direction = outward[triangle];
    if (direction) {
      const ux = rounded[o + 3] - rounded[o], uy = rounded[o + 4] - rounded[o + 1], uz = rounded[o + 5] - rounded[o + 2];
      const vx = rounded[o + 6] - rounded[o], vy = rounded[o + 7] - rounded[o + 1], vz = rounded[o + 8] - rounded[o + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const along = direction[0] * nx + direction[1] * ny + direction[2] * nz;
      const size = Math.sqrt(nx * nx + ny * ny + nz * nz);
      const least = triangle < rebuiltTriangles && size > JUDGED_AREA * voxel * voxel ? EDGE_ON_COSINE * size * Math.hypot(...direction) : 0;
      if (!(along > least)) inverted.add(triangle);
    }
    source[count++] = triangle;
    if (triangle < rebuiltTriangles) rebuilt = count;
  }

  const { ids, vertexCount } = weldVertices(rounded.subarray(0, count * 9), count);
  const sides = count * 3;
  const nextSide = (side: number) => (side % 3 === 2 ? side - 2 : side + 1);
  // Sides from equal points, chained: each side finds the one that runs back along it.
  const first = new Int32Array(vertexCount).fill(-1);
  const chain = new Int32Array(sides);
  for (let side = 0; side < sides; side++) {
    chain[side] = first[ids[side]];
    first[ids[side]] = side;
  }
  const back = new Int32Array(sides).fill(-1);
  const pointOf = (side: number) => triangles[source[Math.floor(side / 3)] * 3 + (side % 3)];
  for (let side = 0; side < sides; side++) {
    if (back[side] >= 0) continue;
    const from = ids[side], to = ids[nextSide(side)];
    let forward = 0, backward = 0, twin = -1;
    for (let other = first[from]; other >= 0; other = chain[other]) if (ids[nextSide(other)] === to) forward++;
    for (let other = first[to]; other >= 0; other = chain[other]) {
      if (ids[nextSide(other)] === from) { backward++; twin = other; }
    }
    if (forward === 1 && backward === 1) {
      back[side] = twin;
      back[twin] = side;
    } else if (side < rebuilt * 3 && !(isShared(pointOf(side)) && isShared(pointOf(nextSide(side))))) {
      // The outer rim of the kept triangles is open by nature; only rebuilt ones are judged.
      open.add(source[Math.floor(side / 3)]);
    }
  }
  // Going round a point from one of its triangles has to reach them all.
  const checked = new Uint8Array(vertexCount);
  for (let side = 0; side < rebuilt * 3; side++) {
    const vertex = ids[side];
    if (checked[vertex] || isShared(pointOf(side))) continue;
    checked[vertex] = 1;
    let around = 0;
    for (let other = first[vertex]; other >= 0; other = chain[other]) around++;
    let walked = 0;
    let at = side;
    do {
      walked++;
      const twin = back[at];
      at = twin < 0 ? -1 : nextSide(twin);
    } while (at >= 0 && at !== side && walked <= around);
    if (at === side && walked === around) continue;
    for (let other = first[vertex]; other >= 0; other = chain[other]) {
      const triangle = Math.floor(other / 3);
      if (triangle < rebuilt) open.add(source[triangle]);
    }
  }
  return { open, inverted };
}
