import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../types/project';
import { modelExtents } from '../utils/model-summary';
import { clampToRange, draftRange, noFinerThan, planDraft, resolutionForTime, thinnestSetFeatureMm } from './draft-plan';

const sphere = modelExtents(null, 'sphere', 25);

describe('draft resolution', () => {
  it('keeps the thinnest wall or skin together', () => {
    const range = draftRange(DEFAULT_PARAMS, sphere)!;
    // 58 mm sampled, 1 mm walls: at least 1.35 samples across a wall, at most 3.
    expect(range).toEqual({ min: 79, max: 174 });
    expect(draftRange({ ...DEFAULT_PARAMS, wallThickness: 3, shellThickness: 3 }, sphere)!.min).toBe(48);
    expect(thinnestSetFeatureMm({ ...DEFAULT_PARAMS, shellThickness: 0.6 })).toBe(0.6);
    expect(thinnestSetFeatureMm({ ...DEFAULT_PARAMS, shellThickness: 0.6, noShell: true })).toBe(1);
    expect(thinnestSetFeatureMm({ ...DEFAULT_PARAMS, latticeType: 'bcc', strutDiameter: 0.7 })).toBe(0.7);
  });

  it('gives up on walls no draft could show', () => {
    expect(draftRange({ ...DEFAULT_PARAMS, wallThickness: 0.2 }, sphere)).toBeNull();
  });

  it('is never finer than the full run, nor so coarse that walls break up', () => {
    expect(noFinerThan({ min: 79, max: 174 }, 120)).toEqual({ min: 79, max: 120 });
    expect(noFinerThan({ min: 79, max: 174 }, 240)).toEqual({ min: 79, max: 174 });
    expect(noFinerThan({ min: 79, max: 174 }, 48)).toEqual({ min: 79, max: 79 });
  });

  it('removes thin features only on the grid of the full run, and says when it cannot', () => {
    const plan = (thinSectionFilter: number, exportResolution: number) => (
      planDraft({ ...DEFAULT_PARAMS, thinSectionFilter, exportResolution }, sphere)!
    );
    // 58 mm sampled on 120 voxels: 0.48 mm detail.
    expect(plan(2, 4)).toMatchObject({ params: { thinSectionFilter: 2 }, range: { min: 120, max: 120 }, keepsThinFeatures: false });
    // Too coarse for the full run as well, which skips the removal.
    expect(plan(0.8, 4)).toMatchObject({ params: { thinSectionFilter: 0 }, range: { min: 79, max: 174 }, keepsThinFeatures: false });
    // The full run removes them on a grid too fine for a draft.
    expect(plan(0.8, 10)).toMatchObject({ params: { thinSectionFilter: 0 }, range: { min: 79, max: 174 }, keepsThinFeatures: true });
    expect(planDraft(DEFAULT_PARAMS, sphere)?.params).toBe(DEFAULT_PARAMS);
    expect(planDraft({ ...DEFAULT_PARAMS, wallThickness: 0.2 }, sphere)).toBeNull();
  });

  it('follows the time a run took, one careful step at a time', () => {
    // Eight times the time allows twice the resolution.
    expect(resolutionForTime({ resolution: 80, elapsedMs: 50 }, 400)).toBeCloseTo(160);
    expect(resolutionForTime({ resolution: 80, elapsedMs: 400 }, 400)).toBe(80);
    expect(resolutionForTime({ resolution: 80, elapsedMs: 0 }, 400)).toBeCloseTo(176);
    expect(resolutionForTime({ resolution: 80, elapsedMs: 60_000 }, 100)).toBeCloseTo(44);
    expect(clampToRange(300, { min: 60, max: 180 })).toBe(180);
    expect(clampToRange(20, { min: 60, max: 180 })).toBe(60);
  });
});
