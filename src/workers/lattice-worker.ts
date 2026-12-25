import {
  assertGenerationGrid,
  fullFieldRequirement,
  MAX_SINGLE_GENERATION_GRID,
} from '../geometry/generation-limits';
// Web Worker for lattice generation (SDF sampling + marching cubes)
// This runs heavy computation off the main thread.

import {
  marchingCubesFromField,
  sampleSdfField,
  sealFieldBoundary,
} from '../geometry/marching-cubes';
import type { GridSdfSampler } from '../geometry/marching-cubes';
import { openField, openingIsResolvable } from '../geometry/morphology';
import { buildSampleShapeLattice, buildSurfaceHexLattice, buildSphereLattice } from '../geometry/lattice';
import {
  DEFAULT_SAMPLE_SPHERE_RADIUS,
  SAMPLE_SHAPE_DIMENSIONS,
  sampleShapeBounds,
  sampleShapeObjectSdf,
  sampleSphereRadius,
} from '../geometry/sample-shapes';
import { MeshBVH } from '../geometry/bvh';
import { isPerforatedBand, layoutPerforations, perforationGeometry } from '../geometry/perforation';
import { closeExtractedBoundaryLoops } from '../geometry/mesh-repair';
import {
  cutEscapeHolesInField,
  resolveEscapeHoleCenters,
  shouldApplyEscapeHoles,
} from '../geometry/escape-holes';
import type { LatticeParams, ValidationResult, SampleShape } from '../types/project';
import type { Vec3 } from '../geometry/vec3';
import { add, sub, dot, length, scale, normalize } from '../geometry/vec3';
import type { SurfaceHexSample } from '../geometry/lattice';
import type { MeshPart, TileBackend } from './tile-types';
import { buildImportedMeshSdf } from './mesh-tiles';
import { KernelEngine, type KernelMeshSource, type KernelRequest } from './kernel/kernel-engine';
import {
  ENABLE_SPARSE_TILE_SKIPPING,
  runMeshTiledGeneration,
  runTiledGeneration,
  terminateTileWorkers,
  TILE_SIZE,
  tileWorkerCount,
} from './tiled-generation';
import { estimateGenerationTimings, formatDuration } from './generation-estimate';
import { surfaceSampleTargetCount } from './surface-sampling-limits';
import {
  buildMeshSampler,
  buildSurfaceSampleJobs,
  generatePoissonSamples,
  generateShapeSurfaceSamples,
  sampleSurfacePointForShape,
  type ShapeSampleParams,
} from './surface-sampling';
import {
  createDeterministicRandom,
  normalizeGenerationSeed,
} from '../geometry/deterministic-random';
import { createProgressReporter } from './progress-reporter';
import { sampleSurfaceStreams, type SampleWorkerLike } from './surface-sample-pool';
import { failureCause, type FailureCause } from '../utils/failure-cause';

type SdfFunction = ((x: number, y: number, z: number) => number) & Partial<GridSdfSampler>;
type WorkerPostMessage = (message: unknown, transfer: Transferable[]) => void;

const postWorkerMessage = self.postMessage.bind(self) as WorkerPostMessage;

/** Expand one normal per triangle into one per vertex so the viewer can skip computeVertexNormals. */
function expandFaceNormals(faceNormals: Float32Array, triCount: number): Float32Array {
  const out = new Float32Array(triCount * 9);
  for (let t = 0; t < triCount; t++) {
    const nx = faceNormals[t * 3], ny = faceNormals[t * 3 + 1], nz = faceNormals[t * 3 + 2];
    const o = t * 9;
    out[o] = nx; out[o + 1] = ny; out[o + 2] = nz;
    out[o + 3] = nx; out[o + 4] = ny; out[o + 5] = nz;
    out[o + 6] = nx; out[o + 7] = ny; out[o + 8] = nz;
  }
  return out;
}

/**
 * The UI needs one copy for the viewer and one to hand to the validation worker.
 * Making the second copy here keeps a ~100 MB memcpy off the main thread.
 */
function attachDisplayAndValidationBuffers(response: WorkerResponse): WorkerResponse {
  if (!response.positions || !response.normals || !response.triCount) return response;
  return {
    ...response,
    vertexNormals: expandFaceNormals(response.normals, response.triCount),
    validationPositions: response.positions.slice(),
    validationNormals: response.normals.slice(),
  };
}

function generatedResultTransferList(response: WorkerResponse): Transferable[] {
  const transfers: Transferable[] = [];
  // Generated result buffers are worker-owned after marching/cleanup and are
  // transferred to the UI so the viewer receives usable Float32Arrays without
  // copying the large position/normal payloads.
  if (response.positions) transfers.push(response.positions.buffer);
  if (response.normals) transfers.push(response.normals.buffer);
  if (response.vertexNormals) transfers.push(response.vertexNormals.buffer);
  if (response.validationPositions) transfers.push(response.validationPositions.buffer);
  if (response.validationNormals) transfers.push(response.validationNormals.buffer);
  for (const part of response.validationParts ?? []) transfers.push(part.positions.buffer, part.normals.buffer);
  if (response.surfaceSamplePositions) transfers.push(response.surfaceSamplePositions.buffer);
  if (response.surfaceSampleNormals) transfers.push(response.surfaceSampleNormals.buffer);
  if (response.surfaceSampleHoleScales) transfers.push(response.surfaceSampleHoleScales.buffer);
  return transfers;
}

