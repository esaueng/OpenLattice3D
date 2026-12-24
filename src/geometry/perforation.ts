// Perforated surface bands (hexagon and triangle lattices in surface-band
// mode): which parameters select one, the hole geometry they ask for, and the
// hole layout that keeps the requested wall between neighbouring holes.
import type { GenerationVariant, LatticeParams } from '../types/project';
import type { SurfaceHexSample } from './lattice';
import { normalize, type Vec3 } from './vec3';

/**
 * Whether these parameters produce a perforated band: holes cut along the
 * local surface normal through a band under the surface. The other skin modes
 * (solid skin, open lattice) fill the part with the same type's prism lattice.
 */
export function isPerforatedBand(
  params: Pick<LatticeParams, 'variant' | 'latticeType' | 'surfaceOnly'>,
): boolean {
  return params.variant === 'implicit_conformal' && params.surfaceOnly && isPolygonType(params.latticeType);
}

function isPolygonType(type: LatticeParams['latticeType']): boolean {
  return type === 'hexagon' || type === 'triangle';
}

/**
 * The layout actually generated. Choosing hexagon or triangle stores the
 * conformal variant for the perforated band; that layout has no meaning once
 * the band is switched off, because prisms that follow the nearest face tear
 * apart where faces meet inside the part. The other skin modes therefore use
 * the shell-and-core layout, whose prisms run straight through.
 */
export function effectiveVariant(
  params: Pick<LatticeParams, 'variant' | 'latticeType' | 'surfaceOnly'>,
): GenerationVariant {
  return isPolygonType(params.latticeType) && !params.surfaceOnly ? 'shell_core' : params.variant;
}

export interface PerforationGeometry {
  /** Depth of the band below the surface (mm). */
  bandDepth: number;
  /** Solid material kept between neighbouring holes (mm). */
  wall: number;
  sides: 3 | 6;
  /** Inradius of a full-size hole (mm); samples scale it down with `holeScale`. */
  inRadius: number;
  /** Radius of the circle around a full-size hole (mm). */
  circumRadius: number;
}

export function perforationGeometry(
  params: Pick<LatticeParams, 'latticeType' | 'cellSize' | 'strutDiameter' | 'surfaceDepth'>,
): PerforationGeometry {
  const { latticeType, cellSize, strutDiameter, surfaceDepth } = params;
  const sides = latticeType === 'triangle' ? 3 : 6;
  const wall = Math.max(strutDiameter, cellSize * 0.05);
  const inRadius = Math.max(0.1, (cellSize - wall) * (sides === 3 ? 0.34 : 0.5));
  return {
    bandDepth: Math.max(0.1, surfaceDepth),
    wall,
    sides,
    inRadius,
    circumRadius: inRadius / Math.cos(Math.PI / sides),
  };
}

/** Holes below this fraction of full size are left out instead of shrunk further. */
const MIN_HOLE_SCALE = 0.35;
/** Sizes tried when a hole sits close to another face of the part. */
const EDGE_FIT_STEPS = 6;
const EDGE_PROBES = 8;
/** Shortest step along a probe, as a fraction of its length; slots narrower than this may be missed. */
const PROBE_STEPS = 64;

/** Smallest distance between two segments given as start, unit direction and shared length. */
function segmentDistance(p: Vec3, u: Vec3, q: Vec3, v: Vec3, length: number): number {
  const wx = p[0] - q[0], wy = p[1] - q[1], wz = p[2] - q[2];
  const b = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const d = u[0] * wx + u[1] * wy + u[2] * wz;
  const e = v[0] * wx + v[1] * wy + v[2] * wz;
  const clamp = (value: number) => Math.max(0, Math.min(length, value));
  const denominator = 1 - b * b;
  let s = denominator > 1e-9 ? clamp((b * e - d) / denominator) : 0;
  const t = clamp(b * s + e);
  s = clamp(b * t - d);
  return Math.hypot(
    wx + s * u[0] - t * v[0],
    wy + s * u[1] - t * v[1],
    wz + s * u[2] - t * v[2],
  );
}

