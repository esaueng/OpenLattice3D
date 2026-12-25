// How finely to sample a live draft: fine enough that walls hold together, no
// finer than helps, and as fine as this computer manages in the time allowed.
import { isPerforatedBand, perforationGeometry } from '../geometry/perforation';
import type { LatticeParams } from '../types/project';
import type { ModelExtents } from '../utils/model-summary';
import { gridForResolution, resolvedFeature, sampledSpanMm } from '../utils/preflight';

/** Voxels across the thinnest feature below which it breaks up in a draft. */
const MINIMUM_VOXELS_PER_FEATURE = 1.35;
/** More than this adds triangles without a visible difference. */
const AMPLE_VOXELS_PER_FEATURE = 3;
const COARSEST_DRAFT = 48;
const FINEST_DRAFT = 200;

/** What a draft may take while a slider moves, and once the settings rest. */
export const LIVE_DRAFT_MS = 110;
export const SETTLED_DRAFT_MS = 450;
/** Resolution of the first draft on an unknown computer. */
export const FIRST_DRAFT_RESOLUTION = 88;

export interface DraftRange {
  min: number;
  max: number;
}

/** Thinnest feature these settings ask for, in mm. */
export function thinnestSetFeatureMm(params: LatticeParams): number {
  const lattice = isPerforatedBand(params) ? perforationGeometry(params).wall : resolvedFeature(params).sizeMm;
  const skin = !params.noShell && !params.surfaceOnly ? params.shellThickness : Infinity;
  return Math.min(lattice, skin);
}

/** Resolutions a draft may use, or null when no draft could show walls this thin. */
export function draftRange(params: LatticeParams, extents: ModelExtents | null): DraftRange | null {
  const voxelsPerFeature = sampledSpanMm(params, extents) / thinnestSetFeatureMm(params);
  const min = Math.max(COARSEST_DRAFT, Math.ceil(voxelsPerFeature * MINIMUM_VOXELS_PER_FEATURE));
  if (min > FINEST_DRAFT) return null;
  return { min, max: Math.max(min, Math.min(FINEST_DRAFT, Math.ceil(voxelsPerFeature * AMPLE_VOXELS_PER_FEATURE))) };
}

export interface DraftPlan {
  params: LatticeParams;
  range: DraftRange;
  /** The full run will remove thin features that this draft still shows. */
  keepsThinFeatures: boolean;
}

/**
 * What to run for a draft of these settings, or null when none could show them.
 * What a removal of thin features leaves depends on the grid too much for a
 * coarser one to predict, so it is drafted on the full run's own grid or left out.
 */
export function planDraft(params: LatticeParams, extents: ModelExtents | null): DraftPlan | null {
  const grid = gridForResolution(params.exportResolution);
  // The worker skips the removal on a coarser grid than this.
  const removes = params.thinSectionFilter > 0 && sampledSpanMm(params, extents) / grid <= params.thinSectionFilter / 2;
  if (removes && grid <= FINEST_DRAFT) return { params, range: { min: grid, max: grid }, keepsThinFeatures: false };
  const range = draftRange(params, extents);
  return range && {
    params: params.thinSectionFilter > 0 ? { ...params, thinSectionFilter: 0 } : params,
    range,
    keepsThinFeatures: removes,
  };
}

/** A draft must not promise more than the full run will deliver, but it always holds its walls together. */
export function noFinerThan(range: DraftRange, resolution: number): DraftRange {
  return { min: range.min, max: Math.max(range.min, Math.min(range.max, resolution)) };
}

export function clampToRange(resolution: number, range: DraftRange): number {
  return Math.min(range.max, Math.max(range.min, Math.round(resolution)));
}

/**
 * The resolution expected to take `targetMs`, from one measured run. Work grows
 * with the cube of the resolution; a single step is limited because a run also
 * has fixed costs, and one slow run may be another program's doing.
 */
export function resolutionForTime(measured: { resolution: number; elapsedMs: number }, targetMs: number): number {
  const factor = Math.cbrt(targetMs / Math.max(1, measured.elapsedMs));
  return measured.resolution * Math.min(2.2, Math.max(0.55, factor));
}
