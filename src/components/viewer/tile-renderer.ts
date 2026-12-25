// Draws the comparison's pictures with one WebGL context; browsers allow only a
// handful, and none of the tiles needs to move on its own.
import * as THREE from 'three';
import type { DisplayMesh } from '../../hooks/smooth-normals';
import type { ClipPlaneState } from '../../store/useStore';
import { BODY_COLOR, bodyMaterial, cutPlane, CutOpening, setCut, SOURCE_COLOR, type BodyUniforms } from './cut-material';
import { buildDisplayGeometry, meshBounds } from './display-geometry';
import { fitPose, STAGE_FOV_DEG, viewDirection } from './stage-camera';

const PADDING = { left: 8, right: 8, top: 8, bottom: 8 };

export interface TilePicture {
  /** Null shows the solid part. */
  mesh: DisplayMesh | null;
  solid: DisplayMesh;
  outline: readonly THREE.Vector3[];
  clip: ClipPlaneState;
  background: string;
}

export class TileRenderer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(STAGE_FOV_DEG);
  private readonly body = bodyMaterial();
  private readonly opening = new CutOpening();
  private readonly mesh = new THREE.Mesh(new THREE.BufferGeometry(), this.body);
  private readonly geometries = new Map<DisplayMesh, THREE.BufferGeometry>();

  constructor() {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.scene.add(this.mesh);
  }

  draw(canvas: HTMLCanvasElement, picture: TilePicture): void {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const context = canvas.getContext('2d');
    if (width === 0 || height === 0 || !context) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(width, height, false);

    const { mesh, solid, outline, clip, background } = picture;
    const plane = cutPlane(clip, meshBounds(solid));
    const radius = meshBounds(solid).getSize(new THREE.Vector3()).length() / 2;
    const uniforms = this.body.uniforms as unknown as BodyUniforms;
    uniforms.uBody.value.set(mesh ? BODY_COLOR : SOURCE_COLOR);
    uniforms.uReach.value = radius * 0.4;
    setCut(this.body, plane);
    this.mesh.geometry = this.geometry(mesh ?? solid);

    const pose = fitPose(outline, viewDirection('cut', clip), { width, height }, PADDING);
    const distance = pose.position.distanceTo(pose.target);
    this.camera.aspect = width / height;
    this.camera.near = Math.max(distance - radius * 4, radius * 0.01);
    this.camera.far = distance + radius * 4;
    this.camera.up.copy(pose.up);
    this.camera.position.copy(pose.position);
    this.camera.lookAt(pose.target);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();

    this.opening.render(this.renderer, this.camera, this.geometry(solid), plane, this.body);
    this.scene.background = new THREE.Color(background);
    this.renderer.render(this.scene, this.camera);
    context.drawImage(this.renderer.domElement, 0, 0, canvas.width, canvas.height);
  }

  /** Let go of the geometry of every mesh that is not listed. */
  keep(meshes: ReadonlySet<DisplayMesh>): void {
    for (const [mesh, geometry] of this.geometries) {
      if (meshes.has(mesh)) continue;
      geometry.dispose();
      this.geometries.delete(mesh);
    }
  }

  dispose(): void {
    this.keep(new Set());
    this.opening.dispose();
    this.body.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }

  private geometry(mesh: DisplayMesh): THREE.BufferGeometry {
    let geometry = this.geometries.get(mesh);
    if (!geometry) this.geometries.set(mesh, geometry = buildDisplayGeometry(mesh));
    return geometry;
  }
}
