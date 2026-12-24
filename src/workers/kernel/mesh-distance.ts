import type { MeshDistance } from '../../geometry/bvh';
import type { Vec3 } from '../../geometry/vec3';
import type { LatticeKernel } from './kernel';

/** Some triangles of a mesh as their own soup; indices outside it are ignored. */
export function subsetSoup(positions: Float32Array, triCount: number, triangles: Iterable<number>): Float32Array {
  const kept = [...triangles].filter((t) => t >= 0 && t < triCount);
  const soup = new Float32Array(kept.length * 9);
  kept.forEach((t, i) => soup.set(positions.subarray(t * 9, t * 9 + 9), i * 9));
  return soup;
}

/** An imported mesh measured by the kernel: the distances of MeshBVH, several times faster. */
export class KernelMeshDistance implements MeshDistance {
  private readonly mesh: number;
  private readonly kernel: LatticeKernel;
  private readonly positions: Float32Array;
  private readonly triCount: number;

  constructor(kernel: LatticeKernel, positions: Float32Array, triCount: number) {
    this.kernel = kernel;
    this.positions = positions;
    this.triCount = triCount;
    this.mesh = kernel.buildMesh(positions, triCount);
  }

  signedDistance(p: Vec3): number {
    return this.kernel.meshDistance(this.mesh, p[0], p[1], p[2], true);
  }

  closestDistance(x: number, y: number, z: number): number {
    return this.kernel.meshDistance(this.mesh, x, y, z, false);
  }

  subset(triangleIndices: Iterable<number>): KernelMeshDistance | null {
    const soup = subsetSoup(this.positions, this.triCount, triangleIndices);
    return soup.length > 0 ? new KernelMeshDistance(this.kernel, soup, soup.length / 9) : null;
  }

  getBounds(): { min: Vec3; max: Vec3 } {
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < this.triCount * 9; i++) {
      const value = this.positions[i];
      const axis = i % 3;
      if (value < min[axis]) min[axis] = value;
      if (value > max[axis]) max[axis] = value;
    }
    return { min, max };
  }
}
