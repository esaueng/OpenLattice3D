// Evaluates the material field on one plane, for a live cut view.
//
// Works through the plane in strips and looks for messages between them, so a
// cancelled cut stops within a strip.
import { MeshBVH } from '../../geometry/bvh';
import { escapeHolesSdf, shouldApplyEscapeHoles } from '../../geometry/escape-holes';
import { buildCombinedSDF, buildSampleShapeLattice } from '../../geometry/lattice';
import type { CutPlane, CutPlaneMesh, CutPlaneMessage, CutPlaneResponse, CutPlaneScene } from './cut-plane-types';
import { compileKernel, KERNEL_TILE_SAMPLES, LatticeKernel } from './kernel';
import { subsetSoup } from './mesh-distance';
import { encodeScene, kernelSupports } from './scene';

const post = self.postMessage.bind(self) as (message: CutPlaneResponse, transfer?: Transferable[]) => void;

let latest = 0;
let mesh: CutPlaneMesh | null = null;
let packedMesh = { key: -1, pointer: 0 };
let bvh: { key: number; tree: MeshBVH } | null = null;
let kernelPromise: Promise<LatticeKernel | null> | null = null;

const loadKernel = () => (kernelPromise ??= compileKernel().then((module) => module && new LatticeKernel(module), () => null));

/** Lets queued messages run; unlike a timer, without a minimum delay. */
const channel = new MessageChannel();
const waiting: (() => void)[] = [];
channel.port1.onmessage = () => waiting.shift()?.();
const yieldToMessages = () => new Promise<void>((resolve) => {
  waiting.push(resolve);
  channel.port2.postMessage(null);
});

type StripSampler = { rows: number; sample: (from: number, to: number) => Float32Array; finish: () => void };

function kernelStrips(kernel: LatticeKernel, scene: CutPlaneScene, plane: CutPlane): StripSampler {
  const owned: number[] = [];
  const load = (triangles: readonly number[]) => {
    const soup = mesh && triangles.length > 0 ? subsetSoup(mesh.positions, mesh.triCount, triangles) : null;
    if (!soup || soup.length === 0) return 0;
    const pointer = kernel.buildMesh(soup, soup.length / 9);
    owned.push(pointer);
    return pointer;
  };
  let object = 0;
  if (!scene.shape && mesh) {
    if (packedMesh.key !== mesh.key) {
      kernel.release(packedMesh.pointer);
      packedMesh = { key: -1, pointer: 0 };
      packedMesh = { key: mesh.key, pointer: kernel.buildMesh(mesh.positions, mesh.triCount) };
    }
    object = packedMesh.pointer;
  }
  const config = encodeScene(
    scene.params,
    scene.generationSeed,
    scene.shape ? { kind: 'shape', shape: scene.shape, sphereRadius: scene.sphereRadius } : { kind: 'mesh' },
    scene.holeCenters,
  );
  const pointer = kernel.createScene(
    config, object, scene.shape ? 0 : load(scene.keepInTris), scene.shape ? 0 : load(scene.keepOutTris),
  );
  const frame = new Float64Array([...plane.origin, ...plane.u, ...plane.v, 0, 0, 0]);
  const band = 1.5 * Math.max(Math.hypot(...plane.u), Math.hypot(...plane.v));
  return {
    rows: KERNEL_TILE_SAMPLES,
    sample: (from, to) => kernel.samplePlane(pointer, frame, plane.width, from, to, band),
    finish: () => {
      kernel.freeScene(pointer);
      for (const one of owned) kernel.release(one);
    },
  };
}

/** The same field, point by point, where the kernel cannot run. */
function typescriptStrips(scene: CutPlaneScene, plane: CutPlane): StripSampler {
  // Holes come from the request, not from the field builders' own placement.
  const params = { ...scene.params, escapeHoles: false };
  const holes = shouldApplyEscapeHoles(scene.params) ? scene.holeCenters : [];
  let sdf: (x: number, y: number, z: number) => number;
  if (scene.shape) {
    sdf = buildSampleShapeLattice(scene.shape, scene.sphereRadius, params, scene.generationSeed);
  } else {
    const source = mesh!;
    if (bvh?.key !== source.key) bvh = { key: source.key, tree: new MeshBVH(source.positions, source.normals, source.triCount) };
    sdf = buildCombinedSDF({
      bvh: bvh.tree,
      params,
      generationSeed: scene.generationSeed,
      keepOutTris: new Set(scene.keepOutTris),
      keepInTris: new Set(scene.keepInTris),
    });
  }
  const { origin, u, v, width } = plane;
  return {
    rows: 1,
    sample: (from, to) => {
      const out = new Float32Array(width * (to - from));
      for (let j = from, at = 0; j < to; j++) {
        for (let i = 0; i < width; i++, at++) {
          const x = origin[0] + i * u[0] + j * v[0];
          const y = origin[1] + i * u[1] + j * v[1];
          const z = origin[2] + i * u[2] + j * v[2];
          const value = sdf(x, y, z);
          out[at] = holes.length === 0
            ? value
            : Math.max(value, -escapeHolesSdf(x, y, z, holes, params.escapeHoleAxis, params.escapeHoleDiameter));
        }
      }
      return out;
    },
    finish: () => undefined,
  };
}

async function cut(message: Extract<CutPlaneMessage, { type: 'cut' }>): Promise<void> {
  const { id, scene, plane } = message;
  const kernel = kernelSupports(scene.params) ? await loadKernel() : null;
  if (latest !== id) return;
  if (!scene.shape && mesh?.key !== message.meshKey) throw new Error('The cut plane has no mesh to cut');
  const strips = kernel ? kernelStrips(kernel, scene, plane) : typescriptStrips(scene, plane);
  try {
    const values = new Float32Array(plane.width * plane.height);
    for (let from = 0; from < plane.height; from += strips.rows) {
      if (from > 0) {
        await yieldToMessages();
        if (latest !== id) return;
      }
      values.set(strips.sample(from, Math.min(plane.height, from + strips.rows)), from * plane.width);
    }
    post({ type: 'cut', id, values, backend: kernel ? 'wasm' : 'cpu' }, [values.buffer]);
  } finally {
    strips.finish();
  }
}

self.onmessage = (event: MessageEvent<CutPlaneMessage>) => {
  const message = event.data;
  if (message.type === 'cancel') {
    if (latest === message.id) latest = 0;
    return;
  }
  latest = message.id;
  if (message.mesh) mesh = message.mesh;
  cut(message).catch((error: unknown) => {
    const text = error instanceof Error && error.message ? error.message : 'The cut plane could not be evaluated';
    post({ type: 'error', id: message.id, message: text });
  });
};
