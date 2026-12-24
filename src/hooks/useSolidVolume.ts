import { useMemo } from 'react';
import { useStore } from '../store/useStore';
import { sourceSolidVolumeMm3 } from '../utils/part-statistics';

/** Volume of the part before it was filled with a lattice, or null when an open mesh leaves it undefined. */
export function useSolidVolume(): number | null {
  const originalMesh = useStore((s) => s.originalMesh);
  const meshInfo = useStore((s) => s.meshInfo);
  const sampleShape = useStore((s) => s.sampleShape);
  const sphereRadius = useStore((s) => s.sphereRadius);
  return useMemo(
    () => sourceSolidVolumeMm3({ originalMesh, meshInfo, sampleShape, sphereRadius }),
    [meshInfo, originalMesh, sampleShape, sphereRadius],
  );
}
