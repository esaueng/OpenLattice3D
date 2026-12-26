// How many triangles a run will come to, from the surface it has to cover.
import { estimatedGenerationTriangles } from '../geometry/generation-limits';
import { isPerforatedBand } from '../geometry/perforation';
import type { LatticeParams, LatticeType } from '../types/project';
import { effectiveCellSizes, type ModelExtents } from './model-summary';

// Fitted to 340 marching-cubes runs: the five sample parts, every lattice type,
// the three skins, solid skins of 0.8 to 10 mm, cells of 5 to 10 mm, walls of
// 0.8 to 1.4 mm and bands of 2.5 to 8 mm. Nine in ten runs come within about 30%
// of the estimate, the worst within 1.7 times. All are triangles per voxel face
// of the part's outer surface.
const SOLID_SKIN = 2;
/** The inner side of a solid skin and the lattice cut off there, per face of the core. */
const CORE_SKIN = 3.4;
const OPEN_SKIN = 2.4;
const BAND_SKIN = 1.2;
/** Outer and inner face of a perforated band, less its holes, plus their walls and edges. */
const PERFORATED_BAND = 7;

/** Added per cell (sheets), or per strut width over cell² (struts), of lattice depth. */
const LATTICE: Record<LatticeType, number> = {
  gyroid: 15.7, schwarzP: 12.1, schwarzD: 18.7, neovius: 12.2, iwp: 15.9, spinodal: 11.1,
  voronoi: 8.2, hexagon: 5.7, triangle: 8.4,
  bcc: 45.3, octet: 75.9, diamond: 34.6,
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
  const { latticeType, strutDiameter, surfaceOnly, surfaceDepth, noShell, shellThickness } = params;
  // A solid skin leaves a smaller core. A compact part is about three mean depths to its middle.
  const core = surfaceOnly || noShell ? 1 : Math.max(0, 1 - shellThickness / (3 * meanDepth));
  const skin = surfaceOnly ? BAND_SKIN : noShell ? OPEN_SKIN : SOLID_SKIN + CORE_SKIN * core ** 2;
  const depth = surfaceOnly ? Math.min(surfaceDepth, meanDepth) : meanDepth * core ** 3;
  const cell = effectiveCellSizes(params.cellSize, params.cellScale).volumeEquivalent;
  return skin + LATTICE[latticeType] * depth * (STRUTS.has(latticeType) ? strutDiameter / cell ** 2 : 1 / cell);
}
