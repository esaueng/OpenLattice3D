import { describe, expect, it } from 'vitest';
import { gridForResolutionLevel } from '../geometry/generation-limits';
import { DEFAULT_PARAMS, type LatticeParams } from '../types/project';
import { estimateGenerationTimings, formatDuration, secondsLeft } from './generation-estimate';

const band: Partial<LatticeParams> = { surfaceOnly: true, variant: 'implicit_conformal' };
const removal: Partial<LatticeParams> = { thinSectionFilter: 0.8 };
const SPHERE = 58;
const TORUS = 92;
const CUBE = 48;

/**
 * Seconds from pressing Generate to the verdict on the machine described in
 * docs/performance/wasm-kernel.md: detail level, sampled span in mm,
 * triangles of the imported mesh (null for a sample part), settings.
 */
const MEASURED: [string, number, number, number, number | null, Partial<LatticeParams>][] = [
  ['sphere, gyroid', 0.15, 1, SPHERE, null, {}],
  ['sphere, gyroid', 0.44, 4, SPHERE, null, {}],
  ['sphere, gyroid', 0.77, 6, SPHERE, null, {}],
  ['sphere, diamond', 0.50, 6, SPHERE, null, { latticeType: 'diamond' }],
  ['sphere, spinodal', 0.90, 6, SPHERE, null, { latticeType: 'spinodal' }],
  ['sphere, voronoi', 0.62, 6, SPHERE, null, { latticeType: 'voronoi' }],
  ['sphere, gyroid', 1.32, 8, SPHERE, null, {}],
  ['sphere, gyroid', 2.04, 10, SPHERE, null, {}],
  ['sphere, gyroid', 2.48, 12, SPHERE, null, {}],
  ['cube, gyroid', 0.99, 6, CUBE, 12, {}],
  ['torus, gyroid', 0.50, 4, TORUS, 1_920, {}],
  ['torus, gyroid', 0.89, 4, TORUS, 57_600, {}],
  ['torus, gyroid', 1.76, 8, TORUS, 57_600, {}],
  ['torus, gyroid', 1.07, 4, TORUS, 230_400, {}],
  ['torus, gyroid', 1.78, 4, TORUS, 800_000, {}],
  ['sphere, removal too fine for the grid', 0.44, 4, SPHERE, null, removal],
  ['torus, removal too fine for the grid', 1.82, 8, TORUS, 57_600, removal],
  ['sphere, removal', 1.56, 6, SPHERE, null, removal],
  ['sphere, removal', 2.96, 8, SPHERE, null, removal],
  ['sphere, removal', 4.73, 10, SPHERE, null, removal],
  ['sphere, hexagon band', 1.10, 4, SPHERE, null, { ...band, latticeType: 'hexagon' }],
  ['sphere, triangle band', 0.68, 4, SPHERE, null, { ...band, latticeType: 'triangle' }],
  ['sphere, hexagon band', 4.79, 8, SPHERE, null, { ...band, latticeType: 'hexagon' }],
  ['cube, hexagon band', 2.00, 4, CUBE, 12, { ...band, latticeType: 'hexagon' }],
  ['torus, hexagon band', 1.21, 2, TORUS, 1_920, { ...band, latticeType: 'hexagon' }],
  ['torus, hexagon band', 3.63, 2, TORUS, 57_600, { ...band, latticeType: 'hexagon' }],
  ['torus, hexagon band', 7.47, 3, TORUS, 57_600, { ...band, latticeType: 'hexagon' }],
  ['torus, hexagon band', 12.88, 4, TORUS, 57_600, { ...band, latticeType: 'hexagon' }],
  ['torus, triangle band', 3.56, 2, TORUS, 57_600, { ...band, latticeType: 'triangle' }],
  ['torus, hexagon band', 6.56, 2, TORUS, 230_400, { ...band, latticeType: 'hexagon' }],
];

describe('estimateGenerationTimings', () => {
  it.each(MEASURED)('%s: near the measured %f s at level %i', (_name, seconds, level, span, meshTriangles, changes) => {
    const grid = gridForResolutionLevel(level);
    const { generationSeconds, totalSeconds } = estimateGenerationTimings({
      params: { ...DEFAULT_PARAMS, ...changes }, grid, voxelMm: span / grid, meshTriangles,
    });
    // A third off either way, or half a second, which whole seconds hide.
    const tolerance = Math.max(0.5, seconds / 3);
    expect(Math.abs(totalSeconds - seconds)).toBeLessThanOrEqual(tolerance);
    expect(generationSeconds).toBeLessThan(totalSeconds);
  });
});

describe('secondsLeft', () => {
  it('extends the pace of the step so far', () => {
    expect(secondsLeft(0.3, 0.1)).toBeCloseTo(2.7);
    expect(secondsLeft(3, 1)).toBeNull();
    expect(secondsLeft(0.01, 0)).toBeNull();
  });
});

describe('formatDuration', () => {
  it('never promises nothing', () => {
    expect([0, 0.2, 1.4, 89, 150, 7_200].map(formatDuration)).toEqual(['1 s', '1 s', '1 s', '89 s', '3 min', '2.0 h']);
  });
});
