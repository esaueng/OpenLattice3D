// What stands on the stage: the part, cut or whole, and the marks around it.
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import * as THREE from 'three';
import { computeTriangleCentroids, facesWithinBrush } from '../../geometry/constraint-painting';
import { resolveEscapeHoleCenters, shouldApplyEscapeHoles } from '../../geometry/escape-holes';
import type { TriangleMesh } from '../../geometry/stl-parser';
import type { DisplayMesh } from '../../hooks/smooth-normals';
import type { ViewMode } from '../../store/useStore';
import type { LatticeParams, SelectionMode } from '../../types/project';
import { KEEP_IN_COLOR, KEEP_OUT_COLOR } from '../face-colors';
import { BODY_COLOR, bodyMaterial, CutOpening, setBody, setCut, SOURCE_COLOR, XRAY_COLOR, xrayMaterial } from './cut-material';
import { buildDisplayGeometry, useDisplayGeometry, useDisposable } from './display-geometry';

/** Depth at which cavities reach their darkest, as a share of the part's size. */
const SHADE_REACH = 0.2;

function useOpeningPass(material: THREE.ShaderMaterial | null, solid: THREE.BufferGeometry | null, plane: THREE.Plane | null) {
  const opening = useDisposable(useMemo(() => new CutOpening(), []));
  // Rendering here replaces R3F's own render call, so the mask is ready first.
  useFrame(({ gl, scene, camera }) => {
    if (material && plane) opening.render(gl, camera, solid, plane, material);
    gl.render(scene, camera);
  }, 1);
}

/** The lattice, or the solid part while there is none. */
export function PartView({ mesh, solid, view, plane, hasLattice, backdrop, onPlaceHole }: {
  mesh: DisplayMesh;
  /** The part without its lattice; decides where the cut opens it. */
  solid: DisplayMesh;
  view: ViewMode;
  plane: THREE.Plane;
  hasLattice: boolean;
  backdrop: 'light' | 'dark';
  onPlaceHole?: (point: [number, number, number]) => void;
}) {
  const invalidate = useThree((state) => state.invalidate);
  const geometry = useDisplayGeometry(mesh);
  const solidGeometry = useDisplayGeometry(solid);
  const body = useDisposable(useMemo(() => bodyMaterial(), []));
  const xray = useDisposable(useMemo(() => xrayMaterial(), []));
  const cutting = view === 'cross_section';
  const seeThrough = view === 'xray' && hasLattice;

  useEffect(() => {
    setCut(body, cutting ? plane : null);
    setBody(body, hasLattice ? BODY_COLOR : SOURCE_COLOR, (solidGeometry.boundingSphere?.radius ?? 25) * 2 * SHADE_REACH);
    invalidate();
  }, [body, cutting, hasLattice, invalidate, plane, solidGeometry]);
  useEffect(() => {
    (xray.uniforms.uBody.value as THREE.Color).set(XRAY_COLOR[backdrop]);
    invalidate();
  }, [backdrop, invalidate, xray]);
  useOpeningPass(body, solidGeometry, cutting ? plane : null);

  const placeHole = onPlaceHole && ((event: ThreeEvent<PointerEvent>) => {
    event.stopPropagation();
    onPlaceHole([event.point.x, event.point.y, event.point.z]);
  });
  return <mesh geometry={geometry} material={seeThrough ? xray : body} onPointerDown={placeHole} />;
}

const FACE_COLORS = {
  plain: new THREE.Color(SOURCE_COLOR),
  keepOut: new THREE.Color(KEEP_OUT_COLOR),
  keepIn: new THREE.Color(KEEP_IN_COLOR),
};