function isSharedFloat32Array(value: Float32Array): boolean {
  return typeof SharedArrayBuffer === 'function' && value.buffer instanceof SharedArrayBuffer;
}

function packSurfaceSamples(samples: SurfaceHexSample[]): {
  positions: Float32Array;
  normals: Float32Array;
  holeScales: Float32Array;
} | null {
  if (samples.length === 0) return null;
  const positions = new Float32Array(samples.length * 3);
  const normals = new Float32Array(samples.length * 3);
  const holeScales = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    positions[i * 3] = sample.pos[0];
    positions[i * 3 + 1] = sample.pos[1];
    positions[i * 3 + 2] = sample.pos[2];
    normals[i * 3] = sample.normal[0];
    normals[i * 3 + 1] = sample.normal[1];
    normals[i * 3 + 2] = sample.normal[2];
    holeScales[i] = sample.holeScale ?? 1;
  }
  return { positions, normals, holeScales };
}

export interface WorkerMessage {
  /** `prepare` starts the kernel's workers, and packs the mesh if one is given, ahead of a run. */
  type: 'generate' | 'validate' | 'cancel' | 'prepare';
  /** Identifies the imported mesh across runs, so its search tree is built once. */
  meshKey?: number;
  /** Leave the WebAssembly kernel out of this run: an earlier attempt crashed the worker. */
  typescriptOnly?: boolean;
  /** The sender keeps this worker between runs: post `idle` when it can take another. */
  persistent?: boolean;
  // For generate:
  meshPositions?: Float32Array;
  meshNormals?: Float32Array;
  meshTriCount?: number;
  meshBufferKind?: 'shared' | 'transfer';
  params?: LatticeParams;
  sphereMode?: boolean;
  sphereRadius?: number;
  sampleShape?: SampleShape | null;
  resolution?: number;
  keepOutTris?: number[];
  keepInTris?: number[];
  demoMode?: boolean;
  generationSeed?: number;
}

export interface WorkerResponse {
  type: 'progress' | 'result' | 'validation' | 'error';
  progress?: number;
  message?: string;
  positions?: Float32Array;
  normals?: Float32Array;
  triCount?: number;
  /** Per-vertex normals for display, 9 per triangle. */
  vertexNormals?: Float32Array;
  /** Independent copies for the validation worker so the UI never copies them. */
  validationPositions?: Float32Array;
  validationNormals?: Float32Array;
  /** The same copy in pieces, in triangle order; sent instead of the two arrays above. */
  validationParts?: MeshPart[];
  validation?: ValidationResult;
  surfaceSamplePositions?: Float32Array;
  surfaceSampleNormals?: Float32Array;
  surfaceSampleHoleScales?: Float32Array;
  /** Set when the requested feature width is smaller than the sample grid. */
  thinFilterSkipped?: string;
  backend?: TileBackend;
  transient?: boolean;
  /** A fixed failure cause classified here; error text stays in `message` for the local log. */
  diagnostic?: FailureCause;
}

let cancelled = false;

const kernelEngine = new KernelEngine(tileWorkerCount);
let anonymousMeshKey = 0;

/** Posted to a persistent sender after every run. `keep` is false once the worker holds a fallback run's memory. */
export interface WorkerIdleMessage {
  type: 'idle';
  keep: boolean;
}

function thinFilterSkippedMessage(params: LatticeParams, spacing: Vec3, resolution: number): string {
  const largestSpacing = Math.max(...spacing);
  const needed = Math.ceil((2 * largestSpacing / params.thinSectionFilter) * resolution);
  return `Cannot remove features under ${params.thinSectionFilter}mm at this grid: samples are ${largestSpacing.toFixed(2)}mm apart. Raise export resolution to about ${needed} or increase the threshold.`;
}

function meshBounds(positions: Float32Array): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let d = 0; d < 3; d++) {
      if (positions[i + d] < min[d]) min[d] = positions[i + d];
      if (positions[i + d] > max[d]) max[d] = positions[i + d];
    }
  }
  return { min, max };
}

function padded({ min, max }: { min: Vec3; max: Vec3 }, pad: number): { min: Vec3; max: Vec3 } {
  return { min: [min[0] - pad, min[1] - pad, min[2] - pad], max: [max[0] + pad, max[1] + pad, max[2] + pad] };
}

function meshSource(msg: WorkerMessage): KernelMeshSource | null {
  if (!msg.meshPositions || !msg.meshTriCount) return null;
  // Without a key nothing says two runs share a mesh, so never reuse one.
  return { key: msg.meshKey ?? --anonymousMeshKey, positions: msg.meshPositions, triCount: msg.meshTriCount };
}

