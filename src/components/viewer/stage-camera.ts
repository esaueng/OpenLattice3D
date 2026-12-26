// Where the camera stands. Pure maths on three.js vectors, so it can be tested.
import * as THREE from 'three';
import type { CameraPreset, ClipPlaneState, ViewerCameraState, ViewerVector3 } from '../../store/useStore';
import { cutFacing } from './cut-material';

export const STAGE_FOV_DEG = 30;
export const WORLD_UP = new THREE.Vector3(0, 0, 1);

/** Part of the stage kept clear of the title, the view switch, the numbers and the edges, in CSS pixels. */
export interface StageInsets {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface StageSize {
  width: number;
  height: number;
}

/** Below this width the title and numbers sit outside the picture instead of beside it. */
export const NARROW_STAGE_PX = 640;

export function stageInsets({ width, height }: StageSize): StageInsets {
  if (width < NARROW_STAGE_PX) return { left: 20, right: 20, top: Math.min(96, height * 0.24), bottom: 16 };
  return { left: 40, right: 40, top: Math.min(124, height * 0.2), bottom: Math.min(124, height * 0.2) };
}

/** Direction from the part to the camera, and which way is up on screen. */
export function viewDirection(
  preset: CameraPreset,
  clip: Pick<ClipPlaneState, 'axis' | 'flipped'>,
): { direction: THREE.Vector3; up: THREE.Vector3 } {
  const up = WORLD_UP.clone();
  switch (preset) {
    case 'x': return { direction: new THREE.Vector3(1, 0, 0), up };
    case 'y': return { direction: new THREE.Vector3(0, -1, 0), up };
    case 'z': return { direction: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(0, 1, 0) };
    case 'iso': return { direction: new THREE.Vector3(1, 1, 1).normalize(), up };
    case 'cut': {
      const facing = cutFacing(clip);
      // Look at the open face from a little to the side and above, so its depth shows.
      const side = clip.axis === 'x' ? new THREE.Vector3(0, -1, 0) : new THREE.Vector3(1, 0, 0);
      const direction = facing.clone().addScaledVector(side, 0.52);
      if (clip.axis === 'z') direction.addScaledVector(new THREE.Vector3(0, 1, 0), 0.45);
      else direction.addScaledVector(WORLD_UP, 0.46);
      return { direction: direction.normalize(), up };
    }
  }
}

export interface CameraPose {
  position: THREE.Vector3;
  target: THREE.Vector3;
  up: THREE.Vector3;
}

/**
 * Stand as close as the clear area allows with every point in view, and aim so
 * that the picture of the part, not its centre, sits in the middle of that area.
 */
export function fitPose(
  points: readonly THREE.Vector3[],
  view: { direction: THREE.Vector3; up: THREE.Vector3 },
  stage: StageSize,
  insets: StageInsets,
  fovDeg = STAGE_FOV_DEG,
): CameraPose {
  const box = new THREE.Box3().setFromPoints(points as THREE.Vector3[]);
  const target = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
  const direction = view.direction.clone().normalize();
  const right = new THREE.Vector3().crossVectors(view.up, direction).normalize();
  const up = new THREE.Vector3().crossVectors(direction, right).normalize();
  // Half the clear area, as a slope from the camera axis.
  const perPixel = Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2) / (stage.height / 2);
  const halfWidth = Math.max(40, stage.width - insets.left - insets.right) / 2 * perPixel;
  const halfHeight = Math.max(40, stage.height - insets.top - insets.bottom) / 2 * perPixel;

  let distance = 1;
  const local = new THREE.Vector3();
  for (let pass = 0; pass < 6; pass++) {
    const seen = points.map((point) => {
      local.subVectors(point, target);
      return { x: local.dot(right), y: local.dot(up), z: local.dot(direction) };
    });
    distance = seen.reduce(
      (needed, { x, y, z }) => Math.max(needed, z + Math.abs(x) / halfWidth, z + Math.abs(y) / halfHeight),
      1e-3,
    );
    let [left, rightmost, low, high] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const { x, y, z } of seen) {
      const depth = Math.max(1e-6, distance - z);
      left = Math.min(left, x / depth); rightmost = Math.max(rightmost, x / depth);
      low = Math.min(low, y / depth); high = Math.max(high, y / depth);
    }
    if (!Number.isFinite(left)) break;
    target.addScaledVector(right, (left + rightmost) / 2 * distance);
    target.addScaledVector(up, (low + high) / 2 * distance);
  }
  return { target, up: view.up.clone(), position: target.clone().addScaledVector(direction, distance) };
}

