// How many triangles a run will come to, from the surface it has to cover.
import { estimatedGenerationTriangles } from '../geometry/generation-limits';
import { isPerforatedBand } from '../geometry/perforation';
import type { LatticeParams, LatticeType } from '../types/project';
import { effectiveCellSizes, type ModelExtents } from './model-summary';

// Fitted to 240 marching-cubes runs: the five sample parts, every lattice type,
// the three skins, cells of 5 to 10 mm, walls of 0.8 to 1.4 mm and bands of 2.5
// to 8 mm. Nine in ten runs come within about 27% of the estimate, the worst
// within 1.6 times. All are triangles per voxel face of the part's outer surface.
const SOLID_SKIN = 3.3;
const OPEN_SKIN = 2.7;
const BAND_SKIN = 1.5;
/** Outer and inner face of a perforated band, less its holes, plus their walls. */
const PERFORATED_BAND = 6;

/** Added per cell (sheets), or per strut width over cell² (struts), of lattice depth. */
const LATTICE: Record<LatticeType, number> = {
  gyroid: 14.7, schwarzP: 11.3, schwarzD: 17.3, neovius: 11.3, iwp: 14.8, spinodal: 10.5,
  voronoi: 7.7, hexagon: 5.6, triangle: 7.9,
  bcc: 43, octet: 69.7, diamond: 33,
};
const STRUTS: ReadonlySet<LatticeType> = new Set(['bcc', 'octet', 'diamond']);

/**
 * Approximate triangles of a run at `grid` cells per axis. Only informs: the
 * limits in generation-limits.ts keep their own estimate, which does not
 * depend on the settings. The part's surface is taken as its bounding box's,
 * scaled by the share of the box the part fills, which is close for compact
 * parts and low for hollow or finely ribbed ones.
 */
export function estimateRunTriangles(params: LatticeParams, extents: ModelExtents | null, grid: number): number {
  if (!extents) return estimatedGenerationTriangles(grid);
  const [a, b, c] = extents.size;
  const box = a * b * c;
  const boxArea = 2 * (a * b + b * c + a * c);
  const volume = extents.volumeMm3 ?? box;
  if (!(box > 0) || !(volume > 0)) return estimatedGenerationTriangles(grid);
  const area = boxArea * volume / box;
  // The grid has as many cells along every axis, however long that axis is.
  const voxelFace = Math.cbrt(extents.size.reduce((product, size) => product * (size + params.cellSize) / grid, 1)) ** 2;
  return Math.round(area / voxelFace * trianglesPerFace(params, volume / area));
}

function trianglesPerFace(params: LatticeParams, meanDepth: number): number {
  if (isPerforatedBand(params)) return PERFORATED_BAND;
  const { latticeType, strutDiameter, surfaceOnly, surfaceDepth, noShell } = params;
  const skin = surfaceOnly ? BAND_SKIN : noShell ? OPEN_SKIN : SOLID_SKIN;
  const depth = surfaceOnly ? Math.min(surfaceDepth, meanDepth) : meanDepth;
  const cell = effectiveCellSizes(params.cellSize, params.cellScale).volumeEquivalent;
  return skin + LATTICE[latticeType] * depth * (STRUTS.has(latticeType) ? strutDiameter / cell ** 2 : 1 / cell);
}