/**
 * Generate with the WebAssembly kernel. Returns false when it cannot run here,
 * so the caller continues on the TypeScript path. A refused request (cancelled,
 * or over the triangle budget) throws instead: the fallback would refuse it too.
 */
async function generateWithKernel(
  msg: WorkerMessage,
  shape: SampleShape | null,
  generationSeed: number,
  resolution: number,
  progress: ReturnType<typeof createProgressReporter>,
): Promise<boolean> {
  const params = msg.params!;
  const pad = params.cellSize * 0.5;
  const started = performance.now();
  const mesh = shape ? null : meshSource(msg);
  if (!shape && !mesh) return false;
  const objectBounds = shape ? sampleShapeBounds(shape, msg.sphereRadius ?? 0, 0) : meshBounds(mesh!.positions);
  const bounds = shape ? sampleShapeBounds(shape, msg.sphereRadius ?? 0, pad) : padded(objectBounds, pad);
  const gridCells: Vec3 = [resolution, resolution, resolution];
  const spacing = bounds.min.map((low, axis) => (bounds.max[axis] - low) / resolution) as Vec3;
  const opening = params.thinSectionFilter > 0;
  const openingRuns = opening && openingIsResolvable(params.thinSectionFilter / 2, spacing);
  const request: KernelRequest = {
    // Opening must come before escape holes, or it would change their diameter.
    params: openingRuns ? { ...params, escapeHoles: false } : params,
    generationSeed,
    object: shape ? { kind: 'shape', shape, sphereRadius: msg.sphereRadius ?? 0 } : { kind: 'mesh' },
    mesh,
    keepOutTris: msg.keepOutTris ?? [],
    keepInTris: msg.keepInTris ?? [],
    bounds,
    gridCells,
    holeCenters: shouldApplyEscapeHoles(params) ? resolveEscapeHoleCenters(objectBounds, params) : [],
  };
  const onProgress = (completed: number, total: number) => progress.report(
    0.05 + (completed / total) * 0.85,
    `wasm-tiled: ${completed}/${total} tiles processed`,
  );
  try {
    let response: WorkerResponse;
    if (openingRuns) {
      const field = await kernelEngine.sampleSigns(request, onProgress);
      if (!field) return false;
      if (cancelled) throw new Error('Cancelled');
      postMessage({ type: 'progress', progress: 0.9, message: `Removing features under ${params.thinSectionFilter}mm` } as WorkerResponse);
      openField(field, [resolution + 1, resolution + 1, resolution + 1], spacing, params.thinSectionFilter / 2);
      cutEscapeHolesInField(field, bounds, gridCells, params, objectBounds);
      sealFieldBoundary(field, gridCells, 0);
      const { positions, normals, triCount } = closeExtractedBoundaryLoops(
        marchingCubesFromField(field, bounds, gridCells, 0, undefined, { vertexIds: true }),
      ).result;
      response = attachDisplayAndValidationBuffers({ type: 'result', positions, normals, triCount });
    } else {
      const merged = await kernelEngine.generate(request, onProgress);
      if (!merged) return false;
      const { parts, ...mesh } = merged;
      response = { type: 'result', ...mesh, validationParts: parts };
    }
    if (cancelled) throw new Error('Cancelled');
    postMessage({
      type: 'progress',
      progress: 0.95,
      message: `Geometry ready via wasm-tiled in ${Math.round(performance.now() - started)}ms (${kernelEngine.workers} workers)`,
    } as WorkerResponse);
    response.backend = 'wasm-tiled';
    if (opening && !openingRuns) response.thinFilterSkipped = thinFilterSkippedMessage(params, spacing, resolution);
    postWorkerMessage(response, generatedResultTransferList(response));
    return true;
  } catch (err: unknown) {
    if (cancelled) throw new Error('Cancelled', { cause: err });
    if (kernelEngine.usable) throw err;
    const message = err instanceof Error ? err.message : 'unknown error';
    postMessage({
      type: 'progress',
      progress: 0.05,
      message: `wasm-tiled unavailable (${message}); falling back to TypeScript`,
      diagnostic: failureCause(err),
    } as WorkerResponse);
    return false;
  }
}

async function generatePoissonSamplesParallel(
  shape: SampleShape,
  params: ShapeSampleParams,
  targetCount: number,
  minDistance: number,
  generationSeed: number,
  maxWorkers = Math.max(1, Math.min(4, (self.navigator?.hardwareConcurrency ?? 2) - 1))
): Promise<SurfaceHexSample[]> {
  const jobs = buildSurfaceSampleJobs(generationSeed, shape, targetCount);
  // The pool stops scheduling after the first failed stream and terminates the
  // helpers still running; on success results come back in stream order.
  const results = await sampleSurfaceStreams({
    shape,
    params,
    jobs,
    minDistance,
    maxWorkers,
    sampleInline: (job) => generateShapeSurfaceSamples(
      shape,
      params,
      job.targetCount,
      minDistance,
      job.streamSeed,
    ),
    createWorker: () => new Worker(
      new URL('./surface-sample-worker.ts', import.meta.url),
      { type: 'module' },
    ) as unknown as SampleWorkerLike,
  });
  return results.flat().slice(0, targetCount);
}
type SurfaceSamplerTarget = {
  samples: SurfaceHexSample[];
  project: (p: Vec3) => { pos: Vec3; normal: Vec3 };
};

