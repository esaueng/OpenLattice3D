import type { Vec3 } from '../../geometry/vec3';
import type { FailureCause } from '../../utils/failure-cause';
import type { KernelSamples } from './kernel';

/** Packed triangles. `key` lets a worker keep a mesh between runs. */
export interface PackedMesh {
  key: number;
  bytes: Uint8Array;
}

/** What a run asks of each tile: its triangles, or the field it samples. */
export type KernelTileOutput = 'mesh' | 'samples';

export interface KernelRun {
  config: Float64Array;
  frame: Float64Array;
  gridCells: Vec3;
  mesh: PackedMesh | null;
  keepIn: Uint8Array | null;
  keepOut: Uint8Array | null;
  output: KernelTileOutput;
}

export type KernelTileRequest =
  | { type: 'module'; module: WebAssembly.Module }
  /** Free the imported mesh and everything else held for earlier runs. */
  | { type: 'release' }
  /** `mesh.bytes` is absent when this worker already holds the mesh with that key. */
  | { type: 'run'; runId: number; run: Omit<KernelRun, 'mesh'> & { mesh: { key: number; bytes?: Uint8Array } | null } }
  | { type: 'tile'; runId: number; tileId: number; origin: Vec3; cells: Vec3 };

export interface KernelTileResult {
  type: 'tile';
  runId: number;
  tileId: number;
  triCount: number;
  positions: Float32Array;
  normals: Float32Array;
  vertexNormals: Float32Array;
  /** Present for `samples` runs, which leave the mesh empty. */
  samples?: KernelSamples;
}

export type KernelTileResponse =
  | KernelTileResult
  | { type: 'error'; runId: number; message: string; diagnostic?: FailureCause };
