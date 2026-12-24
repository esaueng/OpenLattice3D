import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { CameraPreset, ClipPlaneState } from '../../store/useStore';
import { generateCubeMesh } from '../../geometry/mesh-analysis';
import { cutFacing, cutPlane } from './cut-material';
import { keyboardOrbit } from './keyboard-orbit';
import {
  blendPoses,
  fitPose,
  outlinePoints,
  restoredPose,
  savedPose,
  STAGE_FOV_DEG,
  stageInsets,
  viewDirection,
  viewOffset,
  type CameraPose,
  type StageSize,
} from './stage-camera';

const clip: ClipPlaneState = { axis: 'y', position: 0.5, flipped: false };
const DESKTOP: StageSize = { width: 1096, height: 900 };
const PHONE: StageSize = { width: 390, height: 456 };
const bar = Array.from({ length: 8 }, (_, i) => new THREE.Vector3(i & 1 ? 80 : 0, i & 2 ? 20 : 0, i & 4 ? 50 : 0));

/** Where a point lands on the stage, in CSS pixels from its top left corner. */
function onStage(point: THREE.Vector3, pose: CameraPose, stage: StageSize): { x: number; y: number } {
  const camera = new THREE.PerspectiveCamera(STAGE_FOV_DEG, stage.width / stage.height, 0.1, 10_000);
  camera.up.copy(pose.up);
  camera.position.copy(pose.position);
  camera.lookAt(pose.target);
  camera.setViewOffset(...viewOffset(stage, stageInsets(stage)));
  camera.updateMatrixWorld();
  const seen = point.clone().project(camera);
  return { x: (seen.x + 1) / 2 * stage.width, y: (1 - seen.y) / 2 * stage.height };
}

describe('stage camera', () => {
  it.each<[CameraPreset, StageSize]>(
    (['x', 'y', 'z', 'iso', 'cut'] as const).flatMap((preset) => [[preset, DESKTOP], [preset, PHONE]] as [CameraPreset, StageSize][]),
  )('fits the whole part into the clear area from %s at %o', (preset, stage) => {
    const insets = stageInsets(stage);
    const pose = fitPose(bar, viewDirection(preset, clip), stage, insets);
    const seen = bar.map((point) => onStage(point, pose, stage));
    const [left, right] = [Math.min(...seen.map((p) => p.x)), Math.max(...seen.map((p) => p.x))];
    const [top, bottom] = [Math.min(...seen.map((p) => p.y)), Math.max(...seen.map((p) => p.y))];
    const slack = 1.5;
    expect(left).toBeGreaterThanOrEqual(insets.left - slack);
    expect(right).toBeLessThanOrEqual(stage.width - insets.right + slack);
    expect(top).toBeGreaterThanOrEqual(insets.top - slack);
    expect(bottom).toBeLessThanOrEqual(stage.height - insets.bottom + slack);
    // As large as it goes: it touches the area on two opposite sides.
    const spareWidth = (stage.width - insets.left - insets.right) - (right - left);
    const spareHeight = (stage.height - insets.top - insets.bottom) - (bottom - top);
    expect(Math.min(spareWidth, spareHeight)).toBeLessThan(6);
  });

  it('shows the front from -Y and the top with +Y up', () => {
    expect(viewDirection('y', clip).direction.toArray()).toEqual([0, -1, 0]);
    expect(viewDirection('z', clip)).toMatchObject({ direction: { z: 1 }, up: { y: 1 } });
  });

  it.each<Pick<ClipPlaneState, 'axis' | 'flipped'>>([
    { axis: 'x', flipped: false }, { axis: 'y', flipped: false }, { axis: 'z', flipped: false },
    { axis: 'x', flipped: true }, { axis: 'y', flipped: true }, { axis: 'z', flipped: true },
  ])('looks into the open side of a cut (%o)', (cut) => {
    expect(viewDirection('cut', cut).direction.dot(cutFacing(cut))).toBeGreaterThan(0.75);
  });

  it('keeps the outermost vertices of a mesh as its outline', () => {
    const cube = generateCubeMesh(10);
    const box = new THREE.Box3().setFromPoints(outlinePoints(cube.positions));
    expect(box.min.toArray()).toEqual([-5, -5, -5]);
    expect(box.max.toArray()).toEqual([5, 5, 5]);
    expect(outlinePoints(new Float32Array(0))).toEqual([]);
  });

  it('restores a saved view and refuses one that cannot be looked through', () => {
    const pose = fitPose(bar, viewDirection('iso', clip), DESKTOP, stageInsets(DESKTOP));
    const restored = restoredPose(savedPose(pose, 5))!;
    expect(restored.position.distanceTo(pose.position)).toBeLessThan(1e-9);
    expect(restoredPose(null)).toBeNull();
    expect(restoredPose({ ...savedPose(pose, 5), target: savedPose(pose, 5).position })).toBeNull();
    expect(restoredPose({ ...savedPose(pose, 5), up: [0, 0, 0] })).toBeNull();
    expect(restoredPose({ ...savedPose(pose, 5), position: [Number.NaN, 0, 0] })).toBeNull();
  });

  it('turns around the part on the way to another view, without passing through it', () => {
    const from = fitPose(bar, viewDirection('x', clip), DESKTOP, stageInsets(DESKTOP));
    const to = fitPose(bar, viewDirection('y', clip), DESKTOP, stageInsets(DESKTOP));
    const halfway = blendPoses(from, to, 0.5);
    const distance = (pose: CameraPose) => pose.position.distanceTo(pose.target);
    expect(distance(halfway)).toBeCloseTo((distance(from) + distance(to)) / 2, 6);
    expect(blendPoses(from, to, 1).position.distanceTo(to.position)).toBeLessThan(1e-6);
  });
});