function estimateNormal(
  sdf: (x: number, y: number, z: number) => number,
  p: Vec3,
  eps: number
): Vec3 {
  const dx = sdf(p[0] + eps, p[1], p[2]) - sdf(p[0] - eps, p[1], p[2]);
  const dy = sdf(p[0], p[1] + eps, p[2]) - sdf(p[0], p[1] - eps, p[2]);
  const dz = sdf(p[0], p[1], p[2] + eps) - sdf(p[0], p[1], p[2] - eps);
  return normalize([dx, dy, dz]);
}

function projectToSurfaceSdf(
  sdf: (x: number, y: number, z: number) => number,
  p: Vec3,
  cellSize: number
): { pos: Vec3; normal: Vec3 } {
  const eps = Math.max(0.05, cellSize * 0.02);
  const d = sdf(p[0], p[1], p[2]);
  const n = estimateNormal(sdf, p, eps);
  const projected = sub(p, scale(n, d));
  const n2 = estimateNormal(sdf, projected, eps);
  return { pos: projected, normal: n2 };
}

function buildFibonacciSphereSamples(radius: number, count: number): SurfaceHexSample[] {
  const samples: SurfaceHexSample[] = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;
    const z = 1 - 2 * t;
    const ring = Math.sqrt(1 - z * z);
    const theta = goldenAngle * i;
    const x = Math.cos(theta) * ring;
    const y = Math.sin(theta) * ring;
    const pos: Vec3 = [x * radius, y * radius, z * radius];
    samples.push({ pos, normal: normalize(pos) });
  }
  return samples;
}

