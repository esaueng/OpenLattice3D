// three.js geometry for the meshes the stage shows.
import { useEffect, useMemo } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { MarchingCubesResult } from '../../geometry/marching-cubes';
import {
  generateCapsuleMesh,
  generateCubeMesh,
  generateCylinderMesh,
  generateSphereMesh,
  generateTorusMesh,
} from '../../geometry/mesh-analysis';
import type { TriangleMesh } from '../../geometry/stl-parser';
import { readySmoothNormals, smoothNormals, type DisplayMesh } from '../../hooks/smooth-normals';
import type { SampleShape } from '../../types/project';
import { createResultResourceCache } from './result-geometry-cache';

const boundsCache = new WeakMap<DisplayMesh, THREE.Box3>();

/** Bounds of a mesh, measured once; several views ask for them. Do not modify. */
export function meshBounds(mesh: DisplayMesh): THREE.Box3 {
  const cached = boundsCache.get(mesh);
  if (cached) return cached;
  const { positions } = mesh;
  let [minX, minY, minZ, maxX, maxY, maxZ] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const box = new THREE.Box3(new THREE.Vector3(minX, minY, minZ), new THREE.Vector3(maxX, maxY, maxZ));
  boundsCache.set(mesh, box);
  return box;
}

export function buildDisplayGeometry(mesh: DisplayMesh): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  const smooth = readySmoothNormals(mesh);
  if (smooth) geometry.setAttribute('normal', new THREE.BufferAttribute(smooth, 3));
  else geometry.computeVertexNormals();
  // Known already; three.js would scan every vertex again. The sphere round the
  // box is a little larger than the tightest one, which only makes culling cautious.
  geometry.boundingBox = meshBounds(mesh).clone();
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
  return geometry;
}

/** Replace faceted normals with smooth ones; resolves to whether anything changed. */
async function smoothGeometry(geometry: THREE.BufferGeometry, mesh: DisplayMesh): Promise<boolean> {
  const current = geometry.getAttribute('normal') as THREE.BufferAttribute;
  const normals = await smoothNormals(mesh).catch(() => null);
  if (!normals || current.array === normals) return false;
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return true;
}

// One geometry per mesh, shared by every view, so switching views or dragging
// the cut never rebuilds 100 MB of attributes. Entries live while a view holds
// them or while their mesh is still current (see useRetainedMeshes).
const geometryCache = createResultResourceCache<DisplayMesh, THREE.BufferGeometry>(buildDisplayGeometry);

/** Display geometry of a mesh, held for as long as the caller is mounted. */
export function useDisplayGeometry(mesh: DisplayMesh): THREE.BufferGeometry {
  const invalidate = useThree((state) => state.invalidate);
  const geometry = useMemo(() => geometryCache.get(mesh), [mesh]);
  useEffect(() => geometryCache.acquire(mesh, geometry), [mesh, geometry]);
  useEffect(() => {
    let wanted = true;
    void smoothGeometry(geometry, mesh).then((changed) => { if (wanted && changed) invalidate(); });
    return () => { wanted = false; };
  }, [geometry, invalidate, mesh]);
  return geometry;
}

/** Keep the geometry of these meshes between views; everything else goes with its last view. */
export function useRetainedMeshes(...meshes: (MarchingCubesResult | TriangleMesh | null | undefined)[]): void {
  const [first, second, third, fourth] = meshes;
  useEffect(() => geometryCache.setLive([first, second, third, fourth]), [first, second, third, fourth]);
  useEffect(() => () => geometryCache.setLive([]), []);
}

const sampleMeshes = new Map<string, TriangleMesh>();

/** The outline of a sample part, round enough to look round. */
export function sampleMesh(shape: SampleShape, radius: number): TriangleMesh {
  const key = `${shape}:${radius}`;
  let mesh = sampleMeshes.get(key);
  if (!mesh) {
    switch (shape) {
      case 'sphere': mesh = generateSphereMesh(radius, 72); break;
      case 'cube': mesh = generateCubeMesh(30); break;
      case 'cylinder': mesh = generateCylinderMesh(15, 40, 144); break;
      case 'torus': mesh = generateTorusMesh(20, 8, 144, 64); break;
      case 'capsule': mesh = generateCapsuleMesh(12, 30, 96); break;
    }
    sampleMeshes.clear();
    sampleMeshes.set(key, mesh);
  }
  return mesh;
}

export function useDisposable<T extends { dispose: () => void }>(resource: T): T {
  useEffect(() => () => resource.dispose(), [resource]);
  return resource;
}
