// Validation pipeline run by validation-worker.ts, kept free of worker globals
// so it can be unit-tested in Node.
import { MeshBVH, type MeshDistance } from '../geometry/bvh';
import type { MarchingCubesResult } from '../geometry/marching-cubes';
import {
  buildCombinedSDF,
  buildSampleShapeLattice,
  buildSurfaceHexLattice,
} from '../geometry/lattice';
import type { SurfaceHexSample } from '../geometry/lattice';
import { isPerforatedBand } from '../geometry/perforation';
import { sampleShapeBounds, sampleShapeObjectSdf, type ObjectSdf } from '../geometry/sample-shapes';
import { checkAnalyticOuterDeviation, withShortfall } from '../geometry/shape-deviation';
import {
  measureSurfaceShortfall,
  meshSurfacePoints,
  sampleShapeSurfacePoints,
} from '../geometry/surface-shortfall';
import {
  appendValidationWarning,
  checkMinThickness,
  checkTopology,
  deviationWarnings,
  perforatedFaces,
  processWarnings,
  runValidation,
  topologyWarnings,
  unmeasuredWarnings,
  validationWarning,
  warningFields,
  type CensusFunction,
} from '../geometry/validation';
import type { LatticeParams, SampleShape, ValidationResult } from '../types/project';
import type { Vec3 } from '../geometry/vec3';
import type { FailureCause } from '../utils/failure-cause';
import type { LatticeKernel } from './kernel/kernel';
import { KernelMeshDistance } from './kernel/mesh-distance';
import type { MeshPart } from './tile-types';

type SdfFunction = (x: number, y: number, z: number) => number;

export interface ValidationWorkerMessage {
  type: 'validate';
  /** The generated mesh: whole, or as `parts` in triangle order. */
  positions?: Float32Array;
  normals?: Float32Array;
  parts?: MeshPart[];
  triCount: number;
  params: LatticeParams;
  generationSeed: number;
  sphereMode: boolean;
  sphereRadius: number;
  sampleShape: SampleShape | null;
  meshPositions?: Float32Array;
  meshNormals?: Float32Array;
  meshTriCount?: number;
  keepOutTris?: number[];
  keepInTris?: number[];
  /** Set when the requested feature width is smaller than the sample grid. */
  thinFilterSkipped?: string;
  surfaceSamplePositions?: Float32Array;
  surfaceSampleNormals?: Float32Array;
  surfaceSampleHoleScales?: Float32Array;
}

export interface ValidationWorkerResponse {
  /** 0..1 thickness-sampling progress; absent on message-only progress posts. */
  progress?: number;
  type: 'progress' | 'result' | 'error';
  message?: string;
  validation?: ValidationResult;
  diagnostic?: FailureCause;
}

export function unpackSurfaceSamples(
  positions?: Float32Array,
  normals?: Float32Array,
  holeScales?: Float32Array
): SurfaceHexSample[] {
  if (!positions || !normals) return [];
  const samples: SurfaceHexSample[] = [];
  for (let i = 0; i < positions.length; i += 3) {
    samples.push({
      pos: [positions[i], positions[i + 1], positions[i + 2]],
      normal: [normals[i], normals[i + 1], normals[i + 2]],
      holeScale: holeScales ? holeScales[i / 3] : undefined,
    });
  }
  return samples;
}

/** Object and lattice fields for a built-in sample shape, matching the generation worker. */
export function sampleShapeFields(shape: SampleShape, sphereRadius: number, generationSeed: number): {
  objectSdf: ObjectSdf;
  latticeSdf: (params: LatticeParams) => SdfFunction;
} {
  return {
    objectSdf: sampleShapeObjectSdf(shape, sphereRadius),
    latticeSdf: (params) => buildSampleShapeLattice(shape, sphereRadius, params, generationSeed),
  };
}

function proceduralShape(msg: ValidationWorkerMessage): SampleShape | null {
  return msg.sampleShape || (msg.sphereMode ? 'sphere' : null);
}

/** The generated mesh in one piece. */
function generatedMesh(msg: ValidationWorkerMessage): MarchingCubesResult {
  if (msg.positions && msg.normals) return { positions: msg.positions, normals: msg.normals, triCount: msg.triCount };
  if (!msg.parts) throw new Error('Validation needs the generated mesh');
  const positions = new Float32Array(msg.triCount * 9);
  const normals = new Float32Array(msg.triCount * 3);
  let at = 0;
  for (const part of msg.parts) {
    positions.set(part.positions, at * 3);
    normals.set(part.normals, at);
    at += part.normals.length;
  }
  return { positions, normals, triCount: msg.triCount };
}