/** `camera.setViewOffset` arguments that put the target in the middle of the clear area. */
export function viewOffset({ width, height }: StageSize, insets: StageInsets): [number, number, number, number, number, number] {
  return [width, height, (insets.right - insets.left) / 2, (insets.bottom - insets.top) / 2, width, height];
}

const MAX_SAMPLED_VERTICES = 24_000;

/** Vertices that stand for a mesh's outline: the outermost ones in 74 directions. */
export function outlinePoints(positions: Float32Array): THREE.Vector3[] {
  const vertices = Math.floor(positions.length / 3);
  if (vertices === 0) return [];
  const directions: THREE.Vector3[] = [];
  for (let x = -2; x <= 2; x++) for (let y = -2; y <= 2; y++) for (let z = -2; z <= 2; z++) {
    if (Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) === 2 || Math.abs(x) + Math.abs(y) + Math.abs(z) === 1) {
      directions.push(new THREE.Vector3(x, y, z).normalize());
    }
  }
  const best = new Int32Array(directions.length);
  const reach = new Float64Array(directions.length).fill(-Infinity);
  const visit = (vertex: number, from: number, to: number) => {
    const x = positions[vertex * 3], y = positions[vertex * 3 + 1], z = positions[vertex * 3 + 2];
    for (let i = from; i < to; i++) {
      const d = directions[i];
      const distance = d.x * x + d.y * y + d.z * z;
      if (distance > reach[i]) { reach[i] = distance; best[i] = vertex; }
    }
  };
  const stride = Math.max(1, Math.ceil(vertices / MAX_SAMPLED_VERTICES));
  for (let vertex = 0; vertex < vertices; vertex += stride) visit(vertex, 0, directions.length);
  const points = Array.from(new Set(best), (vertex) => new THREE.Vector3().fromArray(positions, vertex * 3));
  if (stride > 1) {
    // A skipped vertex may stick out; the corners of the exact box bound it.
    const box = new THREE.Box3();
    const point = new THREE.Vector3();
    for (let vertex = 0; vertex < vertices; vertex++) box.expandByPoint(point.fromArray(positions, vertex * 3));
    const center = box.getCenter(new THREE.Vector3());
    for (const axis of [0, 1, 2]) for (const side of [box.min, box.max]) {
      points.push(center.clone().setComponent(axis, side.getComponent(axis)));
    }
  }
  return points;
}

const tuple = ({ x, y, z }: THREE.Vector3): ViewerVector3 => [x, y, z];

export function savedPose(pose: CameraPose, savedAt: number): ViewerCameraState {
  return { position: tuple(pose.position), target: tuple(pose.target), up: tuple(pose.up), zoom: 1, savedAt };
}

/** The saved pose, or null when it cannot be looked through. */
export function restoredPose(state: ViewerCameraState | null): CameraPose | null {
  if (!state) return null;
  const pose = {
    position: new THREE.Vector3(...state.position),
    target: new THREE.Vector3(...state.target),
    up: new THREE.Vector3(...state.up),
  };
  const finite = [...state.position, ...state.target, ...state.up].every(Number.isFinite);
  return finite && pose.position.distanceToSquared(pose.target) > 1e-8 && pose.up.lengthSq() > 1e-8 ? pose : null;
}

/** Part of the way from one pose to another, turning around the part instead of through it. */
export function blendPoses(from: CameraPose, to: CameraPose, t: number): CameraPose {
  const target = from.target.clone().lerp(to.target, t);
  const start = from.position.clone().sub(from.target);
  const end = to.position.clone().sub(to.target);
  const distance = THREE.MathUtils.lerp(start.length(), end.length(), t);
  const turn = new THREE.Quaternion().setFromUnitVectors(start.clone().normalize(), end.clone().normalize());
  const direction = start.normalize().applyQuaternion(new THREE.Quaternion().slerp(turn, t));
  return { target, up: from.up.clone().lerp(to.up, t).normalize(), position: target.clone().addScaledVector(direction, distance) };
}