/** The imported part with its painted faces, taking the brush and hole clicks. */
export function PaintView({ mesh, keepOutTris, keepInTris, selectionMode, brushRadius, onPaint, onStrokeStart, onStrokeEnd, onPaintingChange, onPlaceHole }: {
  mesh: TriangleMesh;
  keepOutTris: ReadonlySet<number>;
  keepInTris: ReadonlySet<number>;
  selectionMode: SelectionMode;
  brushRadius: number;
  onPaint: (triIndices: number[], additive: boolean) => void;
  onStrokeStart: () => void;
  onStrokeEnd: () => void;
  onPaintingChange: (painting: boolean) => void;
  onPlaceHole: (point: [number, number, number]) => void;
}) {
  const invalidate = useThree((state) => state.invalidate);
  const paintingRef = useRef(false);
  const geometry = useDisposable(useMemo(() => {
    const next = buildDisplayGeometry(mesh);
    next.setAttribute('color', new THREE.BufferAttribute(new Float32Array(mesh.triCount * 9), 3));
    return next;
  }, [mesh]));
  const material = useDisposable(useMemo(() => bodyMaterial({ painted: true }), []));
  const centroids = useMemo(() => computeTriangleCentroids(mesh), [mesh]);
  useOpeningPass(null, null, null);

  useEffect(() => {
    const attribute = geometry.getAttribute('color') as THREE.BufferAttribute;
    const colors = attribute.array as Float32Array;
    for (let triangle = 0; triangle < mesh.triCount; triangle++) {
      const { r, g, b } = keepOutTris.has(triangle)
        ? FACE_COLORS.keepOut
        : keepInTris.has(triangle) ? FACE_COLORS.keepIn : FACE_COLORS.plain;
      for (let offset = triangle * 9; offset < triangle * 9 + 9; offset += 3) {
        colors[offset] = r;
        colors[offset + 1] = g;
        colors[offset + 2] = b;
      }
    }
    attribute.needsUpdate = true;
    invalidate();
  }, [geometry, invalidate, keepInTris, keepOutTris, mesh.triCount]);

  const paintAt = useCallback((event: ThreeEvent<PointerEvent>) => {
    if (event.faceIndex == null) return;
    const faces = facesWithinBrush(mesh, centroids, [event.point.x, event.point.y, event.point.z], event.faceIndex, brushRadius);
    onPaint(faces, selectionMode !== 'erase' && !event.altKey);
  }, [brushRadius, centroids, mesh, onPaint, selectionMode]);

  const handlePointerDown = (event: ThreeEvent<PointerEvent>) => {
    if (selectionMode === 'none') return;
    event.stopPropagation();
    if (selectionMode === 'place_hole') {
      onPlaceHole([event.point.x, event.point.y, event.point.z]);
      return;
    }
    paintingRef.current = true;
    onStrokeStart();
    onPaintingChange(true);
    paintAt(event);
  };
  const handlePointerMove = (event: ThreeEvent<PointerEvent>) => {
    if (!paintingRef.current) return;
    event.stopPropagation();
    paintAt(event);
  };

  useEffect(() => {
    const stop = () => {
      if (!paintingRef.current) return;
      paintingRef.current = false;
      onStrokeEnd();
      onPaintingChange(false);
    };
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      stop();
    };
  }, [onPaintingChange, onStrokeEnd]);

  return <mesh geometry={geometry} material={material} onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} />;
}

/** Outlines of the holes that will be drilled, while they are being placed. */
export function EscapeHolePreview({ bounds, params }: { bounds: THREE.Box3; params: LatticeParams }) {
  const holes = useMemo(() => {
    if (bounds.isEmpty() || !shouldApplyEscapeHoles(params)) return null;
    const axis = 'xyz'.indexOf(params.escapeHoleAxis);
    const middle = bounds.getCenter(new THREE.Vector3()).getComponent(axis);
    const box = { min: bounds.min.toArray(), max: bounds.max.toArray() };
    return {
      // Clicked points carry the surface height; the outline spans the whole part.
      centers: resolveEscapeHoleCenters(box, params)
        .map((center) => new THREE.Vector3(...center).setComponent(axis, middle)),
      length: bounds.max.getComponent(axis) - bounds.min.getComponent(axis) + params.escapeHoleDiameter,
      rotation: (axis === 0 ? [0, 0, -Math.PI / 2] : axis === 2 ? [Math.PI / 2, 0, 0] : [0, 0, 0]) as [number, number, number],
    };
  }, [bounds, params]);
  if (!holes) return null;
  const radius = params.escapeHoleDiameter / 2;
  return (
    <group>
      {holes.centers.map((center, index) => (
        <mesh key={index} position={center} rotation={holes.rotation} renderOrder={5} raycast={() => undefined}>
          <cylinderGeometry args={[radius, radius, holes.length, 40]} />
          <meshBasicMaterial color="#b45f06" transparent opacity={0.5} depthWrite={false} toneMapped={false} />
        </mesh>
      ))}
    </group>
  );
}

/** Dots where the checks measured less than the thinnest allowed. */
export function ThinFeatureMarkers({ points, size, plane }: { points: number[]; size: number; plane: THREE.Plane | null }) {
  const geometry = useDisposable(useMemo(() => {
    const next = new THREE.BufferGeometry();
    next.setAttribute('position', new THREE.BufferAttribute(new Float32Array(points), 3));
    return next;
  }, [points]));
  const planes = useMemo(() => (plane ? [plane] : []), [plane]);
  return (
    <points geometry={geometry} renderOrder={10}>
      <pointsMaterial color="#d2461e" size={size} sizeAttenuation depthTest={false} transparent toneMapped={false} clippingPlanes={planes} />
    </points>
  );
}
