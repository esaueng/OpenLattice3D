// Describes a generation run to the WebAssembly kernel.
//
// Everything the kernel needs is resolved here from the same helpers the
// TypeScript field uses, so there is one definition of each derived quantity.
// Hole centres are an input: the kernel never derives them from a grid.
import { DEFAULT_GENERATION_SEED, deriveGenerationSeed, normalizeGenerationSeed } from '../../geometry/deterministic-random';
import { shouldApplyEscapeHoles } from '../../geometry/escape-holes';
import { gradientBaseHalfThickness, GRADIENT_FALLOFF_CELLS } from '../../geometry/lattice';
import { effectiveVariant, isPerforatedBand } from '../../geometry/perforation';
import { latticeTransformFor } from '../../geometry/lattice-transform';
import { SAMPLE_SHAPE_DIMENSIONS, sampleSphereRadius } from '../../geometry/sample-shapes';
import type { Vec3 } from '../../geometry/vec3';
import type { LatticeParams, LatticeType, SampleShape } from '../../types/project';

/** Order known to `Scene::parse` in kernel/src/scene.rs. */
const LATTICES: readonly LatticeType[] = [
  'gyroid', 'schwarzP', 'schwarzD', 'neovius', 'iwp', 'spinodal',
  'bcc', 'octet', 'diamond', 'voronoi', 'hexagon', 'triangle',
];

export type KernelObject =
  | { kind: 'mesh' }
  | { kind: 'shape'; shape: SampleShape; sphereRadius: number };

function shapeEntry(object: KernelObject): [number, number, number] {
  if (object.kind === 'mesh') return [0, 0, 0];
  const { cube, cylinder, torus, capsule } = SAMPLE_SHAPE_DIMENSIONS;
  switch (object.shape) {
    case 'sphere': return [1, sampleSphereRadius(object.sphereRadius), 0];
    case 'cube': return [2, cube.halfSize, 0];
    case 'cylinder': return [3, cylinder.radius, cylinder.halfHeight];
    case 'torus': return [4, torus.majorRadius, torus.tubeRadius];
    case 'capsule': return [5, capsule.radius, capsule.halfHeight];
  }
}

/**
 * Whether the kernel implements this field. Perforated bands are cut around
 * relaxed surface samples and stay in TypeScript.
 */
export function kernelSupports(params: Pick<LatticeParams, 'variant' | 'latticeType' | 'surfaceOnly'>): boolean {
  return LATTICES.includes(params.latticeType) && !isPerforatedBand(params);
}

/** Farthest coordinate, in mm, at which neighbouring Float32 values are under 0.0005 mm apart. */
const FARTHEST_COORDINATE = 8192;

/**
 * Whether Float32 vertices can hold this grid's surface to 0.001 mm. The kernel
 * keeps every crossing strictly between two grid points, which costs up to one
 * Float32 step, so those steps must be small against the tolerance and the
 * grid. Parts farther out stay in TypeScript.
 */
export function kernelResolves(bounds: { min: Vec3; max: Vec3 }, cells: Vec3): boolean {
  const farthest = Math.max(...[...bounds.min, ...bounds.max].map(Math.abs));
  const finest = Math.min(...cells.map((count, axis) => (bounds.max[axis] - bounds.min[axis]) / count));
  return farthest < FARTHEST_COORDINATE && finest > 8 * farthest * 2 ** -23;
}

export function encodeScene(
  params: LatticeParams,
  generationSeed: number,
  object: KernelObject,
  holeCenters: readonly Vec3[],
): Float64Array {
  const transform = latticeTransformFor(params);
  const variant = effectiveVariant(params);
  const shelled = !params.noShell && !params.surfaceOnly;
  const mode = params.surfaceOnly ? 0 : params.noShell ? 1 : variant === 'shell_core' ? 2 : 3;
  const amplitude = params.gradientEnabled
    ? Math.min(1, Math.max(0, params.gradientStrength)) * gradientBaseHalfThickness(params)
    : 0;
  // As in buildCombinedSDF and buildAnalyticLattice: imported meshes grade
  // from inside the shell only for shell + core, sample shapes whenever there is one.
  const gradeFromShell = shelled && (object.kind === 'shape' || variant === 'shell_core');
  const seed = normalizeGenerationSeed(generationSeed);
  const fieldSeed = seed === DEFAULT_GENERATION_SEED
    ? DEFAULT_GENERATION_SEED
    : deriveGenerationSeed(seed, 'lattice-field', params.latticeType);
  const holes = shouldApplyEscapeHoles(params) ? holeCenters : [];
  return new Float64Array([
    LATTICES.indexOf(params.latticeType),
    params.cellSize,
    params.wallThickness,
    params.strutDiameter,
    mode,
    params.shellThickness,
    params.surfaceDepth,
    Math.min(params.wallThickness, params.strutDiameter) * 0.3,
    amplitude,
    params.cellSize * GRADIENT_FALLOFF_CELLS,
    gradeFromShell ? params.shellThickness : 0,
    ...(transform?.m ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]),
    ...(transform?.scale ?? [1, 1, 1]),
    fieldSeed,
    ...shapeEntry(object),
    Math.max(0.01, params.keepInDepth),
    Math.max(params.shellThickness, params.minFeatureSize, 0.01),
    ['x', 'y', 'z'].indexOf(params.escapeHoleAxis),
    params.escapeHoleDiameter * 0.5,
    holes.length,
    ...holes.flat(),
  ]);
}

/** Sample positions `o + i·u + j·v + l·w`, as twelve numbers. */
export function gridFrame(bounds: { min: Vec3; max: Vec3 }, cells: Vec3): Float64Array {
  const step = (axis: number) => (bounds.max[axis] - bounds.min[axis]) / cells[axis];
  return new Float64Array([...bounds.min, step(0), 0, 0, 0, step(1), 0, 0, 0, step(2)]);
}
