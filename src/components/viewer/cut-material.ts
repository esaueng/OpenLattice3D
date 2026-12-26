// How parts are drawn: one shader, cut by a plane.
//
// The mesh is a closed surface, so nothing has to be computed to fill the cut.
// Where the open side looks at the back of a triangle, the ray entered through
// solid material: that pixel is the cut face, and is painted flat white.
import * as THREE from 'three';
import type { ClipPlaneState } from '../../store/useStore';

export const BODY_COLOR = '#2f49d1';
/** The part before it has a lattice, and faces nobody painted. */
export const SOURCE_COLOR = '#a9b4c0';
export const CUT_FACE_COLOR = '#ffffff';
/** See-through walls have to stand out from what is behind them. */
export const XRAY_COLOR = { light: '#1c2f9c', dark: '#a9b8ff' };

/** Points with `dot(normal, p) + constant >= 0` stay; the open face looks along `-normal`. */
export function cutPlane(clip: ClipPlaneState, bounds: THREE.Box3, target = new THREE.Plane()): THREE.Plane {
  const axis = 'xyz'.indexOf(clip.axis);
  const min = bounds.min.getComponent(axis);
  const at = min + clip.position * (bounds.max.getComponent(axis) - min);
  const side = clip.flipped ? 1 : -1;
  target.normal.set(0, 0, 0).setComponent(axis, side);
  target.constant = -side * at;
  return target;
}

/** Direction the open face of a cut looks at. */
export function cutFacing(clip: Pick<ClipPlaneState, 'axis' | 'flipped'>): THREE.Vector3 {
  return new THREE.Vector3().setComponent('xyz'.indexOf(clip.axis), clip.flipped ? -1 : 1);
}

// Centroid: without it a sliver triangle's values are read outside the sliver,
// which leaves specks all over a mesh of a million triangles.
const VERTEX = /* glsl */ `
  centroid varying vec3 vWorld;
  centroid varying vec3 vNormal;
  centroid varying vec3 vToEye;
  #ifdef PAINTED
    attribute vec3 color;
    varying vec3 vPaint;
  #endif
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vec4 view = viewMatrix * world;
    vWorld = world.xyz;
    vNormal = normalMatrix * normal;
    vToEye = -view.xyz;
    #ifdef PAINTED
      vPaint = color;
    #endif
    gl_Position = projectionMatrix * view;
  }
`;

/** Keeps the near side of the plane; `keep` is how much of the pixel is left, for alpha-to-coverage. */
const CUT = /* glsl */ `
  uniform vec4 uPlane;
  uniform float uCutting;
  uniform float uPixelSlope;
  centroid varying vec3 vWorld;
  centroid varying vec3 vToEye;
  float cutDepth() { return dot(uPlane.xyz, vWorld) + uPlane.w; }
  float cutCoverage(float depth) {
    if (uCutting < 0.5) return 1.0;
    // Seen edge on, a triangle spans any depth within one pixel; never soften over more than two.
    float width = min(fwidth(depth), 2.0 * uPixelSlope * vToEye.z);
    return clamp(depth / max(width, 1e-6) + 0.5, 0.0, 1.0);
  }
`;

const BODY_FRAGMENT = /* glsl */ `
  ${CUT}
  uniform vec3 uBody;
  uniform vec3 uCutFace;
  uniform float uReach;
  uniform sampler2D uOpening;
  uniform vec2 uOpeningScale;
  uniform float uHasOpening;
  centroid varying vec3 vNormal;
  #ifdef PAINTED
    varying vec3 vPaint;
  #endif

  void main() {
    float depth = cutDepth();
    float keep = cutCoverage(depth);
    if (keep <= 0.0) discard;

    vec3 body = uBody;
    #ifdef PAINTED
      body = vPaint;
    #endif

    vec3 color;
    if (gl_FrontFacing) {
      vec3 n = normalize(vNormal);
      // Lights travel with the camera, so every view is lit from the upper left.
      float key = max(dot(n, normalize(vec3(-0.45, 0.8, 0.55))), 0.0);
      float fill = max(dot(n, normalize(vec3(0.8, 0.1, 0.6))), 0.0);
      float edge = pow(1.0 - max(dot(n, normalize(vToEye)), 0.0), 3.0);
      color = body * (0.34 + 0.72 * key + 0.24 * fill) + vec3(0.05) * edge;
      if (uCutting > 0.5) {
        // Cavities seen through the cut get darker the deeper they lie.
        float inside = uHasOpening > 0.5 ? texture2D(uOpening, gl_FragCoord.xy * uOpeningScale).r : 0.0;
        color *= mix(1.0, mix(0.82, 0.16, smoothstep(0.0, uReach, depth)), inside);
      }
    } else {
      color = uCutting > 0.5 ? uCutFace : body * 0.3;
    }
    gl_FragColor = vec4(color, keep);
    #include <colorspace_fragment>
  }
`;

