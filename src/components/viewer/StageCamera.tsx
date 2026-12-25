// Frames the part, flies to chosen views, and remembers where the user left the camera.
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { useStore, type CameraPreset } from '../../store/useStore';
import {
  blendPoses,
  fitPose,
  restoredPose,
  savedPose,
  stageInsets,
  viewDirection,
  viewOffset,
  type CameraPose,
} from './stage-camera';

const FLIGHT_MS = 420;
const SAVE_DELAY_MS = 250;

interface OrbitLike {
  target: THREE.Vector3;
  update(): void;
}

export interface CameraApi {
  pose(): CameraPose;
  /** A move the user made without the pointer. */
  move(pose: CameraPose): void;
}

/** Depth range around a part this far away, so depth stays precise however large it is. */
function clipAround(camera: THREE.PerspectiveCamera, distance: number, radius: number): void {
  const near = Math.max(distance - radius * 4, radius * 0.01);
  const far = distance + radius * 12;
  if (Math.abs(camera.near - near) <= near * 0.05 && Math.abs(camera.far - far) <= far * 0.05) return;
  camera.near = near;
  camera.far = far;
  camera.updateProjectionMatrix();
}

export function StageCamera({ outline, radius, enabled, onReady }: {
  /** Outermost points of the part. A new array means a new part. */
  outline: readonly THREE.Vector3[];
  radius: number;
  enabled: boolean;
  onReady: (api: CameraApi) => void;
}) {
  const camera = useThree((state) => state.camera) as THREE.PerspectiveCamera;
  const controls = useThree((state) => state.controls) as unknown as OrbitLike | null;
  const { width, height } = useThree((state) => state.size);
  const invalidate = useThree((state) => state.invalidate);
  const request = useStore((s) => s.cameraViewRequest);
  const resetSignal = useStore((s) => s.viewportResetSignal);
  const flight = useRef<{ from: CameraPose; to: CameraPose; startedAt: number } | null>(null);
  /** The framed view on screen, or null once the user has moved the camera. */
  const framed = useRef<CameraPreset | null>('cut');
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const pose = useCallback((): CameraPose => ({
    position: camera.position.clone(),
    target: controls?.target.clone() ?? new THREE.Vector3(),
    up: camera.up.clone(),
  }), [camera, controls]);

  const apply = useCallback((next: CameraPose) => {
    camera.up.copy(next.up);
    camera.position.copy(next.position);
    camera.lookAt(next.target);
    if (controls) {
      controls.target.copy(next.target);
      controls.update();
    }
    invalidate();
  }, [camera, controls, invalidate]);

  const goTo = useCallback((next: CameraPose, animate: boolean) => {
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || still || !controls) {
      flight.current = null;
      apply(next);
      return;
    }
    flight.current = { from: pose(), to: next, startedAt: performance.now() };
    invalidate();
  }, [apply, controls, invalidate, pose]);

  const fitted = useCallback((preset: CameraPreset): CameraPose => (
    fitPose(outline, viewDirection(preset, useStore.getState().clipPlane), { width, height }, stageInsets({ width, height }))
  ), [height, outline, width]);

  const saveSoon = useCallback(() => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => useStore.getState().setViewerCameraState(savedPose(pose(), Date.now())), SAVE_DELAY_MS);
  }, [pose]);
  useEffect(() => () => clearTimeout(saveTimer.current), []);

  // The clear area is a matter of layout, not of the view, so it holds while orbiting.
  useLayoutEffect(() => {
    camera.setViewOffset(...viewOffset({ width, height }, stageInsets({ width, height })));
    invalidate();
  }, [camera, height, invalidate, width]);

  // A new part, the first frame, or a new stage size.
  const seenOutline = useRef<readonly THREE.Vector3[] | null>(null);
  useLayoutEffect(() => {
    if (!controls || width === 0 || height === 0) return;
    const newPart = seenOutline.current !== null && seenOutline.current !== outline;
    const first = seenOutline.current === null;
    seenOutline.current = outline;
    if (first) {
      const saved = restoredPose(useStore.getState().viewerCameraState);
      if (saved) {
        framed.current = null;
        apply(saved);
        return;
      }
    }
    if (newPart) framed.current = 'cut';
    if (framed.current) goTo(fitted(framed.current), false);
  }, [apply, controls, fitted, goTo, height, outline, width]);

  const seenReset = useRef(resetSignal);
  useEffect(() => {
    if (seenReset.current === resetSignal) return;
    seenReset.current = resetSignal;
    framed.current = 'cut';
    goTo(fitted('cut'), true);
  }, [fitted, goTo, resetSignal]);

  const seenRequest = useRef(request.signal);
  useEffect(() => {
    if (seenRequest.current === request.signal || !request.view) return;
    seenRequest.current = request.signal;
    framed.current = request.view;
    const next = fitted(request.view);
    goTo(next, true);
    clearTimeout(saveTimer.current);
    useStore.getState().setViewerCameraState(request.view === 'cut' ? null : savedPose(next, Date.now()));
  }, [fitted, goTo, request]);

  useEffect(() => {
    onReady({
      pose,
      move: (next) => {
        flight.current = null;
        framed.current = null;
        apply(next);
        saveSoon();
      },
    });
  }, [apply, onReady, pose, saveSoon]);

  useFrame(({ camera: seen }) => {
    const active = flight.current;
    if (active) {
      const t = Math.min(1, (performance.now() - active.startedAt) / FLIGHT_MS);
      apply(t >= 1 ? active.to : blendPoses(active.from, active.to, 1 - (1 - t) ** 3));
      if (t >= 1) flight.current = null;
      else invalidate();
    }
    clipAround(seen as THREE.PerspectiveCamera, seen.position.distanceTo(controls?.target ?? seen.position), radius);
  });

  return (
    <OrbitControls
      makeDefault
      enableDamping={false}
      enabled={enabled}
      onStart={() => { flight.current = null; }}
      onEnd={() => {
        framed.current = null;
        saveSoon();
      }}
    />
  );
}
