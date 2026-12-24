import { describe, expect, it } from 'vitest';
import { creasedVertexNormals } from './display-normals';
import { marchingCubes } from './marching-cubes';
import { generateCubeMesh } from './mesh-analysis';
import { sampleShapeBounds, sampleShapeObjectSdf } from './sample-shapes';

describe('display normals', () => {
  it('follow a sphere more closely than its flat triangles do', () => {
    const mesh = marchingCubes(sampleShapeObjectSdf('sphere', 25), sampleShapeBounds('sphere', 25, 2), 32);
    const normals = creasedVertexNormals(mesh.positions, mesh.triCount);
    const meanAngle = (normalAt: (corner: number) => ArrayLike<number>) => {
      let sum = 0;
      for (let corner = 0; corner < mesh.triCount * 3; corner++) {
        const [x, y, z] = mesh.positions.subarray(corner * 3);
        const n = normalAt(corner);
        sum += Math.acos(Math.min(1, (n[0] * x + n[1] * y + n[2] * z) / Math.hypot(x, y, z)));
      }
      return sum / (mesh.triCount * 3) * 180 / Math.PI;
    };
    const smooth = meanAngle((corner) => normals.subarray(corner * 3, corner * 3 + 3));
    const flat = meanAngle((corner) => mesh.normals.subarray(Math.floor(corner / 3) * 3));
    expect(smooth).toBeLessThan(flat / 2);
  });

  it('keep the edges of a cube sharp', () => {
    const cube = generateCubeMesh(30);
    const normals = creasedVertexNormals(cube.positions, cube.triCount);
    for (let corner = 0; corner < cube.triCount * 3; corner++) {
      const face = cube.normals.subarray(Math.floor(corner / 3) * 3);
      for (let k = 0; k < 3; k++) expect(normals[corner * 3 + k]).toBeCloseTo(face[k], 6);
    }
  });

  it('treats 0 and -0 as one place and leaves degenerate triangles finite', () => {
    // Two triangles sharing the origin, written with different signs of zero.
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, -0, -0, -0, -1, 0, 0, 0, -1, 0.2, 5, 5, 5, 5, 5, 5, 5, 5, 5]);
    const normals = creasedVertexNormals(positions, 3);
    expect(Array.from(normals.subarray(0, 3))).toEqual(Array.from(normals.subarray(9, 12)));
    expect(Array.from(normals).every(Number.isFinite)).toBe(true);
  });
});
