// Prepares a generated mesh for the screen: smooth normals and its volume, then,
// for drafts that stay up long enough to read, how many pieces and voids it has.
import { creasedVertexNormals } from '../geometry/display-normals';
import { meshVolumeMm3 } from '../geometry/mesh-stats';
import { checkTopology } from '../geometry/validation';
import { compileKernel, LatticeKernel } from './kernel/kernel';

export interface FinishRequest {
  id: number;
  positions: Float32Array;
  triCount: number;
  /** Also count pieces and sealed voids: at once, or when no newer mesh has arrived for a moment. */
  topology: 'none' | 'now' | 'when-idle';
}

export interface MeshTopology {
  closed: boolean;
  bodies: number;
  voids: number;
}

export type FinishResponse =
  | { type: 'finished'; id: number; positions: Float32Array; vertexNormals: Float32Array; volumeMm3: number }
  | { type: 'topology'; id: number; topology: MeshTopology }
  | { type: 'failed'; id: number };

const TOPOLOGY_DELAY_MS = 220;

let kernel: Promise<LatticeKernel | null> | null = null;
let pending: ReturnType<typeof setTimeout> | undefined;

function loadKernel(): Promise<LatticeKernel | null> {
  kernel ??= compileKernel().then((module) => (module ? new LatticeKernel(module) : null), () => null);
  return kernel;
}

async function countTopology(id: number, positions: Float32Array, triCount: number): Promise<void> {
  const mesh = { positions, normals: new Float32Array(0), triCount };
  const native = await loadKernel();
  let checked: ReturnType<typeof checkTopology>;
  try {
    checked = checkTopology(mesh, native ? (p, n) => native.census(p, n) : undefined);
  } catch {
    // The kernel ran out of its memory, for example.
    checked = checkTopology(mesh);
  }
  const { manifold, disconnected } = checked;
  post({
    type: 'topology',
    id,
    topology: { closed: manifold.passed, bodies: disconnected.fragmentCount, voids: disconnected.voidCount },
  });
}

function post(response: FinishResponse, transfer: Transferable[] = []): void {
  self.postMessage(response, { transfer });
}

self.onmessage = ({ data }: MessageEvent<FinishRequest>) => {
  const { id, positions, triCount, topology } = data;
  try {
    if (topology === 'when-idle') clearTimeout(pending);
    const vertexNormals = creasedVertexNormals(positions, triCount);
    const volumeMm3 = meshVolumeMm3({ positions, triCount });
    if (topology !== 'none') {
      const copy = positions.slice();
      const count = () => void countTopology(id, copy, triCount).catch(() => undefined);
      if (topology === 'now') setTimeout(count, 0);
      else pending = setTimeout(count, TOPOLOGY_DELAY_MS);
    }
    post({ type: 'finished', id, positions, vertexNormals, volumeMm3 }, [positions.buffer, vertexNormals.buffer]);
  } catch {
    post({ type: 'failed', id });
  }
};
