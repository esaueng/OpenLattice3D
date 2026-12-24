// Procedural (sample-shape) tile kernel, shared by tile workers and tests.
//
// Each tile samples its own bounds, then seals the samples it holds on the whole
// grid's outer faces, as the single-worker path does with `sealFieldBoundary`.
// That needs no neighbouring samples, so the grid never has to exist in one
// piece. Escape holes are part of the lattice field itself, placed from the
// object's bounds. When the seal changes no sample (padded bounds, the
// default), the tile is bit-identical to `marchingCubesRectangular` over the
// same bounds.
import { buildSampleShapeLattice } from '../geometry/lattice';
import {
  marchingCubesFromField,
  sampleSdfField,
  type MarchingCubesResult,
} from '../geometry/marching-cubes';
import type { LatticeTileJob } from './tile-types';

export function computeShapeTile(job: LatticeTileJob): MarchingCubesResult {
  const sdf = buildSampleShapeLattice(job.shape, job.sphereRadius, job.params, job.generationSeed);
  const field = sampleSdfField(sdf, job.bounds, job.cells);
  const [cx, cy, cz] = job.cells;
  const [ox, oy, oz] = job.origin;

  // Seal only samples on the whole grid's outer faces (iso 0 -> outside = 1).
  const [nx, ny, nz] = job.gridCells;
  let index = 0;
  for (let z = 0; z <= cz; z++) {
    const zFace = oz + z === 0 || oz + z === nz;
    for (let y = 0; y <= cy; y++) {
      const yFace = oy + y === 0 || oy + y === ny;
      for (let x = 0; x <= cx; x++, index++) {
        if (!(zFace || yFace || ox + x === 0 || ox + x === nx)) continue;
        if (field[index] <= 0) field[index] = 1;
      }
    }
  }

  return marchingCubesFromField(field, job.bounds, job.cells, 0);
}