describe('cut plane', () => {
  const bounds = new THREE.Box3(new THREE.Vector3(0, -10, 0), new THREE.Vector3(80, 30, 50));

  it('keeps the near side of the chosen axis, or the far side when flipped', () => {
    const plane = cutPlane({ axis: 'y', position: 0.25, flipped: false }, bounds);
    expect(plane.distanceToPoint(new THREE.Vector3(0, 0, 0))).toBeCloseTo(0);
    expect(plane.distanceToPoint(new THREE.Vector3(0, -5, 0))).toBeCloseTo(5);
    expect(plane.distanceToPoint(new THREE.Vector3(0, 5, 0))).toBeCloseTo(-5);
    const flipped = cutPlane({ axis: 'y', position: 0.25, flipped: true }, bounds);
    expect(flipped.distanceToPoint(new THREE.Vector3(0, 5, 0))).toBeCloseTo(5);
    // The open face looks away from what is kept.
    expect(cutFacing({ axis: 'y', flipped: false }).dot(plane.normal)).toBe(-1);
    expect(cutFacing({ axis: 'y', flipped: true }).dot(flipped.normal)).toBe(-1);
  });
});

describe('keyboard camera', () => {
  const pose: CameraPose = { position: new THREE.Vector3(0, -100, 40), target: new THREE.Vector3(0, 0, 10), up: new THREE.Vector3(0, 0, 1) };
  const distance = (p: CameraPose) => p.position.distanceTo(p.target);

  it('orbits at a fixed distance and never over the pole', () => {
    let next = keyboardOrbit('ArrowLeft', false, pose)!;
    expect(distance(next)).toBeCloseTo(distance(pose));
    expect(next.position.z).toBeCloseTo(40);
    for (let i = 0; i < 40; i++) next = keyboardOrbit('ArrowUp', false, next)!;
    const height = next.position.clone().sub(next.target).normalize().z;
    expect(Math.abs(height)).toBeGreaterThan(0.9);
    expect(Math.abs(height)).toBeLessThan(0.99);
  });

  it('zooms with + and -, pans with Shift, and leaves other keys alone', () => {
    expect(distance(keyboardOrbit('+', false, pose)!)).toBeLessThan(distance(pose));
    expect(distance(keyboardOrbit('-', false, pose)!)).toBeGreaterThan(distance(pose));
    const panned = keyboardOrbit('ArrowUp', true, pose)!;
    expect(panned.target.z).toBeGreaterThan(pose.target.z);
    expect(distance(panned)).toBeCloseTo(distance(pose));
    expect(keyboardOrbit('Tab', false, pose)).toBeNull();
  });
});
