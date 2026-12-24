// Imported meshes are immutable in the store, so object identity names a mesh.
// Workers that keep a mesh between calls compare these keys instead of vertices.
const keys = new WeakMap<object, number>();
let last = 0;

export function meshKeyFor(mesh: object): number {
  let key = keys.get(mesh);
  if (key === undefined) keys.set(mesh, key = ++last);
  return key;
}