export interface BodyUniforms {
  uPlane: { value: THREE.Vector4 };
  uCutting: { value: number };
  uBody: { value: THREE.Color };
  uCutFace: { value: THREE.Color };
  uReach: { value: number };
  uOpening: { value: THREE.Texture | null };
  uOpeningScale: { value: THREE.Vector2 };
  uHasOpening: { value: number };
  /** World size of a pixel one unit away from the camera. */
  uPixelSlope: { value: number };
}

export function bodyMaterial(options: { color?: string; painted?: boolean } = {}): THREE.ShaderMaterial {
  const uniforms: BodyUniforms = {
    uPlane: { value: new THREE.Vector4(0, 0, 0, 1) },
    uCutting: { value: 0 },
    uBody: { value: new THREE.Color(options.color ?? BODY_COLOR) },
    uCutFace: { value: new THREE.Color(CUT_FACE_COLOR) },
    uReach: { value: 10 },
    uOpening: { value: null },
    uOpeningScale: { value: new THREE.Vector2() },
    uHasOpening: { value: 0 },
    uPixelSlope: { value: 0.001 },
  };
  return new THREE.ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: BODY_FRAGMENT,
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    defines: options.painted ? { PAINTED: '' } : {},
    side: THREE.DoubleSide,
    alphaToCoverage: true,
  });
}

/** Colour of the body, and the depth at which its cavities are darkest. */
export function setBody(material: THREE.ShaderMaterial, color: string, reachMm: number): void {
  const uniforms = material.uniforms as unknown as BodyUniforms;
  uniforms.uBody.value.set(color);
  uniforms.uReach.value = reachMm;
}

/** Point a material at a cut, or at none. */
export function setCut(material: THREE.ShaderMaterial, plane: THREE.Plane | null): void {
  const uniforms = material.uniforms as unknown as BodyUniforms;
  uniforms.uCutting.value = plane ? 1 : 0;
  if (plane) uniforms.uPlane.value.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
}

/** See-through walls: faint where they face you, darker where you look along them. */
export function xrayMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: /* glsl */ `
      uniform vec3 uBody;
      centroid varying vec3 vNormal;
      centroid varying vec3 vToEye;
      void main() {
        float along = 1.0 - abs(dot(normalize(vNormal), normalize(vToEye)));
        gl_FragColor = vec4(uBody, mix(0.035, 0.34, along * along * along));
        #include <colorspace_fragment>
      }
    `,
    uniforms: { uBody: { value: new THREE.Color(XRAY_COLOR.light) } },
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
  });
}

/**
 * Which pixels look through the cut into the part, and not past it at the
 * outside. Found by cutting the solid part itself: the pixel looks inside where
 * the first surface it meets is a back face.
 */
export class CutOpening {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType });
  private readonly scene = new THREE.Scene();
  private readonly material: THREE.ShaderMaterial;
  private readonly mesh: THREE.Mesh;

  constructor() {
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        ${CUT}
        void main() {
          if (cutDepth() < 0.0) discard;
          gl_FragColor = vec4(gl_FrontFacing ? 0.0 : 1.0);
        }
      `,
      uniforms: { uPlane: { value: new THREE.Vector4() }, uCutting: { value: 1 }, uPixelSlope: { value: 0 } },
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(new THREE.BufferGeometry(), this.material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  /** Render the mask and hand it to a body material. The renderer's target is restored. */
  render(
    renderer: THREE.WebGLRenderer,
    camera: THREE.Camera,
    solid: THREE.BufferGeometry | null,
    plane: THREE.Plane,
    material: THREE.ShaderMaterial,
  ): void {
    const uniforms = material.uniforms as unknown as BodyUniforms;
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    uniforms.uPixelSlope.value = 2 / (camera.projectionMatrix.elements[5] * Math.max(size.y, 1));
    uniforms.uHasOpening.value = solid ? 1 : 0;
    if (!solid) return;
    // Half size is enough: it only decides how dark a cavity is.
    this.target.setSize(Math.max(1, Math.ceil(size.x / 2)), Math.max(1, Math.ceil(size.y / 2)));
    this.mesh.geometry = solid;
    (this.material.uniforms.uPlane.value as THREE.Vector4).set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
    const previous = renderer.getRenderTarget();
    const clearColor = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    renderer.render(this.scene, camera);
    renderer.setRenderTarget(previous);
    renderer.setClearColor(clearColor, clearAlpha);
    uniforms.uOpening.value = this.target.texture;
    uniforms.uOpeningScale.value.set(1 / size.x, 1 / size.y);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
  }
}