export function runProceduralValidation(
  msg: ValidationWorkerMessage,
  objectSdf: ObjectSdf,
  sdf: SdfFunction,
  onProgress?: (fraction: number) => void,
  kernel: LatticeKernel | null = null,
): ValidationResult {
  const result = generatedMesh(msg);
  // Every sample shape has an analytic envelope, so deviation is measured for
  // all of them; an unmeasurable result is reported as such, never as 0 mm.
  const outward = checkAnalyticOuterDeviation(result, objectSdf, msg.params.toleranceMm);
  const shape = proceduralShape(msg);
  const outerDeviation = shape
    ? withShortfall(
      outward,
      measureSurfaceShortfall(result, sampleShapeSurfacePoints(shape, msg.sphereRadius), objectSdf, sdf, msg.params),
      msg.params.toleranceMm,
    )
    : outward;
  const minThickness = checkMinThickness(
    sdf, result, msg.params.minFeatureSize, 200, onProgress,
    perforatedFaces(objectSdf, shape && sampleShapeBounds(shape, msg.sphereRadius, 0), msg.params),
  );
  const { manifold, disconnected } = checkTopology(result, censusWith(kernel));
  const warnings = [
    ...unmeasuredWarnings(outerDeviation, minThickness, true),
    ...topologyWarnings(disconnected, msg.params),
    ...deviationWarnings(outerDeviation, msg.params.toleranceMm),
    ...processWarnings(msg.params),
  ];
  if (msg.thinFilterSkipped) warnings.push(validationWarning('thin-filter-skipped', msg.thinFilterSkipped));

  return {
    passed: outerDeviation.passed && minThickness.passed && manifold.passed && disconnected.passed,
    outerDeviation: { ...outerDeviation, tolerance: msg.params.toleranceMm },
    minThickness: { ...minThickness, required: msg.params.minFeatureSize },
    manifold,
    disconnected,
    ...warningFields(warnings),
  };
}

function censusWith(kernel: LatticeKernel | null): CensusFunction | undefined {
  return kernel ? (positions, triCount) => kernel.census(positions, triCount) : undefined;
}

/**
 * Full validation for one generated result, as posted to the validation worker.
 * A kernel only makes the same measurements faster: without one, the
 * TypeScript search tree and edge maps are used.
 */
export function validateGeneratedResult(
  msg: ValidationWorkerMessage,
  onProgress?: (fraction: number) => void,
  kernel: LatticeKernel | null = null,
): ValidationResult {
  const result = generatedMesh(msg);
  const surfaceSamples = unpackSurfaceSamples(
    msg.surfaceSamplePositions,
    msg.surfaceSampleNormals,
    msg.surfaceSampleHoleScales
  );
  const isSurfacePolygon = isPerforatedBand(msg.params);
  const shape = proceduralShape(msg);

  if (shape) {
    const { objectSdf, latticeSdf } = sampleShapeFields(shape, msg.sphereRadius, msg.generationSeed);
    const baseSdf = isSurfacePolygon && surfaceSamples.length > 0
      ? buildSurfaceHexLattice(objectSdf, msg.params, surfaceSamples)
      : latticeSdf(msg.params);
    // Opening is applied to the sampled generation field. Replaying the old
    // pointwise erosion here would validate geometry that was not produced.
    return runProceduralValidation(msg, objectSdf, baseSdf, onProgress, kernel);
  }

  // An imported model's lattice field is built from its mesh, so without that
  // mesh there is nothing to validate at all: reject the request. When the mesh
  // is present it is always the deviation reference, and an unmeasurable
  // deviation is reported exactly like the sample-shape path (sampled 0,
  // failing, with a warning) by runValidation.
  if (!msg.meshPositions || !msg.meshNormals || msg.meshTriCount === undefined) {
    throw new Error('Validation needs the original mesh or a sample shape');
  }
  const bvh: MeshDistance = kernel
    ? new KernelMeshDistance(kernel, msg.meshPositions, msg.meshTriCount)
    : new MeshBVH(msg.meshPositions, msg.meshNormals, msg.meshTriCount);
  const objectSdf = (x: number, y: number, z: number) => bvh.signedDistance([x, y, z] as Vec3);
  const baseSdf = isSurfacePolygon && surfaceSamples.length > 0
    ? buildSurfaceHexLattice(objectSdf, msg.params, surfaceSamples)
    : buildCombinedSDF({
      bvh,
      params: msg.params,
      generationSeed: msg.generationSeed,
      keepOutTris: new Set(msg.keepOutTris || []),
      keepInTris: new Set(msg.keepInTris || []),
    });
  const validation = runValidation(
    result,
    baseSdf,
    msg.params,
    bvh,
    null,
    meshSurfacePoints({ positions: msg.meshPositions, triCount: msg.meshTriCount }),
    censusWith(kernel),
  );
  if (msg.thinFilterSkipped) appendValidationWarning(validation, validationWarning('thin-filter-skipped', msg.thinFilterSkipped));
  return validation;
}
