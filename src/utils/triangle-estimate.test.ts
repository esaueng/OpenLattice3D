import { describe, expect, it } from 'vitest';
import { buildAnalyticLattice, buildSurfaceHexLattice } from '../geometry/lattice';
import { marchingCubesRectangular } from '../geometry/marching-cubes';
import { layoutPerforations, perforationGeometry } from '../geometry/perforation';
import { SAMPLE_SHAPE_DIMENSIONS, sampleShapeBounds, sampleShapeObjectSdf } from '../geometry/sample-shapes';
import { DEFAULT_PARAMS, type LatticeParams, type SampleShape } from '../types/project';
import { generateShapeSurfaceSamples } from '../workers/surface-sampling';
import { surfaceSampleTargetCount } from '../workers/surface-sampling-limits';
import { modelExtents } from './model-summary';
import { estimateRunTriangles } from './triangle-estimate';

const RADIUS = 25;
const GRID = 72;
const { cube, cylinder, torus, capsule } = SAMPLE_SHAPE_DIMENSIONS;
const SAMPLING = {
  radius: RADIUS, halfSize: cube.halfSize, cylRadius: cylinder.radius, cylHalfHeight: cylinder.halfHeight,
  torusMajor: torus.majorRadius, torusTube: torus.tubeRadius, capRadius: capsule.radius, capHalfHeight: capsule.halfHeight,
};
const perforated: Partial<LatticeParams> = { variant: 'implicit_conformal', surfaceOnly: true, surfaceDepth: 2.5, cellSize: 7.5, strutDiameter: 1.8 };

function extractedTriangles(shape: SampleShape, params: LatticeParams): number {
  const object = sampleShapeObjectSdf(shape, RADIUS);
  const bounds = sampleShapeBounds(shape, RADIUS, params.cellSize / 2);
  if (params.variant !== 'implicit_conformal') {
    return marchingCubesRectangular(buildAnalyticLattice(object, params, bounds), bounds, [GRID, GRID, GRID]).triCount;
  }
  const count = surfaceSampleTargetCount(4 * Math.PI * RADIUS ** 2, params.cellSize);
  const samples = generateShapeSurfaceSamples(shape, SAMPLING, count, params.cellSize * 0.75, 11);
  const holes = layoutPerforations(samples, object, perforationGeometry(params));
  return marchingCubesRectangular(buildSurfaceHexLattice(object, params, holes), bounds, [GRID, GRID, GRID]).triCount;
}

describe('estimateRunTriangles', () => {
  it.each<[string, SampleShape, Partial<LatticeParams>]>([
    ['the defaults', 'sphere', {}],
    ['small cells', 'sphere', { cellSize: 5 }],
    ['a thin ring', 'torus', {}],
    ['a thick skin', 'cube', { shellThickness: 10, cellSize: 5 }],
    ['a skin that leaves no core', 'torus', { shellThickness: 10 }],
    ['struts', 'cylinder', { latticeType: 'octet' }],
    ['no skin', 'cube', { latticeType: 'schwarzD', noShell: true }],
    ['a hollow band', 'sphere', { surfaceOnly: true, surfaceDepth: 3 }],
    ['a hexagon band', 'sphere', { ...perforated, latticeType: 'hexagon' }],
    ['a triangle band', 'sphere', { ...perforated, latticeType: 'triangle' }],
  ])('is within 40%% of the extracted mesh: %s', (_name, shape, changes) => {
    const params = { ...DEFAULT_PARAMS, ...changes };
    const ratio = estimateRunTriangles(params, modelExtents(null, shape, RADIUS), GRID) / extractedTriangles(shape, params);
    expect(ratio).toBeGreaterThan(1 / 1.4);
    expect(ratio).toBeLessThan(1.4);
  });

  it('falls back to the grid alone without a part', () => {
    expect(estimateRunTriangles(DEFAULT_PARAMS, null, 100)).toBe(440_000);
  });
});
