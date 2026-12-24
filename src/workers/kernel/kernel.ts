// Typed wrapper around the WebAssembly geometry kernel (kernel/, Rust).
//
// The kernel has no imports and no threads: each worker has its own instance
// and memory. Results are copied out, because the next call reuses the memory.
import type { MeshCensus } from '../../geometry/mesh-topology';
import type { Vec3 } from '../../geometry/vec3';

interface KernelExports {
  memory: WebAssembly.Memory;
  alloc(bytes: number): number;
  release(pointer: number): void;
  mesh_build(positions: number, triangles: number): number;
  mesh_bytes(mesh: number): number;
  mesh_distance(mesh: number, x: number, y: number, z: number, signed: number): number;
  mesh_census(positions: number, triangles: number): number;
  scene_new(config: number, length: number, mesh: number, keepIn: number, keepOut: number): number;
  scene_free(scene: number): void;
  tile_extract(scene: number, frame: number, place: number): number;
  tile_signs(scene: number, frame: number, place: number): number;
  tile_output(which: number): number;
  plane_sample(scene: number, frame: number, width: number, from: number, to: number, band: number): number;
}

/** Cells per axis of one kernel tile: 32 samples, so rows are single machine words. */
export const KERNEL_TILE_CELLS = 31;
export const KERNEL_TILE_SAMPLES = KERNEL_TILE_CELLS + 1;

export interface KernelTilePlace {
  /** Cells per axis of the whole grid; its outer faces are sealed. */
  grid: Vec3;
  origin: Vec3;
  cells: Vec3;
}

export interface KernelMesh {
  positions: Float32Array;
  normals: Float32Array;
  /** The face normal of each corner, nine numbers per triangle. */
  vertexNormals: Float32Array;
  triCount: number;
}

/**
 * Compile the shipped kernel, or resolve to null where it cannot run: no
 * WebAssembly SIMD, or a content security policy that forbids it. Callers then
 * keep using the TypeScript path.
 */
export async function compileKernel(): Promise<WebAssembly.Module | null> {
  if (typeof WebAssembly !== 'object') return null;
  try {
    const response = await fetch(new URL('./lattice-kernel.wasm', import.meta.url));
    if (!response.ok) return null;
    return await WebAssembly.compile(await response.arrayBuffer());
  } catch {
    return null;
  }
}

export class LatticeKernel {
  private readonly wasm: KernelExports;
  private readonly frame: number;
  private readonly place: number;

  constructor(module: WebAssembly.Module) {
    this.wasm = new WebAssembly.Instance(module).exports as unknown as KernelExports;
    this.frame = this.address(this.wasm.alloc(12 * 8));
    this.place = this.address(this.wasm.alloc(9 * 4));
  }

  /** Pointers come back as signed 32-bit numbers. */
  private address(pointer: number): number {
    const address = pointer >>> 0;
    if (address === 0) throw new Error('The geometry kernel rejected its input');
    return address;
  }

  private put(data: Float32Array | Float64Array | Uint8Array): number {
    const pointer = this.address(this.wasm.alloc(data.byteLength));
    new Uint8Array(this.wasm.memory.buffer, pointer, data.byteLength)
      .set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return pointer;
  }

  private floats(pointer: number, length: number): Float32Array<ArrayBuffer> {
    return new Float32Array(this.wasm.memory.buffer as ArrayBuffer, pointer >>> 0, length).slice();
  }

  /** Pack triangles for distance queries. The bytes can be loaded by any instance. */
  packMesh(positions: Float32Array, triCount: number, share: boolean): Uint8Array {
    const mesh = this.buildMesh(positions, triCount);
    const bytes = this.wasm.mesh_bytes(mesh) >>> 0;
    const packed = new Uint8Array(share ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes));
    packed.set(new Uint8Array(this.wasm.memory.buffer, mesh, bytes));
    this.wasm.release(mesh);
    return packed;
  }

  loadMesh(packed: Uint8Array): number {
    return this.put(packed);
  }

  /** Pack and keep a mesh in this instance. */
  buildMesh(positions: Float32Array, triCount: number): number {
    const soup = this.put(positions.subarray(0, triCount * 9));
    const mesh = this.address(this.wasm.mesh_build(soup, triCount));
    this.wasm.release(soup);
    return mesh;
  }

  /** Distance in mm from a point to a loaded mesh; `signed` makes it negative inside. */
  meshDistance(mesh: number, x: number, y: number, z: number, signed: boolean): number {
    return this.wasm.mesh_distance(mesh, x, y, z, signed ? 1 : 0);
  }

  release(pointer: number): void {
    if (pointer !== 0) this.wasm.release(pointer);
  }

  /** Mesh arguments are `loadMesh` pointers, or 0 for none; they must outlive the scene. */
  createScene(config: Float64Array, mesh = 0, keepIn = 0, keepOut = 0): number {
    const pointer = this.put(config);
    const scene = this.wasm.scene_new(pointer, config.length, mesh, keepIn, keepOut);
    this.wasm.release(pointer);
    return this.address(scene);
  }

  freeScene(scene: number): void {
    this.wasm.scene_free(scene);
  }

  private setTile(frame: Float64Array, place: KernelTilePlace): void {
    new Float64Array(this.wasm.memory.buffer, this.frame, 12).set(frame);
    new Int32Array(this.wasm.memory.buffer, this.place, 9).set([...place.grid, ...place.origin, ...place.cells]);
  }

  /** Surface triangles of one tile, wound outward, with unit face normals. */
  extractTile(scene: number, frame: Float64Array, place: KernelTilePlace): KernelMesh {
    this.setTile(frame, place);
    const triCount = this.wasm.tile_extract(scene, this.frame, this.place) >>> 0;
    return {
      positions: this.floats(this.wasm.tile_output(0), triCount * 9),
      normals: this.floats(this.wasm.tile_output(1), triCount * 3),
      vertexNormals: this.floats(this.wasm.tile_output(2), triCount * 9),
      triCount,
    };
  }

  /** One bit per sample, set inside the material: 32 samples per word, 32 words per layer. */
  tileSigns(scene: number, frame: Float64Array, place: KernelTilePlace): Uint32Array {
    this.setTile(frame, place);
    const pointer = this.wasm.tile_signs(scene, this.frame, this.place) >>> 0;
    return new Uint32Array(this.wasm.memory.buffer, pointer, KERNEL_TILE_SAMPLES ** 2).slice();
  }

  /**
   * Field values on rows `from .. to` of a plane, in mm and negative inside.
   * Exact wherever |value| <= `band`; beyond that only the sign is meaningful.
   */
  samplePlane(scene: number, frame: Float64Array, width: number, from: number, to: number, band: number): Float32Array {
    new Float64Array(this.wasm.memory.buffer, this.frame, 12).set(frame);
    return this.floats(this.wasm.plane_sample(scene, this.frame, width, from, to, band), width * (to - from));
  }

  /** Edge defects and components, by the same rules as mesh-topology.ts. */
  census(positions: Float32Array, triCount: number): MeshCensus {
    const soup = this.put(positions.subarray(0, triCount * 9));
    const pointer = this.address(this.wasm.mesh_census(soup, triCount));
    this.wasm.release(soup);
    const [boundaryEdges, nonManifoldEdges, components] = new Float64Array(this.wasm.memory.buffer, pointer, 3);
    return {
      boundaryEdges,
      nonManifoldEdges,
      volumes: new Float64Array(this.wasm.memory.buffer, pointer + 24, components).slice(),
    };
  }
}
