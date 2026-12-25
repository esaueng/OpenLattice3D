import { estimatedGenerationTriangles } from '../geometry/generation-limits';
import { isPerforatedBand } from '../geometry/perforation';
import type { LatticeParams } from '../types/project';

// Seconds on a 6-core desktop with the WebAssembly kernel, fitted to the runs
// in generation-estimate.test.ts. Slower computers take proportionally longer.
const FIXED = 0.15;
/** Extracting, welding and above all checking the lattice. */
const PER_OUTPUT_TRIANGLE = 0.6e-6;
/** Reading an imported mesh and measuring the lattice against it. */
const PER_IMPORTED_TRIANGLE = 1.5e-6;
/** Removing thin features: a distance transform of the whole grid on one core. */
const REMOVAL_PER_VOXEL = 0.18e-6;
/** Perforated bands are sampled on one core, without the kernel. */
const SAMPLE_BAND_PER_VOXEL = 0.4e-6;
const IMPORTED_BAND_PER_VOXEL = 1.1e-6;
/** The search for the nearest face grows with the detail of an imported mesh. */
const IMPORTED_BAND_PER_VOXEL_AND_ROOT_TRIANGLE = 0.028e-6;
/** A band has about half the surface of a filled part. */
const BAND_TRIANGLE_SHARE = 0.5;

export interface GenerationRun {
  params: Pick<LatticeParams, 'thinSectionFilter' | 'variant' | 'latticeType' | 'surfaceOnly'>;
  /** Grid cells per axis, and the size of one. */
  grid: number;
  voxelMm: number;
  /** Triangles of the imported mesh, or null for a sample part. */
  meshTriangles: number | null;
}

export interface GenerationEstimate {
  /** Until the lattice is on the screen. */
  generationSeconds: number;
  /** Until its checks are done, too. */
  totalSeconds: number;
}

export function estimateGenerationTimings({ params, grid, voxelMm, meshTriangles }: GenerationRun): GenerationEstimate {
  const voxels = grid ** 3;
  let generationSeconds = FIXED;
  let outputTriangles = estimatedGenerationTriangles(grid);
  if (isPerforatedBand(params)) {
    outputTriangles *= BAND_TRIANGLE_SHARE;
    generationSeconds += voxels * (meshTriangles === null
      ? SAMPLE_BAND_PER_VOXEL
      : IMPORTED_BAND_PER_VOXEL + IMPORTED_BAND_PER_VOXEL_AND_ROOT_TRIANGLE * Math.sqrt(meshTriangles));
  }
  // The worker skips the removal on a coarser grid than this.
  if (params.thinSectionFilter > 0 && voxelMm <= params.thinSectionFilter / 2) generationSeconds += voxels * REMOVAL_PER_VOXEL;
  return {
    generationSeconds,
    totalSeconds: generationSeconds
      + outputTriangles * PER_OUTPUT_TRIANGLE
      + (meshTriangles ?? 0) * PER_IMPORTED_TRIANGLE,
  };
}

/** Seconds left of one step at an even pace, or null when it is done or too little is to tell. */
export function secondsLeft(elapsedSeconds: number, fraction: number): number | null {
  return fraction > 0.02 && fraction < 1 ? elapsedSeconds * (1 - fraction) / fraction : null;
}

/** Whole seconds, at least one: an estimate is no better than that. */
export function formatDuration(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}
