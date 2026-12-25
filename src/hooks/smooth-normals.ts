// Smooth display normals per mesh, made off the page's thread when the mesh is large.
import { creasedVertexNormals } from '../geometry/display-normals';
import { meshFinisher } from './mesh-finisher';

export interface DisplayMesh {
  positions: Float32Array;
  triCount: number;
}

/** About 10 ms of work. */
const INLINE_TRIANGLES = 24_000;

const known = new WeakMap<DisplayMesh, Float32Array>();
const underway = new WeakMap<DisplayMesh, Promise<Float32Array>>();

/** Record normals that came with the mesh. */
export function rememberSmoothNormals(mesh: DisplayMesh, normals: Float32Array): void {
  known.set(mesh, normals);
}

/** The mesh's smooth normals, if they can be had at once. */
export function readySmoothNormals(mesh: DisplayMesh): Float32Array | null {
  const ready = known.get(mesh);
  if (ready) return ready;
  if (mesh.triCount > INLINE_TRIANGLES) return null;
  const normals = creasedVertexNormals(mesh.positions, mesh.triCount);
  known.set(mesh, normals);
  return normals;
}

export function smoothNormals(mesh: DisplayMesh): Promise<Float32Array> {
  const ready = readySmoothNormals(mesh);
  if (ready) return Promise.resolve(ready);
  let work = underway.get(mesh);
  if (!work) {
    work = meshFinisher.finish(mesh.positions.slice(0, mesh.triCount * 9), mesh.triCount).then(({ vertexNormals }) => {
      known.set(mesh, vertexNormals);
      return vertexNormals;
    });
    underway.set(mesh, work);
  }
  return work;
}
