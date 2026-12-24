import type { Vec3 } from '../../geometry/vec3';
import type { LatticeParams, SampleShape } from '../../types/project';

/** A grid of samples on a plane, in world millimetres. */
export interface CutPlane {
  /** Position of sample (0, 0). */
  origin: Vec3;
  /** Step from one sample to the next along a row, and from one row to the next. */
  u: Vec3;
  v: Vec3;
  width: number;
  height: number;
}

export interface CutPlaneScene {
  params: LatticeParams;
  generationSeed: number;
  /** Sample shape, or null to cut the imported mesh. */
  shape: SampleShape | null;
  sphereRadius: number;
  keepOutTris: readonly number[];
  keepInTris: readonly number[];
  /** One point per escape hole, as given to the full generation. */
  holeCenters: readonly Vec3[];
}

export interface CutPlaneMesh {
  key: number;
  positions: Float32Array;
  normals: Float32Array;
  triCount: number;
}

export type CutPlaneMessage =
  /** Replaces any request still running. */
  | { type: 'cut'; id: number; scene: CutPlaneScene; plane: CutPlane; meshKey: number | null; mesh?: CutPlaneMesh }
  | { type: 'cancel'; id: number };

export type CutPlaneResponse =
  | { type: 'cut'; id: number; values: Float32Array; backend: 'wasm' | 'cpu' }
  | { type: 'error'; id: number; message: string };

/** Largest plane accepted, in samples. */
export const MAX_CUT_PLANE_SAMPLES = 4096 * 4096;