function relaxSurfaceSamples(
  target: SurfaceSamplerTarget,
  cellSize: number,
  iterations: number,
  strength: number
): SurfaceHexSample[] {
  const samples = target.samples;
  if (samples.length === 0) return samples;
  for (let it = 0; it < iterations; it++) {
    const grid = new Map<string, SurfaceHexSample[]>();
    for (const sample of samples) {
      const key = `${Math.floor(sample.pos[0] / cellSize)},${Math.floor(sample.pos[1] / cellSize)},${Math.floor(sample.pos[2] / cellSize)}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(sample);
      else grid.set(key, [sample]);
    }

    for (const sample of samples) {
      const base = sample.pos;
      const cx = Math.floor(base[0] / cellSize);
      const cy = Math.floor(base[1] / cellSize);
      const cz = Math.floor(base[2] / cellSize);
      let push: Vec3 = [0, 0, 0];

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const key = `${cx + dx},${cy + dy},${cz + dz}`;
            const bucket = grid.get(key);
            if (!bucket) continue;
            for (const other of bucket) {
              if (other === sample) continue;
              const d = length(sub(base, other.pos));
              if (d > 1e-6 && d < cellSize) {
                const away = scale(sub(base, other.pos), (cellSize - d) / d);
                push = add(push, away);
              }
            }
          }
        }
      }

      const n = normalize(sample.normal);
      const normalComponent = scale(n, dot(push, n));
      const tangentMove = scale(sub(push, normalComponent), strength);
      sample.pos = add(sample.pos, tangentMove);
    }

    for (const sample of samples) {
      const projected = target.project(sample.pos);
      sample.pos = projected.pos;
      sample.normal = projected.normal;
    }
  }
  return samples;
}

self.onmessage = async (e: MessageEvent<WorkerMessage>) => {
  const msg = e.data;

  if (msg.type === 'cancel') {
    cancelled = true;
    kernelEngine.cancel();
    terminateTileWorkers();
    return;
  }

  if (msg.type === 'prepare') {
    // Only a head start: a failure here is reported by the run that needs it.
    await kernelEngine.prepare(meshSource(msg)).catch(() => null);
    return;
  }

  cancelled = false;
  let usedKernel = false;

  if (msg.type === 'generate') {
    try {
      const generationStart = performance.now();
      const progressReporter = createProgressReporter((response) => postMessage(response));
      const params = msg.params!;
      const generationSeed = normalizeGenerationSeed(msg.generationSeed);
      const thinFilterActive = params.thinSectionFilter > 0;
      // Morphological opening must run before escape-hole subtraction so it
      // cannot silently change the requested hole diameter.
      const fieldParams = thinFilterActive && shouldApplyEscapeHoles(params)
        ? { ...params, escapeHoles: false }
        : params;
      const resolution = msg.resolution ?? 64;
      // Pick the memory limit for the path this run will take and refuse an
      // oversized grid before building a BVH, sampling or scheduling tiles.
      // cpu-single holds the whole field; cpu-tiled only one tile per worker.
      const fullFieldReason = msg.demoMode
        ? 'the comparison grid runs in a single worker'
        : fullFieldRequirement(params);
      assertGenerationGrid(
        [resolution, resolution, resolution],
        fullFieldReason === null ? 'cpu-tiled' : 'cpu-single',
        fullFieldReason,
      );
      let sdf: SdfFunction;
      let objectSdf: ((x: number, y: number, z: number) => number) | null = null;
      let surfaceHexSdf: SdfFunction | null = null;
      let bounds: { min: Vec3; max: Vec3 };
      // The object's own box, without the sampling grid's padding: escape holes
      // are placed on it so every path and the viewer preview agree.
      let objectBounds: { min: Vec3; max: Vec3 } | null = null;
      let sphereRadius: number | null = null;
      let thinFilterSkipped: string | null = null;
      let bvh: MeshBVH | null = null;
      let surfaceSamples: SurfaceHexSample[] = [];

      const isDemoGrid = Boolean(msg.demoMode);
      const shape = isDemoGrid ? null : (msg.sampleShape || (msg.sphereMode ? 'sphere' : null));
      const isSurfacePolygon = !isDemoGrid && isPerforatedBand(params);

      if (!isDemoGrid && !isSurfacePolygon && !msg.typescriptOnly) {
        usedKernel = await generateWithKernel(msg, shape, generationSeed, resolution, progressReporter);
        if (usedKernel) return;
      }

      if (isDemoGrid) {
        const pad = params.cellSize * 0.5;
        const demoTypes: LatticeParams['latticeType'][] = [
          'gyroid', 'schwarzP', 'schwarzD', 'neovius', 'iwp', 'bcc',
          'octet', 'diamond', 'hexagon', 'triangle', 'voronoi', 'spinodal',
        ];
        const cols = 4;
        const rows = Math.ceil(demoTypes.length / cols);
        const spacing = Math.max(20, params.cellSize * 2.6);
        const demoRadius = Math.max(7, Math.min(10, (msg.sphereRadius || 25) * 0.35));
        const windowHalf = Math.max(demoRadius + 1.8, spacing * 0.42);
        const baseParams: LatticeParams = { ...params, variant: 'shell_core', surfaceOnly: false, noShell: false };

        const boxSdf = (x: number, y: number, z: number, hx: number, hy: number, hz: number) => {
          const dx = Math.abs(x) - hx;
          const dy = Math.abs(y) - hy;
          const dz = Math.abs(z) - hz;
          const outside = Math.sqrt(Math.max(dx, 0) ** 2 + Math.max(dy, 0) ** 2 + Math.max(dz, 0) ** 2);
          const inside = Math.min(Math.max(dx, dy, dz), 0);
          return outside + inside;
        };

        const cells = demoTypes.map((latticeType, index) => {
          const col = index % cols;
          const row = Math.floor(index / cols);
          const cx = (col - (cols - 1) / 2) * spacing;
          const cz = (row - (rows - 1) / 2) * spacing;
          const localParams: LatticeParams = { ...baseParams, latticeType };
          const sphereSdf = buildSphereLattice(demoRadius, localParams, generationSeed);
          return {
            cx,
            cz,
            sdf: (x: number, y: number, z: number) => {
              const localX = x - cx;
              const localZ = z - cz;
              return Math.max(
                sphereSdf(localX, y, localZ),
                boxSdf(localX, y, localZ, windowHalf, demoRadius + 2.2, windowHalf)
              );
            },
          };
        });

        const extentX = ((cols - 1) * spacing) * 0.5 + windowHalf + pad;
        const extentZ = ((rows - 1) * spacing) * 0.5 + windowHalf + pad;
        const extentY = demoRadius + 2.5 + pad;
        bounds = { min: [-extentX, -extentY, -extentZ], max: [extentX, extentY, extentZ] };

        sdf = (x, y, z) => {
          let d = Infinity;
          for (const c of cells) d = Math.min(d, c.sdf(x, y, z));
          return d;
        };

        postMessage({
          type: 'progress',
          progress: 0.06,
          message: `Demo grid ready: ${demoTypes.length} lattice types tiled on spheres`
        } as WorkerResponse);
      } else if (shape) {
        const pad = params.cellSize * 0.5;

        const requestedRadius = msg.sphereRadius ?? 0;
        if (shape === 'sphere') sphereRadius = sampleSphereRadius(requestedRadius);
        bounds = sampleShapeBounds(shape, requestedRadius, pad);
        objectBounds = sampleShapeBounds(shape, requestedRadius, 0);
        objectSdf = sampleShapeObjectSdf(shape, requestedRadius);
        sdf = isSurfacePolygon
          ? objectSdf
          : buildSampleShapeLattice(shape, requestedRadius, fieldParams, generationSeed);
        postMessage({ type: 'progress', progress: 0.05, message: `${shape} SDF ready` } as WorkerResponse);
        if (isSurfacePolygon) {
          const { cube, cylinder, torus, capsule } = SAMPLE_SHAPE_DIMENSIONS;
          const areaEstimate = (() => {
            switch (shape) {
              case 'sphere': return 4 * Math.PI * (sphereRadius ?? DEFAULT_SAMPLE_SPHERE_RADIUS) ** 2;
              case 'cube': return 6 * (cube.halfSize ** 2) * 4;
              case 'cylinder': return 2 * Math.PI * cylinder.radius * (2 * cylinder.halfHeight)
                + 2 * Math.PI * cylinder.radius * cylinder.radius;
              case 'torus': return 4 * Math.PI * Math.PI * torus.majorRadius * torus.tubeRadius;
              case 'capsule': return 2 * Math.PI * capsule.radius * (2 * capsule.halfHeight)
                + 4 * Math.PI * capsule.radius * capsule.radius;
              default: return 1000;
            }
          })();
          const sampleCount = surfaceSampleTargetCount(areaEstimate, params.cellSize);
          if (shape === 'sphere') {
            surfaceSamples = buildFibonacciSphereSamples(sphereRadius ?? DEFAULT_SAMPLE_SPHERE_RADIUS, sampleCount);
          } else {
            const samplerParams = {
              radius: sphereRadius ?? DEFAULT_SAMPLE_SPHERE_RADIUS,
              halfSize: cube.halfSize,
              cylRadius: cylinder.radius,
              cylHalfHeight: cylinder.halfHeight,
              torusMajor: torus.majorRadius,
              torusTube: torus.tubeRadius,
              capRadius: capsule.radius,
              capHalfHeight: capsule.halfHeight,
            };
            const fallbackRandom = createDeterministicRandom(
              generationSeed,
              'surface-sampling',
              shape,
              'fallback',
            );
            const fallbackSampler = () => sampleSurfacePointForShape(shape, samplerParams, fallbackRandom);
            surfaceSamples = await generatePoissonSamplesParallel(
              shape,
              samplerParams,
              sampleCount,
              params.cellSize * 0.75,
              generationSeed,
            );
            if (surfaceSamples.length < Math.floor(sampleCount * 0.8)) {
              surfaceSamples = generatePoissonSamples(fallbackSampler, sampleCount, params.cellSize * 0.75);
            }
          }
          const target: SurfaceSamplerTarget = {
            samples: surfaceSamples,
            project: (p) => projectToSurfaceSdf(objectSdf!, p, params.cellSize),
          };
          relaxSurfaceSamples(target, params.cellSize * 0.95, 10, 0.35);
          surfaceSamples = layoutPerforations(surfaceSamples, objectSdf!, perforationGeometry(params));
          surfaceHexSdf = buildSurfaceHexLattice(objectSdf!, fieldParams, surfaceSamples);
        }
      } else {
        // Build BVH from mesh
        const meshBufferKind = msg.meshBufferKind ?? (isSharedFloat32Array(msg.meshPositions!) ? 'shared' : 'transfer');
        postMessage({
          type: 'progress',
          progress: 0.01,
          message: `Mesh buffers: ${meshBufferKind === 'shared' ? 'SharedArrayBuffer shared-memory' : 'ArrayBuffer transfer'} path active`
        } as WorkerResponse);
        postMessage({ type: 'progress', progress: 0.02, message: 'Building BVH...' } as WorkerResponse);
        bvh = new MeshBVH(msg.meshPositions!, msg.meshNormals!, msg.meshTriCount!);

        // Compute bounds
        const positions = msg.meshPositions!;
        const mn: Vec3 = [Infinity, Infinity, Infinity];
        const mx: Vec3 = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < positions.length; i += 3) {
          for (let d = 0; d < 3; d++) {
            if (positions[i + d] < mn[d]) mn[d] = positions[i + d];
            if (positions[i + d] > mx[d]) mx[d] = positions[i + d];
          }
        }
        const pad = params.cellSize * 0.5;
        objectBounds = { min: mn, max: mx };
        bounds = {
          min: [mn[0] - pad, mn[1] - pad, mn[2] - pad],
          max: [mx[0] + pad, mx[1] + pad, mx[2] + pad],
        };

        postMessage({ type: 'progress', progress: 0.1, message: 'BVH built, computing SDF...' } as WorkerResponse);

        const keepOutSet = new Set(msg.keepOutTris || []);
        const keepInSet = new Set(msg.keepInTris || []);
        objectSdf = (x, y, z) => bvh!.signedDistance([x, y, z]);
        sdf = buildImportedMeshSdf(bvh, fieldParams, generationSeed, msg.keepOutTris || [], msg.keepInTris || []);
        if (keepOutSet.size > 0 || keepInSet.size > 0) {
          postMessage({
            type: 'progress',
            progress: 0.1,
            message: `Constraints active: ${keepOutSet.size} keep-out, ${keepInSet.size} keep-in triangles`,
          } as WorkerResponse);
        }
        if (isSurfacePolygon) {
          const positions = msg.meshPositions!;
          const normals = msg.meshNormals!;
          const triCount = msg.meshTriCount!;
          const meshSampler = buildMeshSampler(
            positions,
            normals,
            triCount,
            keepOutSet,
            createDeterministicRandom(generationSeed, 'surface-sampling', 'mesh'),
          );
          const totalArea = meshSampler?.totalArea ?? 0;
          const sampleCount = surfaceSampleTargetCount(totalArea, params.cellSize);
          if (meshSampler) {
            surfaceSamples = generatePoissonSamples(meshSampler.sample, sampleCount, params.cellSize * 0.75);
          }
          const target: SurfaceSamplerTarget = {
            samples: surfaceSamples,
            project: (p) => {
              const res = bvh!.closestPoint(p);
              const ni = res.triIndex * 3;
              const normal = normalize([normals[ni], normals[ni + 1], normals[ni + 2]]);
              return { pos: res.point, normal };
            },
          };
          relaxSurfaceSamples(target, params.cellSize * 0.95, 10, 0.35);
          surfaceSamples = layoutPerforations(surfaceSamples, objectSdf!, perforationGeometry(params));
          surfaceHexSdf = buildSurfaceHexLattice(objectSdf!, fieldParams, surfaceSamples);
        }
      }

      // Morphological opening is a whole-volume distance transform; tiling it
      // would make neighbouring seams disagree (see fullFieldRequirement).
      // Imported meshes tile too: workers share the BVH and sample windows
      // of the same grid, so the result matches the single-worker path.
      const tileWorkerPoolAvailable = Boolean(
        (shape || bvh)
        && fullFieldReason === null
        && tileWorkerCount() > 0
      );
      const selectedBackend: TileBackend = tileWorkerPoolAvailable ? 'cpu-tiled' : 'cpu-single';
      postMessage({
        type: 'progress',
        progress: 0.11,
        message: `Selected backend ${selectedBackend}`
      } as WorkerResponse);

      if (selectedBackend === 'cpu-tiled' && (shape || bvh)) {
        try {
          const tiledStart = performance.now();
          postMessage({
            type: 'progress',
            progress: 0.12,
            message: `Backend ${selectedBackend}: ${tileWorkerCount()} workers, ${TILE_SIZE}^3 tiles, sparse skip ${ENABLE_SPARSE_TILE_SKIPPING ? 'on' : 'off'}`
          } as WorkerResponse);
          const onTileProgress = (completed: number, total: number, timingMs: number, stats: { tilesSkipped: number; tilesTotal: number }) => {
            progressReporter.report(
              0.12 + (completed / Math.max(1, total)) * 0.76,
              `cpu-tiled: ${completed}/${total} tiles processed, ${stats.tilesSkipped}/${stats.tilesTotal} skipped (${Math.round(timingMs)}ms worker time)`,
            );
          };
          const { result: rawTiledResult, stats: tileStats } = shape
            ? await runTiledGeneration(
              params,
              generationSeed,
              shape,
              sphereRadius ?? msg.sphereRadius ?? 25,
              bounds,
              resolution,
              onTileProgress,
              () => cancelled,
            )
            : await runMeshTiledGeneration(
              {
                bvh: bvh!,
                params,
                fieldParams,
                generationSeed,
                keepOutTris: msg.keepOutTris || [],
                keepInTris: msg.keepInTris || [],
                bounds,
                resolution,
              },
              onTileProgress,
              () => cancelled,
            );
          if (cancelled) throw new Error('Cancelled');
          // Tiles are extracted open along their seams and merged here, so the
          // whole-surface repair belongs after the merge rather than per tile.
          // Imported-mesh tiles merge in whole-grid emission order and carry
          // grid vertex ids for a faster weld; procedural tiles carry none and
          // use the position hash (see mergeTileResults). Output is identical
          // either way, and the ids are dropped here, never posted.
          const result = closeExtractedBoundaryLoops(rawTiledResult).result;
          postMessage({
            type: 'progress',
            progress: 0.95,
            message: `Geometry ready via ${selectedBackend} in ${Math.round(performance.now() - tiledStart)}ms (${tileStats.tilesSkipped}/${tileStats.tilesTotal} tiles skipped)`
          } as WorkerResponse);
          const response = attachDisplayAndValidationBuffers({
            type: 'result',
            positions: result.positions,
            normals: result.normals,
            triCount: result.triCount,
            backend: selectedBackend,
          });
          postWorkerMessage(response, generatedResultTransferList(response));
          return;
        } catch (err: unknown) {
          terminateTileWorkers();
          if (cancelled) throw new Error('Cancelled', { cause: err });
          // Above the single-field limit there is nothing to fall back to:
          // report the tiled failure (e.g. the triangle budget) itself.
          if (resolution > MAX_SINGLE_GENERATION_GRID) throw err;
          const message = err instanceof Error ? err.message : 'unknown error';
          postMessage({
            type: 'progress',
            progress: 0.12,
            message: `cpu-tiled unavailable (${message}); falling back to cpu-single`,
            diagnostic: failureCause(err),
          } as WorkerResponse);
        }
      }

      const initialEstimate = estimateGenerationTimings(params, resolution, !shape);
      let smoothedMarchSeconds = initialEstimate.marchSeconds;
      let estimateLabel = formatDuration(initialEstimate.preSeconds + initialEstimate.marchSeconds);
      postMessage({
        type: 'progress',
        progress: 0.12,
        message: `Estimated generation time: ~${estimateLabel}`
      } as WorkerResponse);

      // Run marching cubes
      const marchingStart = performance.now();
      const preSecondsActual = (marchingStart - generationStart) / 1000;
      const sdfToSample = surfaceHexSdf ?? sdf;
      const cells: Vec3 = [resolution, resolution, resolution];
      const spacing: Vec3 = [
        (bounds.max[0] - bounds.min[0]) / resolution,
        (bounds.max[1] - bounds.min[1]) / resolution,
        (bounds.max[2] - bounds.min[2]) / resolution,
      ];
      let lastSamplingPercent = -5;
      const field = sampleSdfField(sdfToSample, bounds, cells, (fraction) => {
        if (cancelled) throw new Error('Cancelled');
        const percent = Math.floor(fraction * 100);
        if (percent < 100 && percent < lastSamplingPercent + 5) return;
        lastSamplingPercent = percent;
        progressReporter.report(0.12 + fraction * 0.3, `Sampling field: ${percent}%`);
      });

      if (thinFilterActive) {
        const radius = params.thinSectionFilter / 2;
        if (openingIsResolvable(radius, spacing)) {
          postMessage({
            type: 'progress',
            progress: 0.44,
            message: `Removing features under ${params.thinSectionFilter}mm`,
          } as WorkerResponse);
          openField(
            field,
            [resolution + 1, resolution + 1, resolution + 1],
            spacing,
            radius,
          );
        } else {
          thinFilterSkipped = thinFilterSkippedMessage(params, spacing, resolution);
          postMessage({
            type: 'progress',
            progress: 0.44,
            message: thinFilterSkipped,
          } as WorkerResponse);
        }
      }

      // Every other field already has its holes; only the opening above needs
      // them left out of the field and cut afterwards.
      if (fieldParams !== params && objectBounds) {
        cutEscapeHolesInField(field, bounds, cells, params, objectBounds);
      }
      sealFieldBoundary(field, cells, 0);

      let lastMarchingPercent = -5;
      const rawResult = marchingCubesFromField(field, bounds, cells, 0, (frac) => {
        if (cancelled) throw new Error('Cancelled');
        const percent = Math.floor(frac * 100);
        if (percent < 100 && percent < lastMarchingPercent + 5) return;
        lastMarchingPercent = percent;
        const overallProgress = 0.45 + frac * 0.39;
        const elapsedSeconds = (performance.now() - generationStart) / 1000;
        const marchElapsedSeconds = Math.max(0, elapsedSeconds - preSecondsActual);
        if (frac > 0.02) {
          const dynamicMarchTotal = marchElapsedSeconds / frac;
          smoothedMarchSeconds = smoothedMarchSeconds * 0.7 + dynamicMarchTotal * 0.3;
        }
        const remainingSeconds = Math.max(
          0,
          preSecondsActual + smoothedMarchSeconds - elapsedSeconds
        );
        estimateLabel = formatDuration(remainingSeconds);
        progressReporter.report(
          overallProgress,
          `Marching cubes: ${percent}% (~${estimateLabel} remaining)`,
        );
      }, { vertexIds: true });

      // Whole-grid extraction: grid vertex ids replace position hashing in the
      // weld (byte-identical output); they are consumed here, never posted.
      const result = closeExtractedBoundaryLoops(rawResult).result;

      postMessage({ type: 'progress', progress: 0.95, message: 'Geometry ready' } as WorkerResponse);

      // Send generated geometry immediately. positions/normals and optional
      // surface sample buffers are transferred; validation runs separately.
      const packedSamples = packSurfaceSamples(surfaceSamples);
      const response = attachDisplayAndValidationBuffers({
        type: 'result',
        positions: result.positions,
        normals: result.normals,
        triCount: result.triCount,
        surfaceSamplePositions: packedSamples?.positions,
        surfaceSampleNormals: packedSamples?.normals,
        surfaceSampleHoleScales: packedSamples?.holeScales,
        thinFilterSkipped: thinFilterSkipped ?? undefined,
        backend: 'cpu-single',
      });
      postWorkerMessage(response, generatedResultTransferList(response));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      if (message === 'Cancelled') {
        postMessage({ type: 'progress', progress: 0, message: 'Cancelled' } as WorkerResponse);
      } else {
        postMessage({ type: 'error', message, diagnostic: failureCause(err) } as WorkerResponse);
      }
      usedKernel = kernelEngine.usable;
    } finally {
      if (msg.persistent) postMessage({ type: 'idle', keep: usedKernel } satisfies WorkerIdleMessage);
    }
  }
};
