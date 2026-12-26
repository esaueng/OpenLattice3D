// Runs tiles on one kernel instance, independent of worker globals so that it
// can be tested in Node.
import { failureCause } from '../../utils/failure-cause';
import type { Vec3 } from '../../geometry/vec3';
import { LatticeKernel } from './kernel';
import type { KernelTileOutput, KernelTileRequest, KernelTileResponse } from './tile-messages';

type Post = (message: KernelTileResponse, transfer: Transferable[]) => void;

export class KernelTileRunner {
  private module: WebAssembly.Module | null = null;
  private kernel: LatticeKernel | null = null;
  private mesh = { key: -1, pointer: 0 };
  private keeps: number[] = [];
  private scene = 0;
  private run: { id: number; frame: Float64Array; gridCells: Vec3; output: KernelTileOutput } | null = null;
  private readonly post: Post;

  constructor(post: Post) {
    this.post = post;
  }

  handle(message: KernelTileRequest): void {
    try {
      if (message.type === 'module') {
        this.module = message.module;
        this.reset();
      } else if (message.type === 'release') this.reset();
      else if (message.type === 'run') this.startRun(message);
      else this.runTile(message);
    } catch (error: unknown) {
      const text = error instanceof Error ? error.message : 'Unknown kernel tile error';
      this.post({ type: 'error', runId: 'runId' in message ? message.runId : -1, message: text, diagnostic: failureCause(error) }, []);
    }
  }

  /** A new instance: the memory of one that held a large mesh never shrinks. */
  private reset(): void {
    this.kernel = this.module && new LatticeKernel(this.module);
    this.mesh = { key: -1, pointer: 0 };
    this.keeps = [];
    this.scene = 0;
    this.run = null;
  }

  private startRun({ runId, run: next }: Extract<KernelTileRequest, { type: 'run' }>): void {
    const kernel = this.kernel;
    if (!kernel) throw new Error('Kernel tile worker has no module');
    if (this.scene) kernel.freeScene(this.scene);
    this.scene = 0;
    for (const pointer of this.keeps.splice(0)) kernel.release(pointer);
    if (next.mesh?.bytes) {
      kernel.release(this.mesh.pointer);
      this.mesh = { key: next.mesh.key, pointer: kernel.loadMesh(next.mesh.bytes) };
    }
    if (next.mesh && next.mesh.key !== this.mesh.key) throw new Error('Kernel tile worker is missing its mesh');
    const load = (bytes: Uint8Array | null) => {
      if (!bytes) return 0;
      const pointer = kernel.loadMesh(bytes);
      this.keeps.push(pointer);
      return pointer;
    };
    const keepIn = load(next.keepIn);
    const keepOut = load(next.keepOut);
    this.scene = kernel.createScene(next.config, next.mesh ? this.mesh.pointer : 0, keepIn, keepOut);
    this.run = { id: runId, frame: next.frame, gridCells: next.gridCells, output: next.output };
  }

  private runTile({ runId, tileId, origin, cells }: Extract<KernelTileRequest, { type: 'tile' }>): void {
    const { kernel, run } = this;
    if (!kernel || run?.id !== runId) throw new Error('Kernel tile worker received a tile outside its run');
    const place = { grid: run.gridCells, origin, cells };
    if (run.output === 'samples') {
      const samples = kernel.sampleTile(this.scene, run.frame, place);
      const empty = new Float32Array(0);
      this.post(
        { type: 'tile', runId, tileId, triCount: 0, positions: empty, normals: empty, vertexNormals: empty, samples },
        [samples.signs.buffer as ArrayBuffer, samples.beside.buffer as ArrayBuffer, samples.values.buffer as ArrayBuffer],
      );
      return;
    }
    const mesh = kernel.extractTile(this.scene, run.frame, place);
    this.post(
      { type: 'tile', runId, tileId, ...mesh },
      [mesh.positions.buffer as ArrayBuffer, mesh.normals.buffer as ArrayBuffer, mesh.vertexNormals.buffer as ArrayBuffer],
    );
  }
}
