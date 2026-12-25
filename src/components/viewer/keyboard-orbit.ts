// Orbit, zoom and pan from the keyboard; the pointer controls leave keyboard
// users out (WCAG 2.1.1). Returns null for keys that do nothing here.
import * as THREE from 'three';
import type { CameraPose } from './stage-camera';

const ROTATE_STEP = 0.15;
const ZOOM_FACTOR = 1.1;
/** Closest an orbit may come to looking straight along the up axis. */
const POLE_LIMIT = 0.985;

export function keyboardOrbit(key: string, shiftKey: boolean, pose: CameraPose): CameraPose | null {
  const up = pose.up.clone().normalize();
  const offset = pose.position.clone().sub(pose.target);
  const right = new THREE.Vector3().crossVectors(up, offset);
  if (right.lengthSq() < 1e-12) right.set(1, 0, 0);
  right.normalize();

  const orbit = (axis: THREE.Vector3, angle: number): CameraPose => {
    const next = offset.clone().applyAxisAngle(axis, angle);
    const steep = Math.abs(next.clone().normalize().dot(up));
    if (axis === right && steep > POLE_LIMIT && steep > Math.abs(offset.clone().normalize().dot(up))) return pose;
    return { ...pose, position: pose.target.clone().add(next) };
  };
  const zoom = (factor: number): CameraPose => ({ ...pose, position: pose.target.clone().addScaledVector(offset, factor) });
  const pan = (axis: THREE.Vector3, steps: number): CameraPose => {
    const shift = axis.clone().multiplyScalar(steps * offset.length() * 0.05);
    return { ...pose, target: pose.target.clone().add(shift), position: pose.position.clone().add(shift) };
  };

  switch (key) {
    case 'ArrowLeft': return shiftKey ? pan(right, -1) : orbit(up, ROTATE_STEP);
    case 'ArrowRight': return shiftKey ? pan(right, 1) : orbit(up, -ROTATE_STEP);
    case 'ArrowUp': return shiftKey ? pan(up, 1) : orbit(right, -ROTATE_STEP);
    case 'ArrowDown': return shiftKey ? pan(up, -1) : orbit(right, ROTATE_STEP);
    case '+':
    case '=': return zoom(1 / ZOOM_FACTOR);
    case '-':
    case '_': return zoom(ZOOM_FACTOR);
    default: return null;
  }
}