/** Largest hole scale whose surrounding wall stays inside the part, or 0 when none does. */
function edgeLimitedScale(
  sample: SurfaceHexSample,
  inward: Vec3,
  objectSdf: (x: number, y: number, z: number) => number,
  geometry: PerforationGeometry,
): number {
  const reference: Vec3 = Math.abs(inward[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const tangent = normalize([
    reference[1] * inward[2] - reference[2] * inward[1],
    reference[2] * inward[0] - reference[0] * inward[2],
    reference[0] * inward[1] - reference[1] * inward[0],
  ]);
  const bitangent: Vec3 = [
    inward[1] * tangent[2] - inward[2] * tangent[1],
    inward[2] * tangent[0] - inward[0] * tangent[2],
    inward[0] * tangent[1] - inward[1] * tangent[0],
  ];
  // Probe slightly below the surface so convex curvature alone does not read
  // as an edge.
  const depth = Math.min(geometry.bandDepth, geometry.wall) * 0.5;
  const sdfBelow = (a: number, b: number, d: number) => objectSdf(
    sample.pos[0] + inward[0] * d + tangent[0] * a + bitangent[0] * b,
    sample.pos[1] + inward[1] * d + tangent[1] * a + bitangent[1] * b,
    sample.pos[2] + inward[2] * d + tangent[2] * a + bitangent[2] * b,
  );
  const fullReach = geometry.circumRadius + geometry.wall;
  const shortestStep = fullReach / PROBE_STEPS;
  // Under a thin wall that depth lies near or beyond the far side, so there the
  // probe follows the wall: it accepts material anywhere on the way down.
  const thinWall = sdfBelow(0, 0, depth) > -0.5 * depth;
  let level = depth;
  /** Distance from the material's faces where the probe last settled in a thin wall. */
  let settled = Infinity;
  /** How deep inside material the probe is beside the hole axis; 0 where there is none. */
  const materialAt = (a: number, b: number): number => {
    const inside = -sdfBelow(a, b, level);
    // A thin wall is searched again only where it has drifted away from the probe.
    if (!thinWall || inside > 0.5 * settled) return Math.max(0, inside);
    for (let d = 0; d <= depth;) {
      const outside = sdfBelow(a, b, d);
      if (outside < 0) {
        // Settle near the middle of the wall, where the next steps are longest.
        level = d;
        settled = -outside;
        for (let next = d + settled; next <= depth; next += settled) {
          const deeper = -sdfBelow(a, b, next);
          if (deeper <= settled) break;
          settled = deeper;
          level = next;
        }
        return settled;
      }
      // The surface is at least this far away, so nothing is stepped over.
      d += Math.max(outside, depth / PROBE_STEPS);
    }
    return 0;
  };
  // Material has to run without a break from the axis to the far side of the
  // wall around the hole: what lies beyond a slot does not count.
  let clear = fullReach;
  for (let probe = 0; probe < EDGE_PROBES; probe++) {
    const angle = (2 * Math.PI * probe) / EDGE_PROBES;
    const c = Math.cos(angle), s = Math.sin(angle);
    // Every probe starts from the hole axis.
    level = depth;
    settled = Infinity;
    let solid = 0;
    for (let r = 0; solid < clear;) {
      const inside = materialAt(c * r, s * r);
      if (inside === 0) break;
      solid = r + inside;
      r += Math.max(inside, shortestStep);
    }
    clear = Math.min(clear, solid);
  }
  for (let step = 0; step < EDGE_FIT_STEPS; step++) {
    const scale = 1 - (1 - MIN_HOLE_SCALE) * (step / (EDGE_FIT_STEPS - 1));
    if (geometry.circumRadius * scale + geometry.wall <= clear) return scale;
  }
  return 0;
}

/**
 * Choose and size the holes of a perforated band so that at least
 * `geometry.wall` of material stays between any two holes and between a hole
 * and the part's other faces.
 *
 * Holes follow the surface normal, so on convex parts they converge with depth
 * and across an edge they can cross. Spacing is therefore measured between the
 * hole axes over the whole band depth, not between the surface points. Each
 * hole is treated as its circumscribed circle, which is exact at the polygon's
 * corners and conservative elsewhere. Samples whose hole would fall below
 * `MIN_HOLE_SCALE` are dropped, leaving solid material there.
 *
 * Deterministic: the result depends only on the samples and their order.
 */
export function layoutPerforations(
  samples: readonly SurfaceHexSample[],
  objectSdf: (x: number, y: number, z: number) => number,
  geometry: PerforationGeometry,
): SurfaceHexSample[] {
  const { bandDepth, wall, circumRadius } = geometry;
  const minimumRadius = circumRadius * MIN_HOLE_SCALE;
  // Axes farther apart than this at the surface cannot come within reach of each other.
  const cell = 2 * circumRadius + wall + 2 * bandDepth;
  const cellOf = (value: number) => Math.floor(value / cell);
  const buckets = new Map<string, number[]>();
  const kept: SurfaceHexSample[] = [];
  const inwards: Vec3[] = [];
  const limits: number[] = [];
  const neighbours: { index: number; distance: number }[][] = [];

  for (const sample of samples) {
    const normal = normalize(sample.normal);
    const inward: Vec3 = [-normal[0], -normal[1], -normal[2]];
    const cx = cellOf(sample.pos[0]), cy = cellOf(sample.pos[1]), cz = cellOf(sample.pos[2]);
    const near: { index: number; distance: number }[] = [];
    let clear = true;
    for (let dx = -1; dx <= 1 && clear; dx++) {
      for (let dy = -1; dy <= 1 && clear; dy++) {
        for (let dz = -1; dz <= 1 && clear; dz++) {
          for (const index of buckets.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
            const distance = segmentDistance(sample.pos, inward, kept[index].pos, inwards[index], bandDepth);
            if (distance < 2 * minimumRadius + wall) { clear = false; break; }
            if (distance < 2 * circumRadius + wall) near.push({ index, distance });
          }
        }
      }
    }
    if (!clear) continue;
    const scale = edgeLimitedScale(sample, inward, objectSdf, geometry);
    if (scale === 0) continue;

    const index = kept.length;
    kept.push({ pos: sample.pos, normal: sample.normal });
    inwards.push(inward);
    limits.push(circumRadius * scale);
    neighbours.push(near);
    for (const other of near) neighbours[other.index].push({ index, distance: other.distance });
    const key = `${cx},${cy},${cz}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(index);
    else buckets.set(key, [index]);
  }

  // Share each gap evenly first, then let holes take what smaller neighbours leave.
  const radii = kept.map((_, index) => neighbours[index].reduce(
    (radius, other) => Math.min(radius, (other.distance - wall) / 2),
    limits[index],
  ));
  for (let index = 0; index < kept.length; index++) {
    radii[index] = neighbours[index].reduce(
      (radius, other) => Math.min(radius, other.distance - wall - radii[other.index]),
      limits[index],
    );
    kept[index].holeScale = radii[index] / circumRadius;
  }
  return kept;
}
