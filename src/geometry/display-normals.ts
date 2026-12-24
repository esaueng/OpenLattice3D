// Smooth shading for generated meshes. Marching cubes gives every triangle its
// own corners; corners at the same point share a normal unless the surface
// turns sharply there, so edges of the part stay crisp. Display only.

/** Surfaces that turn by more than this at a point keep separate normals. */
const CREASE_ANGLE_DEG = 38;

/** Nine values per triangle, matching `positions`. */
export function creasedVertexNormals(
  positions: Float32Array,
  triCount: number,
  creaseAngleDeg = CREASE_ANGLE_DEG,
): Float32Array {
  const corners = triCount * 3;
  const normals = new Float32Array(corners * 3);
  if (triCount === 0) return normals;

  // Area-weighted face normals, and unit ones for the angle test.
  const weighted = new Float32Array(triCount * 3);
  const unit = new Float32Array(triCount * 3);
  for (let triangle = 0; triangle < triCount; triangle++) {
    const o = triangle * 9;
    const ux = positions[o + 3] - positions[o], uy = positions[o + 4] - positions[o + 1], uz = positions[o + 5] - positions[o + 2];
    const vx = positions[o + 6] - positions[o], vy = positions[o + 7] - positions[o + 1], vz = positions[o + 8] - positions[o + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    const t = triangle * 3;
    weighted[t] = nx; weighted[t + 1] = ny; weighted[t + 2] = nz;
    if (length > 0) { unit[t] = nx / length; unit[t + 1] = ny / length; unit[t + 2] = nz / length; }
  }

  // Corners at the same point, as linked lists found through an open-addressing
  // table over the coordinates' bits. Neighbouring triangles repeat them exactly.
  const bits = new Int32Array(positions.buffer, positions.byteOffset, corners * 3);
  let capacity = 1;
  while (capacity < corners) capacity *= 2;
  const mask = capacity * 2 - 1;
  const slots = new Int32Array(capacity * 2).fill(-1);
  const nextCorner = new Int32Array(corners).fill(-1);
  const head = new Int32Array(corners);
  // -0 and 0 are the same place.
  const key = (value: number) => (value === -0x80000000 ? 0 : value);
  for (let corner = 0; corner < corners; corner++) {
    const o = corner * 3;
    const a = key(bits[o]), b = key(bits[o + 1]), c = key(bits[o + 2]);
    let hash = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b) ^ Math.imul(c, 0xc2b2ae35);
    hash ^= hash >>> 15;
    let slot = hash & mask;
    for (;;) {
      const first = slots[slot];
      if (first < 0) { slots[slot] = corner; head[corner] = corner; break; }
      const f = first * 3;
      if (key(bits[f]) === a && key(bits[f + 1]) === b && key(bits[f + 2]) === c) {
        head[corner] = first;
        nextCorner[corner] = nextCorner[first];
        nextCorner[first] = corner;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }

  const minimum = Math.cos((creaseAngleDeg * Math.PI) / 180);
  for (let corner = 0; corner < corners; corner++) {
    const own = Math.floor(corner / 3) * 3;
    let x = 0, y = 0, z = 0;
    for (let other = head[corner]; other >= 0; other = nextCorner[other]) {
      const t = Math.floor(other / 3) * 3;
      if (unit[own] * unit[t] + unit[own + 1] * unit[t + 1] + unit[own + 2] * unit[t + 2] < minimum) continue;
      x += weighted[t]; y += weighted[t + 1]; z += weighted[t + 2];
    }
    const length = Math.hypot(x, y, z);
    const o = corner * 3;
    if (length > 0) {
      normals[o] = x / length; normals[o + 1] = y / length; normals[o + 2] = z / length;
    } else {
      normals[o] = unit[own]; normals[o + 1] = unit[own + 1]; normals[o + 2] = unit[own + 2];
    }
  }
  return normals;
}
