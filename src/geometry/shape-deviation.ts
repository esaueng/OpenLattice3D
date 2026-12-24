// Outer deviation against an analytic object SDF (the built-in sample shapes).
import type { MarchingCubesResult } from './marching-cubes';
import type { ObjectSdf } from './sample-shapes';
import type { SurfaceShortfall } from './surface-shortfall';

export interface OuterDeviationMeasurement {
  passed: boolean;
  /** Largest sampled distance (mm) by which the result surface lies outside the object. */
  maxDeviation: number;
  /** Triangle samples with a finite object distance; 0 means the check could not be measured. */
  sampled: number;
  /** Largest sampled distance (mm) by which the result falls short of the object's faces; absent when not measured. */
  maxShortfall?: number;
  /** The same at sharp edges and corners. Reported, but not part of `passed`. */
  maxEdgeShortfall?: number;
}

/**
 * Add the inward half of the check. Faces must stay within `tolerance` in both
 * directions. Sharp edges are rounded by voxel sampling at any resolution, so
 * they are measured and warned about (`deviationWarnings`) instead of failing.
 */
export function withShortfall(
  outward: OuterDeviationMeasurement,
  shortfall: SurfaceShortfall,
  tolerance: number,
): OuterDeviationMeasurement {
  if (outward.sampled === 0 || shortfall.sampled === 0) return outward;
  return {
    ...outward,
    maxShortfall: shortfall.maxShortfall,
    maxEdgeShortfall: shortfall.maxEdgeShortfall,
    passed: outward.passed && (shortfall.maxShortfall ?? 0) <= tolerance,
  };
}

/** Default triangle sample budget, shared with the sphere and reference-mesh checks. */
export const OUTER_DEVIATION_SAMPLE_COUNT = 2000;

/**
 * Measure how far the generated surface pokes outside the object it was cut
 * from, using the object's analytic SDF.
 *
 * This generalises `checkSphereDeviation` to any shape. Which result triangles
 * count as "outer" is decided by the field itself: a triangle centroid with a
 * positive object distance lies outside the envelope and its distance is the
 * deviation; centroids on or inside the surface (the outer skin and every
 * interior lattice wall) contribute zero. That makes the check meaningful for
 * every variant, including open-exterior lattices that have no continuous skin.
 *
 * Only outward deviation is measured here. Material that stops short of the
 * surface is measured from the object's side by `measureSurfaceShortfall`, and
 * `withShortfall` combines the two.
 *
 * With no usable samples (empty mesh, non-finite field values) the result is
 * reported as unmeasured (`sampled: 0`) and fails, never as a 0 mm pass.
 */
export function checkAnalyticOuterDeviation(
  result: MarchingCubesResult,
  objectSdf: ObjectSdf,
  tolerance: number,
  sampleCount: number = OUTER_DEVIATION_SAMPLE_COUNT,
): OuterDeviationMeasurement {
  const { positions, triCount } = result;
  const available = Math.min(triCount, Math.floor(positions.length / 9));
  if (available <= 0) return { passed: false, maxDeviation: 0, sampled: 0 };
  const step = Math.max(1, Math.floor(available / Math.max(1, sampleCount)));

  let maxDeviation = 0;
  let sampled = 0;
  for (let i = 0; i < available; i += step) {
    const o = i * 9;
    const cx = (positions[o] + positions[o + 3] + positions[o + 6]) / 3;
    const cy = (positions[o + 1] + positions[o + 4] + positions[o + 7]) / 3;
    const cz = (positions[o + 2] + positions[o + 5] + positions[o + 8]) / 3;
    const distance = objectSdf(cx, cy, cz);
    if (!Number.isFinite(distance)) continue;
    sampled++;
    if (distance > maxDeviation) maxDeviation = distance;
  }

  if (sampled === 0) return { passed: false, maxDeviation: 0, sampled: 0 };
  return { passed: maxDeviation <= tolerance, maxDeviation, sampled };
}
