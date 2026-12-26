// Lattice generation: SDF-based approach for multiple lattice types
// TPMS: Gyroid, Schwarz P, Schwarz D, Neovius, IWP
// Strut: BCC, Octet Truss, Diamond
// Stochastic: Voronoi Foam, Spinodal Decomposition
import type { Vec3 } from './vec3';
import type { MeshDistance } from './bvh';
import type { GridSdfSampler } from './marching-cubes';
import type { LatticeParams, LatticeType, SampleShape } from '../types/project';
import type { BoundingBox } from '../types/project';
import { withEscapeHoles } from './escape-holes';
import { effectiveVariant, perforationGeometry, type PerforationGeometry } from './perforation';
import {
  capsuleSdf,
  cubeSdf,
  cylinderSdf,
  SAMPLE_SHAPE_DIMENSIONS,
  sampleSphereRadius,
  sphereSdf,
  torusSdf,
} from './sample-shapes';
import {
  DEFAULT_GENERATION_SEED,
  deriveGenerationSeed,
  normalizeGenerationSeed,
} from './deterministic-random';
import { latticeTransformFor, type LatticeTransform } from './lattice-transform';

const TWO_PI = 2 * Math.PI;
const SQRT3 = Math.sqrt(3);

export type SdfFunction = ((x: number, y: number, z: number) => number) & Partial<GridSdfSampler>;
type OptimizedTpmsType = 'gyroid' | 'schwarzP' | 'schwarzD' | 'neovius' | 'iwp';

type StrutCache = {
  L: number;
  h: number;
  corners: Vec3[];
  edges: [Vec3, Vec3][];
  faceCenters: Vec3[];
  octetStruts: [Vec3, Vec3][];
  diamondBins: [Vec3, Vec3][][];
};

let strutCache: StrutCache | null = null;

// Diamond bond segments are culled per spatial bin; distances below this margin
// (relative to cell size) are exact, so the SDF zero crossing is exact for any
// strut radius below DIAMOND_CULL_MARGIN * cellSize.
const DIAMOND_CULL_MARGIN = 0.3;
const DIAMOND_BINS_PER_AXIS = 4;

/** All diamond bond segments (including periodic images from neighbouring
 *  cells) that can come within the cull margin of the unit cell, grouped
 *  into a coarse spatial grid over [0,L]^3 for fast lookup. */
function buildDiamondBins(L: number): [Vec3, Vec3][][] {
  const q = L / 4;
  const fcc: Vec3[] = [
    [0, 0, 0], [L / 2, L / 2, 0], [L / 2, 0, L / 2], [0, L / 2, L / 2],
  ];
  // Tetrahedral bond directions: an even number of negative components.
  const offsets: Vec3[] = [
    [q, q, q], [-q, -q, q], [-q, q, -q], [q, -q, -q],
  ];

  const segments: [Vec3, Vec3][] = [];
  const margin = DIAMOND_CULL_MARGIN * L;
  for (let sx = -1; sx <= 1; sx++) {
    for (let sy = -1; sy <= 1; sy++) {
      for (let sz = -1; sz <= 1; sz++) {
        for (const f of fcc) {
          for (const o of offsets) {
            const a: Vec3 = [f[0] + sx * L, f[1] + sy * L, f[2] + sz * L];
            const b: Vec3 = [a[0] + o[0], a[1] + o[1], a[2] + o[2]];
            if (Math.max(a[0], b[0]) < -margin || Math.min(a[0], b[0]) > L + margin) continue;
            if (Math.max(a[1], b[1]) < -margin || Math.min(a[1], b[1]) > L + margin) continue;
            if (Math.max(a[2], b[2]) < -margin || Math.min(a[2], b[2]) > L + margin) continue;
            segments.push([a, b]);
          }
        }
      }
    }
  }

  const n = DIAMOND_BINS_PER_AXIS;
  const binSize = L / n;
  const bins: [Vec3, Vec3][][] = Array.from({ length: n * n * n }, () => []);
  const axisDist = (lo: number, hi: number, segLo: number, segHi: number) => {
    if (segHi < lo) return lo - segHi;
    if (segLo > hi) return segLo - hi;
    return 0;
  };
  for (let bz = 0; bz < n; bz++) {
    for (let by = 0; by < n; by++) {
      for (let bx = 0; bx < n; bx++) {
        const bin = bins[bx + by * n + bz * n * n];
        for (const seg of segments) {
          const [a, b] = seg;
          const dx = axisDist(bx * binSize, (bx + 1) * binSize, Math.min(a[0], b[0]), Math.max(a[0], b[0]));
          const dy = axisDist(by * binSize, (by + 1) * binSize, Math.min(a[1], b[1]), Math.max(a[1], b[1]));
          const dz = axisDist(bz * binSize, (bz + 1) * binSize, Math.min(a[2], b[2]), Math.max(a[2], b[2]));
          if (dx * dx + dy * dy + dz * dz <= margin * margin) bin.push(seg);
        }
      }
    }
  }
  return bins;
}

/** Octet truss struts within one unit cell: the 24 half face-diagonals
 *  (each face centre to the 4 corners of its face) and the 12 edges of the
 *  inscribed octahedron (each face centre to the 4 non-opposite face centres).
 *  The cell content is mirror-symmetric about every cell face, so every strut
 *  of a neighbouring cell has a mirror image here that is at least as close to
 *  any point inside this cell; wrapping into [0,L)^3 is therefore exact without
 *  explicit periodic images. */
function buildOctetStruts(L: number, corners: Vec3[], faceCenters: Vec3[]): [Vec3, Vec3][] {
  const struts: [Vec3, Vec3][] = [];
  // A face centre lies on exactly one cell face (one coordinate at 0 or L);
  // the corners of that face share that coordinate.
  const tol = 1e-9 * L;
  for (const fc of faceCenters) {
    for (const cn of corners) {
      let shared = 0;
      for (let axis = 0; axis < 3; axis++) {
        if (Math.abs(fc[axis] - cn[axis]) <= tol) shared++;
      }
      if (shared === 1) struts.push([fc, cn]);
    }
  }
  // Adjacent (non-opposite) face centres are h*sqrt(2) apart; opposite ones
  // are L apart.
  const adjacent = (L / 2) * Math.SQRT2;
  for (let i = 0; i < faceCenters.length; i++) {
    for (let j = i + 1; j < faceCenters.length; j++) {
      const a = faceCenters[i];
      const b = faceCenters[j];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (Math.abs(d - adjacent) <= tol) struts.push([a, b]);
    }
  }
  return struts;
}

function supportsOptimizedTpms(t: LatticeType): t is OptimizedTpmsType {
  return t === 'gyroid' || t === 'schwarzP' || t === 'schwarzD' || t === 'neovius' || t === 'iwp';
}

function getStrutCache(L: number): StrutCache {
  if (strutCache && strutCache.L === L) return strutCache;
  const h = L / 2;
  const corners: Vec3[] = [
    [0, 0, 0], [L, 0, 0], [0, L, 0], [L, L, 0],
    [0, 0, L], [L, 0, L], [0, L, L], [L, L, L],
  ];
  const edges: [Vec3, Vec3][] = [
    [[0, 0, 0], [L, 0, 0]], [[0, L, 0], [L, L, 0]], [[0, 0, L], [L, 0, L]], [[0, L, L], [L, L, L]],
    [[0, 0, 0], [0, L, 0]], [[L, 0, 0], [L, L, 0]], [[0, 0, L], [0, L, L]], [[L, 0, L], [L, L, L]],
    [[0, 0, 0], [0, 0, L]], [[L, 0, 0], [L, 0, L]], [[0, L, 0], [0, L, L]], [[L, L, 0], [L, L, L]],
  ];
  const faceCenters: Vec3[] = [
    [h, h, 0], [h, 0, h], [0, h, h], [h, h, L], [h, L, h], [L, h, h],
  ];

  strutCache = {
    L,
    h,
    corners,
    edges,
    faceCenters,
    octetStruts: buildOctetStruts(L, corners, faceCenters),
    diamondBins: buildDiamondBins(L),
  };
  return strutCache;
}

// ═══════════════════════════════════════════════════════════
//  Strut Lattice Functions
//  All return distance-to-nearest-strut minus radius
// ═══════════════════════════════════════════════════════════

/** BCC strut lattice: center-to-corner + edge struts */
export function bccStrutSDF(x: number, y: number, z: number, cellSize: number, strutDiameter: number): number {
  const r = strutDiameter / 2;
  const L = cellSize;
  const { corners, edges } = getStrutCache(L);
  const lx = ((x % L) + L) % L;
  const ly = ((y % L) + L) % L;
  const lz = ((z % L) + L) % L;

  const center: Vec3 = [L/2, L/2, L/2];

  let minDist = Infinity;
  for (const corner of corners) {
    const d = distToSegment([lx, ly, lz], center, corner);
    if (d < minDist) minDist = d;
  }
  // Edge struts
  for (const [a, b] of edges) {
    const d = distToSegment([lx,ly,lz], a, b);
    if (d < minDist) minDist = d;
  }
  return minDist - r;
}

/** Octet Truss (FCC): each face-centre node connects to the 4 corners of its
 *  face and to the 4 adjacent face centres (the inscribed octahedron), giving
 *  the 12-connected octet truss. The stiffest periodic strut lattice at low
 *  density. Nearly isotropic. */
export function octetSDF(x: number, y: number, z: number, cellSize: number, strutDiameter: number): number {
  const r = strutDiameter / 2;
  const L = cellSize;
  const { octetStruts } = getStrutCache(L);
  const lx = ((x % L) + L) % L;
  const ly = ((y % L) + L) % L;
  const lz = ((z % L) + L) % L;

  let minDist = Infinity;
  const p: Vec3 = [lx, ly, lz];
  for (const [a, b] of octetStruts) {
    const d = distToSegment(p, a, b);
    if (d < minDist) minDist = d;
  }
  return minDist - r;
}

/** Diamond strut lattice: two interpenetrating FCC lattices offset by (L/4,L/4,L/4).
 *  Each node has 4 tetrahedral neighbours. Isotropic, self-supporting for 3D printing.
 *  Bonds reaching across cell boundaries are handled via precomputed periodic
 *  images, so the field is seamless under tiling. */
export function diamondStrutSDF(x: number, y: number, z: number, cellSize: number, strutDiameter: number): number {
  const r = strutDiameter / 2;
  const L = cellSize;
  const { diamondBins } = getStrutCache(L);
  const lx = ((x % L) + L) % L;
  const ly = ((y % L) + L) % L;
  const lz = ((z % L) + L) % L;

  const n = DIAMOND_BINS_PER_AXIS;
  const binOf = (v: number) => Math.min(n - 1, Math.floor((v / L) * n));
  const bin = diamondBins[binOf(lx) + binOf(ly) * n + binOf(lz) * n * n];

  let minDist = Infinity;
  const p: Vec3 = [lx, ly, lz];
  for (const [a, b] of bin) {
    const d = distToSegment(p, a, b);
    if (d < minDist) minDist = d;
  }
  return minDist - r;
}

// ═══════════════════════════════════════════════════════════
//  Stochastic Lattice Functions
// ═══════════════════════════════════════════════════════════

/** Voronoi foam: F2-F1 technique with hashed cell sites */
export function voronoiSDF(
  x: number,
  y: number,
  z: number,
  cellSize: number,
  strutDiameter: number,
  generationSeed = DEFAULT_GENERATION_SEED,
): number {
  const r = strutDiameter / 2;
  const invL = 1 / cellSize;
  const ix = Math.floor(x * invL);
  const iy = Math.floor(y * invL);
  const iz = Math.floor(z * invL);

  let f1 = Infinity;
  let f2 = Infinity;

  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ix + dx, cy = iy + dy, cz = iz + dz;
        const jx = hash3f(cx, cy, cz, 0, generationSeed);
        const jy = hash3f(cx, cy, cz, 1, generationSeed);
        const jz = hash3f(cx, cy, cz, 2, generationSeed);
        const sx = (cx + jx) * cellSize;
        const sy = (cy + jy) * cellSize;
        const sz = (cz + jz) * cellSize;
        const ddx = x - sx, ddy = y - sy, ddz = z - sz;
        const d = Math.sqrt(ddx*ddx + ddy*ddy + ddz*ddz);
        if (d < f1) { f2 = f1; f1 = d; }
        else if (d < f2) { f2 = d; }
      }
    }
  }
  return (f2 - f1) * 0.5 - r;
}

// Spinodal wave count: controls quality (more = smoother). The wave set is
// deterministic, derived from hashed indices in buildLatticeEvaluator.
const N_WAVES = 64;

// ═══════════════════════════════════════════════════════════
//  2D Lattice Helpers (extruded to 3D)
// ═══════════════════════════════════════════════════════════

function distToSegment2D(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax;
  const aby = by - ay;
  const apx = px - ax;
  const apy = py - ay;
  const t = Math.max(0, Math.min(1, (apx * abx + apy * aby) / (abx * abx + aby * aby + 1e-20)));
  const dx = ax + t * abx - px;
  const dy = ay + t * aby - py;
  return Math.sqrt(dx * dx + dy * dy);
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalize(v: Vec3): Vec3 {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (len < 1e-8) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function estimateNormal(
  sdf: (x: number, y: number, z: number) => number,
  x: number,
  y: number,
  z: number,
  eps: number
): Vec3 {
  const dx = sdf(x + eps, y, z) - sdf(x - eps, y, z);
  const dy = sdf(x, y + eps, z) - sdf(x, y - eps, z);
  const dz = sdf(x, y, z + eps) - sdf(x, y, z - eps);
  return normalize([dx, dy, dz]);
}

function conformalCoords(
  sdf: (x: number, y: number, z: number) => number,
  x: number,
  y: number,
  z: number,
  dObj: number,
  cellSize: number
): Vec3 {
  const eps = Math.max(0.05, cellSize * 0.02);
  const n = estimateNormal(sdf, x, y, z, eps);
  const up: Vec3 = Math.abs(n[2]) > 0.9 ? [0, 1, 0] : [0, 0, 1];
  const t1 = normalize(cross(up, n));
  const t2 = cross(n, t1);
  const px = x - n[0] * dObj;
  const py = y - n[1] * dObj;
  const pz = z - n[2] * dObj;
  const projectedU = dot([px, py, pz], t1);
  const projectedV = dot([px, py, pz], t2);
  const pLen = Math.sqrt(px * px + py * py + pz * pz);
  if (pLen > 1e-6) {
    const align = Math.abs((px / pLen) * n[0] + (py / pLen) * n[1] + (pz / pLen) * n[2]);
    if (align > 0.95) {
      const ax = Math.abs(n[0]);
      const ay = Math.abs(n[1]);
      const az = Math.abs(n[2]);
      if (ax >= ay && ax >= az) {
        return [py, pz, dObj];
      }
      if (ay >= ax && ay >= az) {
        return [px, pz, dObj];
      }
      return [px, py, dObj];
    }
  }
  return [projectedU, projectedV, dObj];
}

// Unit-circle vertices for regular polygons, cached per side count. Polygon
// SDFs are evaluated per sample point, so vertex tables must not be rebuilt
// inside the distance functions.
const unitPolygonVertexCache = new Map<number, ReadonlyArray<readonly [number, number]>>();

function unitPolygonVertices(sides: number): ReadonlyArray<readonly [number, number]> {
  let verts = unitPolygonVertexCache.get(sides);
  if (!verts) {
    verts = Array.from({ length: sides }, (_, i) => {
      const angle = (TWO_PI / sides) * i;
      return [Math.cos(angle), Math.sin(angle)] as const;
    });
    unitPolygonVertexCache.set(sides, verts);
  }
  return verts;
}

function sdRegularPolygon2D(px: number, py: number, radius: number, sides: number): number {
  const verts = unitPolygonVertices(sides);
  let minDist = Infinity;
  let inside = true;

  for (let i = 0; i < verts.length; i++) {
    const ax = verts[i][0] * radius;
    const ay = verts[i][1] * radius;
    const next = verts[(i + 1) % verts.length];
    const bx = next[0] * radius;
    const by = next[1] * radius;
    const edgeCross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
    if (edgeCross < 0) inside = false;
    const d = distToSegment2D(px, py, ax, ay, bx, by);
    if (d < minDist) minDist = d;
  }

  return inside ? -minDist : minDist;
}

/**
 * Hexagon with vertices on the y axis (pointy top), the orientation in which
 * the centres from `hexCellCenter` tile the plane edge to edge. The shared
 * polygon table starts on the x axis, hence the swapped coordinates.
 */
function sdHexagon2D(px: number, py: number, radius: number): number {
  return sdRegularPolygon2D(py, px, radius, 6);
}

function hexCellCenter(x: number, y: number, side: number): [number, number] {
  const hexRadius = Math.cos(Math.PI / 6) * side;
  const hexWidth = 2 * hexRadius;
  const verticalSpacing = 1.5 * side;

  const approxRow = Math.round(y / verticalSpacing);
  const baseOffset = (approxRow % 2) * hexRadius;
  const approxCol = Math.round((x - baseOffset) / hexWidth);

  let bestX = 0;
  let bestY = 0;
  let bestDist = Infinity;

  for (let rowDelta = -1; rowDelta <= 1; rowDelta++) {
    const row = approxRow + rowDelta;
    const rowOffset = (row % 2) * hexRadius;
    for (let colDelta = -1; colDelta <= 1; colDelta++) {
      const col = approxCol + colDelta;
      const cx = col * hexWidth + rowOffset;
      const cy = row * verticalSpacing;
      const dx = x - cx;
      const dy = y - cy;
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        bestX = cx;
        bestY = cy;
      }
    }
  }

  return [bestX, bestY];
}

export function hexagonPrismSDF(x: number, y: number, z: number, cellSize: number, strutDiameter: number): number {
  if (![x, y, z, cellSize, strutDiameter].every(Number.isFinite) || cellSize <= 0) return Infinity;
  const r = strutDiameter / 2;
  const side = cellSize / SQRT3;
  if (!Number.isFinite(x / side) || !Number.isFinite(y / side)) return Infinity;
  const [cx, cy] = hexCellCenter(x, y, side);
  const lx = x - cx;
  const ly = y - cy;
  const d = Math.abs(sdHexagon2D(lx, ly, side));
  return d - r;
}

export function trianglePrismSDF(x: number, y: number, _z: number, cellSize: number, strutDiameter: number): number {
  const r = strutDiameter / 2;
  const spacing = cellSize * SQRT3 / 2;
  const n0 = [0, 1];
  const n1 = [-SQRT3 / 2, 0.5];
  const n2 = [SQRT3 / 2, 0.5];

  const distFamily = (nx: number, ny: number) => {
    const proj = x * nx + y * ny;
    const m = ((proj % spacing) + spacing) % spacing;
    return Math.min(m, spacing - m);
  };

  const d = Math.min(distFamily(n0[0], n0[1]), distFamily(n1[0], n1[1]), distFamily(n2[0], n2[1]));
  return d - r;
}

// ═══════════════════════════════════════════════════════════
//  Hash / Helper Functions
// ═══════════════════════════════════════════════════════════

/** Deterministic float hash for 3-int input + component selector. Returns [0.1, 0.9]. */
function hash3f(x: number, y: number, z: number, comp: number, generationSeed: number): number {
  let h = x * 374761393 + y * 668265263 + z * 1274126177 + comp * 1911520717;
  const seed = normalizeGenerationSeed(generationSeed);
  if (seed !== DEFAULT_GENERATION_SEED) h += Math.imul(seed, -1640531527);
  h = (h ^ (h >> 13)) * 1274126177;
  h = h ^ (h >> 16);
  return ((h & 0x7fffffff) / 0x7fffffff) * 0.8 + 0.1;
}

/** Deterministic float hash from (index, component). Returns [0, 1). */
function hashF(index: number, comp: number, generationSeed: number): number {
  let h = index * 1597334677 + comp * 3812015801;
  const seed = normalizeGenerationSeed(generationSeed);
  if (seed !== DEFAULT_GENERATION_SEED) h += Math.imul(seed, -1640531527);
  h = (h ^ (h >> 13)) * 2654435761;
  h = h ^ (h >> 16);
  return (h & 0x7fffffff) / 0x7fffffff;
}

/** Distance from point p to line segment ab */
function distToSegment(p: Vec3, a: Vec3, b: Vec3): number {
  const abx = b[0]-a[0], aby = b[1]-a[1], abz = b[2]-a[2];
  const apx = p[0]-a[0], apy = p[1]-a[1], apz = p[2]-a[2];
  const t = Math.max(0, Math.min(1,
    (apx*abx + apy*aby + apz*abz) / (abx*abx + aby*aby + abz*abz + 1e-20)
  ));
  const cx = a[0]+t*abx - p[0];
  const cy = a[1]+t*aby - p[1];
  const cz = a[2]+t*abz - p[2];
  return Math.sqrt(cx*cx + cy*cy + cz*cz);
}

/** Smooth minimum (polynomial) for blending SDFs */
export function smoothMin(a: number, b: number, k: number): number {
  if (k <= 0) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h*h*h*k*(1/6);
}

// ═══════════════════════════════════════════════════════════
//  Unified lattice evaluator
// ═══════════════════════════════════════════════════════════

const TPMS_GRADIENT_EPSILON_FACTOR = 1e-4;

function sheetDistance(fieldValue: number, gx: number, gy: number, gz: number, k: number, thickness: number): number {
  const gradientMagnitude = k * Math.hypot(gx, gy, gz);
  const safeGradient = Math.max(gradientMagnitude, k * TPMS_GRADIENT_EPSILON_FACTOR);
  return Math.abs(fieldValue) / safeGradient - thickness * 0.5;
}

// Sheet fields are converted from dimensionless implicit values to a local
// distance in millimetres using the analytic gradient. Strut fields already
// return a geometric distance in millimetres.
export function buildLatticeEvaluator(
  params: LatticeParams,
  generationSeed = DEFAULT_GENERATION_SEED,
): (x: number, y: number, z: number) => number {
  const { latticeType, cellSize, wallThickness, strutDiameter } = params;
  const normalizedSeed = normalizeGenerationSeed(generationSeed);
  const fieldSeed = normalizedSeed === DEFAULT_GENERATION_SEED
    ? DEFAULT_GENERATION_SEED
    : deriveGenerationSeed(normalizedSeed, 'lattice-field', latticeType);
  // Rotated or stretched lattices take a separate path; the identity
  // orientation keeps the original evaluators below, bit for bit.
  const transform = latticeTransformFor(params);
  if (transform) return buildTransformedLatticeEvaluator(params, fieldSeed, transform);
  switch (latticeType) {
    // Gyroid: sin(kx)cos(ky) + sin(ky)cos(kz) + sin(kz)cos(kx)
    case 'gyroid': {
      const k = TWO_PI / cellSize;
      return (x, y, z) => {
        const kx = k * x;
        const ky = k * y;
        const kz = k * z;
        const sx = Math.sin(kx), sy = Math.sin(ky), sz = Math.sin(kz);
        const cx = Math.cos(kx), cy = Math.cos(ky), cz = Math.cos(kz);
        const val = sx * cy + sy * cz + sz * cx;
        const gx = cx * cy - sz * sx;
        const gy = cy * cz - sx * sy;
        const gz = cz * cx - sy * sz;
        return sheetDistance(val, gx, gy, gz, k, wallThickness);
      };
    }
    case 'schwarzP': {
      const k = TWO_PI / cellSize;
      return (x, y, z) => {
        const sx = Math.sin(k * x), sy = Math.sin(k * y), sz = Math.sin(k * z);
        const cx = Math.cos(k * x), cy = Math.cos(k * y), cz = Math.cos(k * z);
        return sheetDistance(cx + cy + cz, -sx, -sy, -sz, k, wallThickness);
      };
    }
    case 'schwarzD': {
      const k = TWO_PI / cellSize;
      return (x, y, z) => {
        const sx = Math.sin(k * x), sy = Math.sin(k * y), sz = Math.sin(k * z);
        const cx = Math.cos(k * x), cy = Math.cos(k * y), cz = Math.cos(k * z);
        const val = sx * sy * sz + sx * cy * cz + cx * sy * cz + cx * cy * sz;
        const gx = cx * sy * sz + cx * cy * cz - sx * sy * cz - sx * cy * sz;
        const gy = sx * cy * sz - sx * sy * cz + cx * cy * cz - cx * sy * sz;
        const gz = sx * sy * cz - sx * cy * sz - cx * sy * sz + cx * cy * cz;
        return sheetDistance(val, gx, gy, gz, k, wallThickness);
      };
    }
    case 'neovius': {
      const k = TWO_PI / cellSize;
      return (x, y, z) => {
        const sx = Math.sin(k * x), sy = Math.sin(k * y), sz = Math.sin(k * z);
        const cx = Math.cos(k * x), cy = Math.cos(k * y), cz = Math.cos(k * z);
        const val = 3 * (cx + cy + cz) + 4 * cx * cy * cz;
        const gx = -sx * (3 + 4 * cy * cz);
        const gy = -sy * (3 + 4 * cx * cz);
        const gz = -sz * (3 + 4 * cx * cy);
        return sheetDistance(val, gx, gy, gz, k, wallThickness);
      };
    }
    case 'iwp': {
      const k = TWO_PI / cellSize;
      const k2 = 2 * k;
      return (x, y, z) => {
        const sx = Math.sin(k * x), sy = Math.sin(k * y), sz = Math.sin(k * z);
        const cx = Math.cos(k * x), cy = Math.cos(k * y), cz = Math.cos(k * z);
        const val = 2 * (cx * cy + cy * cz + cz * cx)
          - (Math.cos(k2 * x) + Math.cos(k2 * y) + Math.cos(k2 * z));
        const gx = 2 * sx * (2 * cx - cy - cz);
        const gy = 2 * sy * (2 * cy - cx - cz);
        const gz = 2 * sz * (2 * cz - cx - cy);
        return sheetDistance(val, gx, gy, gz, k, wallThickness);
      };
    }
    case 'spinodal': {
      const k0 = TWO_PI / cellSize;
      const waves = Array.from({ length: N_WAVES }, (_, i) => {
        const phi = TWO_PI * hashF(i, 0, fieldSeed);
        const cosTheta = 1 - 2 * hashF(i, 1, fieldSeed);
        const sinTheta = Math.sqrt(1 - cosTheta * cosTheta);
        return {
          kx: k0 * sinTheta * Math.cos(phi),
          ky: k0 * sinTheta * Math.sin(phi),
          kz: k0 * cosTheta,
          phase: TWO_PI * hashF(i, 2, fieldSeed),
        };
      });
      return (x, y, z) => {
        let sum = 0;
        let gx = 0;
        let gy = 0;
        let gz = 0;
        for (let i = 0; i < waves.length; i++) {
          const w = waves[i];
          const phase = w.kx * x + w.ky * y + w.kz * z + w.phase;
          sum += Math.cos(phase);
          const derivative = -Math.sin(phase);
          gx += derivative * w.kx;
          gy += derivative * w.ky;
          gz += derivative * w.kz;
        }
        const scale = 1 / Math.sqrt(N_WAVES);
        sum *= scale;
        gx *= scale;
        gy *= scale;
        gz *= scale;
        const safeGradient = Math.max(Math.hypot(gx, gy, gz), k0 * TPMS_GRADIENT_EPSILON_FACTOR);
        return Math.abs(sum) / safeGradient - wallThickness * 0.5;
      };
    }
    case 'bcc':
      return (x, y, z) => bccStrutSDF(x, y, z, cellSize, strutDiameter);
    case 'octet':
      return (x, y, z) => octetSDF(x, y, z, cellSize, strutDiameter);
    case 'diamond':
      return (x, y, z) => diamondStrutSDF(x, y, z, cellSize, strutDiameter);
    case 'hexagon':
      return (x, y, z) => hexagonPrismSDF(x, y, z, cellSize, strutDiameter);
    case 'triangle':
      return (x, y, z) => trianglePrismSDF(x, y, z, cellSize, strutDiameter);
    case 'voronoi':
      return (x, y, z) => voronoiSDF(x, y, z, cellSize, strutDiameter, fieldSeed);
  }
}

/** Whether a lattice type uses wallThickness (TPMS/sheet) vs strutDiameter (strut) */
export function isSheetType(t: LatticeType): boolean {
  return t === 'gyroid' || t === 'schwarzP' || t === 'schwarzD'
    || t === 'neovius' || t === 'iwp' || t === 'spinodal';
}

function tpmsValueFromTrig(
  latticeType: OptimizedTpmsType,
  sx: number,
  sy: number,
  sz: number,
  cx: number,
  cy: number,
  cz: number,
  c2x: number,
  c2y: number,
  c2z: number,
  k: number,
  wallThickness: number,
): number {
  switch (latticeType) {
    case 'gyroid': {
      const val = sx * cy + sy * cz + sz * cx;
      return sheetDistance(
        val,
        cx * cy - sz * sx,
        cy * cz - sx * sy,
        cz * cx - sy * sz,
        k,
        wallThickness,
      );
    }
    case 'schwarzP': {
      const val = cx + cy + cz;
      return sheetDistance(val, -sx, -sy, -sz, k, wallThickness);
    }
    case 'schwarzD': {
      const val = sx * sy * sz + sx * cy * cz + cx * sy * cz + cx * cy * sz;
      return sheetDistance(
        val,
        cx * sy * sz + cx * cy * cz - sx * sy * cz - sx * cy * sz,
        sx * cy * sz - sx * sy * cz + cx * cy * cz - cx * sy * sz,
        sx * sy * cz - sx * cy * sz - cx * sy * sz + cx * cy * cz,
        k,
        wallThickness,
      );
    }
    case 'neovius': {
      const val = 3 * (cx + cy + cz) + 4 * cx * cy * cz;
      return sheetDistance(
        val,
        -sx * (3 + 4 * cy * cz),
        -sy * (3 + 4 * cx * cz),
        -sz * (3 + 4 * cx * cy),
        k,
        wallThickness,
      );
    }
    case 'iwp': {
      const val = 2 * (cx * cy + cy * cz + cz * cx) - (c2x + c2y + c2z);
      return sheetDistance(
        val,
        2 * sx * (2 * cx - cy - cz),
        2 * sy * (2 * cy - cx - cz),
        2 * sz * (2 * cz - cx - cy),
        k,
        wallThickness,
      );
    }
  }
}

// ═══════════════════════════════════════════════════════════
//  Rotated / stretched lattices
// ═══════════════════════════════════════════════════════════

/**
 * Implicit TPMS value at lattice coordinate (ux, uy, uz). Its gradient with
 * respect to the lattice coordinate, divided by k, is written to `grad`.
 * Same formulas as the axis-aligned evaluators above.
 */
function tpmsImplicit(
  latticeType: OptimizedTpmsType,
  ux: number,
  uy: number,
  uz: number,
  k: number,
  grad: Float64Array,
): number {
  const sx = Math.sin(k * ux), sy = Math.sin(k * uy), sz = Math.sin(k * uz);
  const cx = Math.cos(k * ux), cy = Math.cos(k * uy), cz = Math.cos(k * uz);
  switch (latticeType) {
    case 'gyroid':
      grad[0] = cx * cy - sz * sx;
      grad[1] = cy * cz - sx * sy;
      grad[2] = cz * cx - sy * sz;
      return sx * cy + sy * cz + sz * cx;
    case 'schwarzP':
      grad[0] = -sx;
      grad[1] = -sy;
      grad[2] = -sz;
      return cx + cy + cz;
    case 'schwarzD':
      grad[0] = cx * sy * sz + cx * cy * cz - sx * sy * cz - sx * cy * sz;
      grad[1] = sx * cy * sz - sx * sy * cz + cx * cy * cz - cx * sy * sz;
      grad[2] = sx * sy * cz - sx * cy * sz - cx * sy * sz + cx * cy * cz;
      return sx * sy * sz + sx * cy * cz + cx * sy * cz + cx * cy * sz;
    case 'neovius':
      grad[0] = -sx * (3 + 4 * cy * cz);
      grad[1] = -sy * (3 + 4 * cx * cz);
      grad[2] = -sz * (3 + 4 * cx * cy);
      return 3 * (cx + cy + cz) + 4 * cx * cy * cz;
    case 'iwp':
      grad[0] = 2 * sx * (2 * cx - cy - cz);
      grad[1] = 2 * sy * (2 * cy - cx - cz);
      grad[2] = 2 * sz * (2 * cz - cx - cy);
      return 2 * (cx * cy + cy * cz + cz * cx)
        - (Math.cos(2 * k * ux) + Math.cos(2 * k * uy) + Math.cos(2 * k * uz));
  }
}

/** A segment in lattice-frame millimetres (cell coordinates times the stretch). */
type ScaledSegment = readonly [Vec3, Vec3];

function scaleSegments(segments: readonly (readonly [Vec3, Vec3])[], s: Vec3): ScaledSegment[] {
  const scale = (v: Vec3): Vec3 => [v[0] * s[0], v[1] * s[1], v[2] * s[2]];
  return segments.map(([a, b]) => [scale(a), scale(b)] as const);
}

/** Largest neighbour-cell search radius per axis for stretched Voronoi cells. */
const VORONOI_MAX_SEARCH_CELLS = 4;

/**
 * Lattice field for a rotated and/or stretched lattice (see
 * lattice-transform.ts for the frame convention). Every type evaluates its
 * unit cell at u = S⁻¹Rᵀp and measures distance in world millimetres:
 *
 * - Strut types (BCC, octet, diamond), Voronoi and the hexagon/triangle
 *   prisms measure exact Euclidean distance in the metric |S·Δu|, i.e. to the
 *   stretched skeleton, so strut diameter and the wall between holes stay
 *   exact in mm. Periodic wrapping keeps its axis-aligned justification: the
 *   BCC and octet cell contents are mirror-symmetric about the cell faces, and
 *   axis-aligned mirrors preserve a diagonal metric. Diamond's exact-distance
 *   cull margin becomes 0.3 · cellSize · min(cellScale) in mm.
 * - TPMS sheets keep the first-order |f| / |∇f| distance with the gradient
 *   taken in world space (|∇ₚf| = |S⁻¹∇ᵤf|; the rotation drops out). The zero
 *   set is exactly the transformed surface and wall thickness stays nominal to
 *   first order: the same approximation the axis-aligned sheets already make.
 *   Dividing by the Lipschitz factor instead would make stretched walls thinner
 *   or thicker by up to max/min cellScale.
 * - Spinodal wave vectors are transformed once (kₚ = R S⁻¹ kᵤ), so its
 *   gradient normalisation is as exact as before.
 *
 * Approximation (Voronoi only): the neighbour-site search widens along the
 * axes whose cells are relatively compressed, up to VORONOI_MAX_SEARCH_CELLS
 * cells, so F1/F2 may miss a nearer site at stretch ratios above that.
 */
function buildTransformedLatticeEvaluator(
  params: LatticeParams,
  fieldSeed: number,
  transform: LatticeTransform,
): (x: number, y: number, z: number) => number {
  const { latticeType, cellSize, wallThickness, strutDiameter } = params;
  const m = transform.m;
  const m0 = m[0], m1 = m[1], m2 = m[2];
  const m3 = m[3], m4 = m[4], m5 = m[5];
  const m6 = m[6], m7 = m[7], m8 = m[8];
  const [s0, s1, s2] = transform.scale;
  const L = cellSize;
  const r = strutDiameter / 2;
  const wrap = (v: number) => ((v % L) + L) % L;

  switch (latticeType) {
    case 'gyroid':
    case 'schwarzP':
    case 'schwarzD':
    case 'neovius':
    case 'iwp': {
      const k = TWO_PI / cellSize;
      const grad = new Float64Array(3);
      const i0 = 1 / s0, i1 = 1 / s1, i2 = 1 / s2;
      return (x, y, z) => {
        const val = tpmsImplicit(
          latticeType,
          m0 * x + m1 * y + m2 * z,
          m3 * x + m4 * y + m5 * z,
          m6 * x + m7 * y + m8 * z,
          k,
          grad,
        );
        return sheetDistance(val, grad[0] * i0, grad[1] * i1, grad[2] * i2, k, wallThickness);
      };
    }
    case 'spinodal': {
      const k0 = TWO_PI / cellSize;
      // The same hashed wave set as the axis-aligned field, with each wave
      // vector mapped to world space: kᵤ · (m p) = (mᵀ kᵤ) · p.
      const waves = Array.from({ length: N_WAVES }, (_, i) => {
        const phi = TWO_PI * hashF(i, 0, fieldSeed);
        const cosTheta = 1 - 2 * hashF(i, 1, fieldSeed);
        const sinTheta = Math.sqrt(1 - cosTheta * cosTheta);
        const kx = k0 * sinTheta * Math.cos(phi);
        const ky = k0 * sinTheta * Math.sin(phi);
        const kz = k0 * cosTheta;
        return {
          kx: m0 * kx + m3 * ky + m6 * kz,
          ky: m1 * kx + m4 * ky + m7 * kz,
          kz: m2 * kx + m5 * ky + m8 * kz,
          phase: TWO_PI * hashF(i, 2, fieldSeed),
        };
      });
      const gradientFloor = (k0 / transform.maxScale) * TPMS_GRADIENT_EPSILON_FACTOR;
      const scale = 1 / Math.sqrt(N_WAVES);
      return (x, y, z) => {
        let sum = 0;
        let gx = 0;
        let gy = 0;
        let gz = 0;
        for (let i = 0; i < waves.length; i++) {
          const w = waves[i];
          const phase = w.kx * x + w.ky * y + w.kz * z + w.phase;
          sum += Math.cos(phase);
          const derivative = -Math.sin(phase);
          gx += derivative * w.kx;
          gy += derivative * w.ky;
          gz += derivative * w.kz;
        }
        const safeGradient = Math.max(Math.hypot(gx, gy, gz) * scale, gradientFloor);
        return Math.abs(sum * scale) / safeGradient - wallThickness * 0.5;
      };
    }
    case 'bcc':
    case 'octet': {
      const cache = getStrutCache(L);
      const center: Vec3 = [L / 2, L / 2, L / 2];
      const segments: (readonly [Vec3, Vec3])[] = latticeType === 'bcc'
        ? [...cache.corners.map((corner) => [center, corner] as const), ...cache.edges]
        : cache.octetStruts;
      const scaled = scaleSegments(segments, transform.scale);
      return (x, y, z) => {
        const p: Vec3 = [
          wrap(m0 * x + m1 * y + m2 * z) * s0,
          wrap(m3 * x + m4 * y + m5 * z) * s1,
          wrap(m6 * x + m7 * y + m8 * z) * s2,
        ];
        let minDist = Infinity;
        for (let i = 0; i < scaled.length; i++) {
          const d = distToSegment(p, scaled[i][0], scaled[i][1]);
          if (d < minDist) minDist = d;
        }
        return minDist - r;
      };
    }
    case 'diamond': {
      const bins = getStrutCache(L).diamondBins.map((bin) => scaleSegments(bin, transform.scale));
      const n = DIAMOND_BINS_PER_AXIS;
      const binOf = (v: number) => Math.min(n - 1, Math.floor((v / L) * n));
      return (x, y, z) => {
        const lx = wrap(m0 * x + m1 * y + m2 * z);
        const ly = wrap(m3 * x + m4 * y + m5 * z);
        const lz = wrap(m6 * x + m7 * y + m8 * z);
        const bin = bins[binOf(lx) + binOf(ly) * n + binOf(lz) * n * n];
        const p: Vec3 = [lx * s0, ly * s1, lz * s2];
        let minDist = Infinity;
        for (let i = 0; i < bin.length; i++) {
          const d = distToSegment(p, bin[i][0], bin[i][1]);
          if (d < minDist) minDist = d;
        }
        return minDist - r;
      };
    }
    case 'voronoi': {
      const reach = (s: number) => Math.min(
        VORONOI_MAX_SEARCH_CELLS,
        Math.max(1, Math.ceil(transform.maxScale / s - 1e-9)),
      );
      const rx = reach(s0), ry = reach(s1), rz = reach(s2);
      const invL = 1 / L;
      return (x, y, z) => {
        const ux = m0 * x + m1 * y + m2 * z;
        const uy = m3 * x + m4 * y + m5 * z;
        const uz = m6 * x + m7 * y + m8 * z;
        const ix = Math.floor(ux * invL);
        const iy = Math.floor(uy * invL);
        const iz = Math.floor(uz * invL);
        let f1 = Infinity;
        let f2 = Infinity;
        for (let dz = -rz; dz <= rz; dz++) {
          for (let dy = -ry; dy <= ry; dy++) {
            for (let dx = -rx; dx <= rx; dx++) {
              const cx = ix + dx, cy = iy + dy, cz = iz + dz;
              const ddx = (ux - (cx + hash3f(cx, cy, cz, 0, fieldSeed)) * L) * s0;
              const ddy = (uy - (cy + hash3f(cx, cy, cz, 1, fieldSeed)) * L) * s1;
              const ddz = (uz - (cz + hash3f(cx, cy, cz, 2, fieldSeed)) * L) * s2;
              const d = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
              if (d < f1) { f2 = f1; f1 = d; }
              else if (d < f2) { f2 = d; }
            }
          }
        }
        return (f2 - f1) * 0.5 - r;
      };
    }
    case 'hexagon': {
      const side = cellSize / SQRT3;
      // Pointy-top outline, as in sdHexagon2D.
      const outline = unitPolygonVertices(6).map(([vx, vy]) => [vy * side * s0, vx * side * s1] as const);
      return (x, y, z) => {
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return Infinity;
        const ux = m0 * x + m1 * y + m2 * z;
        const uy = m3 * x + m4 * y + m5 * z;
        if (!Number.isFinite(ux / side) || !Number.isFinite(uy / side)) return Infinity;
        // Cell membership is affine-invariant, so the nearest centre in cell
        // coordinates names the containing cell, whose walls are nearest in mm.
        const [cx, cy] = hexCellCenter(ux, uy, side);
        const px = (ux - cx) * s0;
        const py = (uy - cy) * s1;
        let minDist = Infinity;
        for (let i = 0; i < outline.length; i++) {
          const a = outline[i];
          const b = outline[(i + 1) % outline.length];
          const d = distToSegment2D(px, py, a[0], a[1], b[0], b[1]);
          if (d < minDist) minDist = d;
        }
        return minDist - r;
      };
    }
    case 'triangle': {
      const spacing = cellSize * SQRT3 / 2;
      // The plane n·u = c lies |n·u - c| / |S⁻¹n| mm from a world point.
      const families = [[0, 1], [-SQRT3 / 2, 0.5], [SQRT3 / 2, 0.5]].map(([nx, ny]) => ({
        nx,
        ny,
        toMm: 1 / Math.hypot(nx / s0, ny / s1),
      }));
      return (x, y, z) => {
        const ux = m0 * x + m1 * y + m2 * z;
        const uy = m3 * x + m4 * y + m5 * z;
        let d = Infinity;
        for (const family of families) {
          const proj = ux * family.nx + uy * family.ny;
          const mod = ((proj % spacing) + spacing) % spacing;
          const dist = Math.min(mod, spacing - mod) * family.toMm;
          if (dist < d) d = dist;
        }
        return d - r;
      };
    }
  }
}

// ═══════════════════════════════════════════════════════════
//  Graded density
// ═══════════════════════════════════════════════════════════

/** Graded density fades from the skin toward the core over this many cells. */
export const GRADIENT_FALLOFF_CELLS = 3;

/**
 * Half of the nominal lattice thickness that the field's zero level set
 * encodes, in mm. Sheet types (TPMS and spinodal) return `|f|/|grad f| -
 * wallThickness/2`; strut types (BCC, octet, diamond), the perforated-skin
 * prisms (hexagon, triangle: the wall between holes) and Voronoi foam (half
 * the bisector gap) return `distance - strutDiameter/2`.
 */
export function gradientBaseHalfThickness(params: LatticeParams): number {
  return (isSheetType(params.latticeType) ? params.wallThickness : params.strutDiameter) * 0.5;
}

/** Applies graded density to a raw lattice value, given the object distance. */
export type LatticeGrader = (lat: number, objectDistance: number) => number;

/**
 * Graded density: thicken the lattice near the skin. Subtracting an offset
 * from the lattice field moves its zero level set outward, so local wall or
 * strut thickness becomes `(1 + strength * exp(-depth / (3 * cellSize)))`
 * times the nominal value: strength 1 doubles it at the skin, fading toward
 * the nominal thickness a few cells into the core. `depth` is measured from
 * the object surface, or from the inside of the shell when the lattice sits
 * under one (`measureFromShellInterior`).
 *
 * Approximation: the offset varies in space, so the result is no longer an
 * exact distance. Its gradient is at most
 * `strength * baseHalfThickness / (3 * cellSize)` (about 0.02 for the
 * defaults), so the field's Lipschitz bound grows by at most that much; the
 * lattice fields are already first-order distance estimates.
 *
 * Returns null when grading is off, so callers leave the field untouched and
 * ungraded output stays bit-identical.
 */
export function buildLatticeGrader(params: LatticeParams, measureFromShellInterior: boolean): LatticeGrader | null {
  if (!params.gradientEnabled) return null;
  const strength = Math.min(1, Math.max(0, params.gradientStrength));
  const amplitude = strength * gradientBaseHalfThickness(params);
  const falloff = params.cellSize * GRADIENT_FALLOFF_CELLS;
  if (!(amplitude > 0) || !(falloff > 0)) return null;
  const skinOffset = measureFromShellInterior ? params.shellThickness : 0;
  return (lat, objectDistance) => {
    const depth = Math.max(0, -(objectDistance + skinOffset));
    return lat - amplitude * Math.exp(-depth / falloff);
  };
}

function combinedLatticeSdfValue(
  dObj: number,
  lat: number,
  params: LatticeParams,
  blendK: number,
  grader: LatticeGrader | null,
): number {
  const { shellThickness, noShell, surfaceOnly, surfaceDepth, variant } = params;
  const adjustedLat = grader ? grader(lat, dObj) : lat;

  if (surfaceOnly) return Math.max(adjustedLat, Math.max(dObj, -(dObj + surfaceDepth)));
  if (noShell) return Math.max(adjustedLat, dObj);

  const shellSdf = Math.max(dObj, -(dObj + shellThickness));
  if (variant === 'shell_core') {
    const coreSdf = -(dObj + shellThickness);
    return smoothMin(shellSdf, Math.max(-coreSdf, adjustedLat), blendK);
  }
  return smoothMin(shellSdf, Math.max(adjustedLat, dObj), blendK);
}

type ConstraintApplier = (value: number, x: number, y: number, z: number, objectDistance: number) => number;

function attachTpmsGridSampler(
  target: SdfFunction,
  objectSdf: (x: number, y: number, z: number) => number,
  params: LatticeParams,
  blendK: number,
  grader: LatticeGrader | null,
  applyConstraints: ConstraintApplier | null = null,
): SdfFunction {
  if (!supportsOptimizedTpms(params.latticeType)) return target;
  // The separable sin/cos tables only hold for an axis-aligned, unstretched
  // lattice; transformed fields are sampled pointwise instead.
  if (latticeTransformFor(params)) return target;

  const latticeType = params.latticeType;
  const k = TWO_PI / params.cellSize;
  const k2 = 2 * k;

  target.sampleField = (bounds, resolution, out, onProgress) => {
    const count = resolution + 1;
    const strideY = count;
    const strideZ = count * count;
    const minX = bounds.min[0];
    const minY = bounds.min[1];
    const minZ = bounds.min[2];
    const dx = (bounds.max[0] - minX) / resolution;
    const dy = (bounds.max[1] - minY) / resolution;
    const dz = (bounds.max[2] - minZ) / resolution;

    const sinX = new Float64Array(count);
    const cosX = new Float64Array(count);
    const sinY = new Float64Array(count);
    const cosY = new Float64Array(count);
    const sinZ = new Float64Array(count);
    const cosZ = new Float64Array(count);
    const cos2X = latticeType === 'iwp' ? new Float64Array(count) : null;
    const cos2Y = latticeType === 'iwp' ? new Float64Array(count) : null;
    const cos2Z = latticeType === 'iwp' ? new Float64Array(count) : null;

    for (let i = 0; i < count; i++) {
      const x = minX + i * dx;
      const y = minY + i * dy;
      const z = minZ + i * dz;
      sinX[i] = Math.sin(k * x);
      cosX[i] = Math.cos(k * x);
      sinY[i] = Math.sin(k * y);
      cosY[i] = Math.cos(k * y);
      sinZ[i] = Math.sin(k * z);
      cosZ[i] = Math.cos(k * z);
      if (cos2X && cos2Y && cos2Z) {
        cos2X[i] = Math.cos(k2 * x);
        cos2Y[i] = Math.cos(k2 * y);
        cos2Z[i] = Math.cos(k2 * z);
      }
    }

    for (let z = 0; z < count; z++) {
      if (onProgress) onProgress(z / resolution);
      const pz = minZ + z * dz;
      const sz = sinZ[z];
      const cz = cosZ[z];
      const c2z = cos2Z ? cos2Z[z] : 0;
      for (let y = 0; y < count; y++) {
        const py = minY + y * dy;
        const sy = sinY[y];
        const cy = cosY[y];
        const c2y = cos2Y ? cos2Y[y] : 0;
        const rowOffset = y * strideY + z * strideZ;
        for (let x = 0; x < count; x++) {
          const px = minX + x * dx;
          const lat = tpmsValueFromTrig(
            latticeType,
            sinX[x],
            sy,
            sz,
            cosX[x],
            cy,
            cz,
            cos2X ? cos2X[x] : 0,
            c2y,
            c2z,
            k,
            params.wallThickness,
          );
          const objectDistance = objectSdf(px, py, pz);
          const value = combinedLatticeSdfValue(
            objectDistance,
            lat,
            params,
            blendK,
            grader,
          );
          out[rowOffset + x] = applyConstraints
            ? applyConstraints(value, px, py, pz, objectDistance)
            : value;
        }
      }
    }
  };

  return target;
}

// ═══════════════════════════════════════════════════════════
//  Combined SDF builders
// ═══════════════════════════════════════════════════════════

export interface LatticeSdfOptions {
  bvh: MeshDistance;
  params: LatticeParams;
  generationSeed?: number;
  keepOutTris?: Set<number>;
  keepInTris?: Set<number>;
}

/**
 * Union solid material into painted imported-mesh regions. Keep-in preserves
 * the requested depth below painted faces; keep-out preserves an intact
 * process-safe surface skin. Smooth unions keep region borders continuous.
 */
function buildConstraintApplier(
  bvh: MeshDistance,
  params: LatticeParams,
  keepOutTris: Set<number> | undefined,
  keepInTris: Set<number> | undefined,
  blendK: number,
): ConstraintApplier | null {
  const keepInBvh = keepInTris && keepInTris.size > 0 ? bvh.subset(keepInTris) : null;
  const keepOutBvh = keepOutTris && keepOutTris.size > 0 ? bvh.subset(keepOutTris) : null;
  if (!keepInBvh && !keepOutBvh) return null;

  const keepInDepth = Math.max(0.01, params.keepInDepth);
  const keepOutSkin = Math.max(params.shellThickness, params.minFeatureSize, 0.01);

  return (value, x, y, z, objectDistance) => {
    let constrained = value;
    if (keepInBvh) {
      const solid = Math.max(
        objectDistance,
        keepInBvh.closestDistance(x, y, z) - keepInDepth,
      );
      constrained = smoothMin(constrained, solid, blendK);
    }
    if (keepOutBvh) {
      const skinBand = Math.max(objectDistance, -(objectDistance + keepOutSkin));
      const skin = Math.max(
        skinBand,
        keepOutBvh.closestDistance(x, y, z) - keepOutSkin,
      );
      constrained = smoothMin(constrained, skin, blendK);
    }
    return constrained;
  };
}

export interface SurfaceHexSample {
  pos: Vec3;
  normal: Vec3;
  holeScale?: number;
}

function basisFromNormal(n: Vec3): { t: Vec3; b: Vec3; n: Vec3 } {
  const normal = normalize(n);
  const ref: Vec3 = Math.abs(normal[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const t = normalize(cross(ref, normal));
  const b = normalize(cross(normal, t));
  return { t, b, n: normal };
}

export interface PerforationHole {
  /** Position in the sample list. */
  index: number;
  pos: Vec3;
  tangent: Vec3;
  bitangent: Vec3;
  normal: Vec3;
  circumRadius: number;
}

export interface PerforationIndex {
  /** Half the length of every hole along its axis (mm). */
  halfDepth: number;
  /** The holes that can reach a point. The array is shared; do not change it. */
  near: (x: number, y: number, z: number) => readonly PerforationHole[];
}

/**
 * The holes cut at these samples, found by position. Holes farther than one
 * hash cell away are left out, so a cell is at least as long as a hole reaches
 * from its sample.
 */
export function indexPerforations(
  samples: readonly SurfaceHexSample[],
  geometry: PerforationGeometry,
  cellSize: number,
): PerforationIndex {
  const { bandDepth, circumRadius } = geometry;
  // Holes overshoot the band on both sides so they always cut clean through it.
  const halfDepth = bandDepth * 1.1;
  const cell = Math.max(cellSize, Math.hypot(halfDepth, circumRadius));
  const buckets = new Map<string, PerforationHole[]>();
  samples.forEach((sample, index) => {
    const { t, b, n } = basisFromNormal(sample.normal);
    const hole: PerforationHole = {
      index,
      pos: sample.pos,
      tangent: t,
      bitangent: b,
      normal: n,
      circumRadius: circumRadius * Math.min(1, sample.holeScale ?? 1),
    };
    const key = `${Math.floor(sample.pos[0] / cell)},${Math.floor(sample.pos[1] / cell)},${Math.floor(sample.pos[2] / cell)}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(hole);
    else buckets.set(key, [hole]);
  });

  // Samples are read in grid order, so nearly every lookup repeats the last cell.
  const nearby = new Map<string, PerforationHole[]>();
  let lastX = NaN, lastY = NaN, lastZ = NaN;
  let holes: PerforationHole[] = [];
  const holesNear = (cx: number, cy: number, cz: number): PerforationHole[] => {
    if (cx === lastX && cy === lastY && cz === lastZ) return holes;
    lastX = cx; lastY = cy; lastZ = cz;
    const key = `${cx},${cy},${cz}`;
    const cached = nearby.get(key);
    if (cached) return holes = cached;
    holes = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (bucket) holes.push(...bucket);
        }
      }
    }
    nearby.set(key, holes);
    return holes;
  };

  return {
    halfDepth,
    near: (x, y, z) => holesNear(Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell)),
  };
}

/** Signed distance to the union of polygon prisms centred on the samples and running along their normals. */
function buildPerforationSdf(
  samples: readonly SurfaceHexSample[],
  geometry: PerforationGeometry,
  cellSize: number,
): (x: number, y: number, z: number) => number {
  if (samples.length === 0) return () => Infinity;
  const { sides } = geometry;
  const { halfDepth, near } = indexPerforations(samples, geometry, cellSize);

  return (x, y, z) => {
    let minD = Infinity;
    for (const hole of near(x, y, z)) {
      const dx = x - hole.pos[0], dy = y - hole.pos[1], dz = z - hole.pos[2];
      const axial = Math.abs(dx * hole.normal[0] + dy * hole.normal[1] + dz * hole.normal[2]) - halfDepth;
      if (axial >= minD) continue;
      const u = dx * hole.tangent[0] + dy * hole.tangent[1] + dz * hole.tangent[2];
      const v = dx * hole.bitangent[0] + dy * hole.bitangent[1] + dz * hole.bitangent[2];
      // The polygon lies inside its circumscribed circle, so this bounds its distance from below.
      if (Math.sqrt(u * u + v * v) - hole.circumRadius >= minD) continue;
      minD = Math.min(minD, Math.max(sdRegularPolygon2D(u, v, hole.circumRadius, sides), axial));
    }
    return minD;
  };
}

/**
 * Perforated surface band, `surfaceDepth` deep, from Poisson-sampled surface
 * points. Hole sizes come from `layoutPerforations`, which keeps the requested
 * wall between them. Each hole is oriented by its sample's surface normal and
 * the samples have no global lattice frame, so latticeRotationDeg and
 * cellScale do not apply here (they do apply to the hexagon/triangle prism
 * fields used by the other skin modes).
 */
export function buildSurfaceHexLattice(
  objectSdf: (x: number, y: number, z: number) => number,
  params: LatticeParams,
  samples: SurfaceHexSample[]
): (x: number, y: number, z: number) => number {
  const geometry = perforationGeometry(params);
  const { bandDepth } = geometry;
  const holes = buildPerforationSdf(samples, geometry, params.cellSize);

  return (x: number, y: number, z: number) => {
    const dObj = objectSdf(x, y, z);
    const bandSdf = Math.max(dObj, -(dObj + bandDepth));
    return Math.max(bandSdf, -holes(x, y, z));
  };
}

export function buildCombinedSDF(opts: LatticeSdfOptions): SdfFunction {
  const { bvh, params } = opts;
  const { shellThickness, noShell, surfaceOnly, surfaceDepth, cellSize, wallThickness, strutDiameter, latticeType } = params;
  const variant = effectiveVariant(params);
  const blendK = Math.min(wallThickness, strutDiameter) * 0.3;
  const latticeFn = buildLatticeEvaluator(params, opts.generationSeed);
  // Imported meshes grade from the inside of the shell only for shell + core.
  const grader = buildLatticeGrader(params, !noShell && !surfaceOnly && variant === 'shell_core');
  const sdf = (x: number, y: number, z: number) => bvh.signedDistance([x, y, z]);
  const applyConstraints = buildConstraintApplier(
    bvh,
    params,
    opts.keepOutTris,
    opts.keepInTris,
    blendK,
  );

  const sampleLattice = (x: number, y: number, z: number, dObj: number) => {
    if (variant !== 'implicit_conformal' || (latticeType !== 'hexagon' && latticeType !== 'triangle')) {
      return latticeFn(x, y, z);
    }
    const [u, v, w] = conformalCoords(sdf, x, y, z, dObj, cellSize);
    return latticeFn(u, v, w);
  };

  // ── Surface-only mode ──
  if (surfaceOnly) {
    const result: SdfFunction = (x, y, z) => {
      const dObj = sdf(x, y, z);
      const bandSdf = Math.max(dObj, -(dObj + surfaceDepth));
      const rawLat = sampleLattice(x, y, z, dObj);
      const lat = grader ? grader(rawLat, dObj) : rawLat;
      const value = Math.max(lat, bandSdf);
      return applyConstraints ? applyConstraints(value, x, y, z, dObj) : value;
    };
    return attachTpmsGridSampler(result, sdf, params, blendK, grader, applyConstraints);
  }

  // ── No-shell mode ──
  if (noShell) {
    const result: SdfFunction = (x, y, z) => {
      const dObj = sdf(x, y, z);
      const rawLat = sampleLattice(x, y, z, dObj);
      const lat = grader ? grader(rawLat, dObj) : rawLat;
      const value = Math.max(lat, dObj);
      return applyConstraints ? applyConstraints(value, x, y, z, dObj) : value;
    };
    return attachTpmsGridSampler(result, sdf, params, blendK, grader, applyConstraints);
  }

  if (variant === 'shell_core') {
    const result: SdfFunction = (x, y, z) => {
      const dObj = sdf(x, y, z);
      const shellSdf = Math.max(dObj, -(dObj + shellThickness));
      const coreSdf = -(dObj + shellThickness);
      const rawLat = sampleLattice(x, y, z, dObj);
      const lat = grader ? grader(rawLat, dObj) : rawLat;
      const value = smoothMin(shellSdf, Math.max(-coreSdf, lat), blendK);
      return applyConstraints ? applyConstraints(value, x, y, z, dObj) : value;
    };
    return withEscapeHoles(
      attachTpmsGridSampler(result, sdf, params, blendK, grader, applyConstraints),
      params,
      bvh.getBounds(),
    );
  } else {
    const result: SdfFunction = (x, y, z) => {
      const dObj = sdf(x, y, z);
      const rawLat = sampleLattice(x, y, z, dObj);
      const lat = grader ? grader(rawLat, dObj) : rawLat;
      const shellSdf = Math.max(dObj, -(dObj + shellThickness));
      const value = smoothMin(shellSdf, Math.max(lat, dObj), blendK);
      return applyConstraints ? applyConstraints(value, x, y, z, dObj) : value;
    };
    return attachTpmsGridSampler(result, sdf, params, blendK, grader, applyConstraints);
  }
}

/**
 * Generic analytic-SDF lattice builder.
 * Provide a signed distance function for the object boundary and this
 * handles all the shell/noShell/surfaceOnly/variant logic.
 */
export function buildAnalyticLattice(
  objectSdf: (x: number, y: number, z: number) => number,
  params: LatticeParams,
  bounds: BoundingBox | null = null,
  generationSeed = DEFAULT_GENERATION_SEED,
): SdfFunction {
  const { shellThickness, noShell, surfaceOnly, surfaceDepth, cellSize, wallThickness, strutDiameter, latticeType } = params;
  const variant = effectiveVariant(params);
  const blendK = Math.min(wallThickness, strutDiameter) * 0.3;
  const latticeFn = buildLatticeEvaluator(params, generationSeed);
  // Analytic shapes grade from the inside of the shell whenever there is one.
  const grader = buildLatticeGrader(params, !noShell && !surfaceOnly);

  const result: SdfFunction = (x, y, z) => {
    const dObj = objectSdf(x, y, z);

    let lat = latticeFn(x, y, z);
    if (variant === 'implicit_conformal' && (latticeType === 'hexagon' || latticeType === 'triangle')) {
      const [u, v, w] = conformalCoords(objectSdf, x, y, z, dObj, cellSize);
      lat = latticeFn(u, v, w);
    }
    if (grader) lat = grader(lat, dObj);

    if (surfaceOnly) return Math.max(lat, Math.max(dObj, -(dObj + surfaceDepth)));
    if (noShell) return Math.max(lat, dObj);

    const shellSdf = Math.max(dObj, -(dObj + shellThickness));
    if (variant === 'shell_core') {
      const coreSdf = -(dObj + shellThickness);
      return smoothMin(shellSdf, Math.max(-coreSdf, lat), blendK);
    } else {
      return smoothMin(shellSdf, Math.max(lat, dObj), blendK);
    }
  };

  return withEscapeHoles(
    attachTpmsGridSampler(result, objectSdf, params, blendK, grader),
    params,
    bounds,
  );
}

export function buildSphereLattice(
  radius: number,
  params: LatticeParams,
  generationSeed = DEFAULT_GENERATION_SEED,
): SdfFunction {
  return buildAnalyticLattice(
    sphereSdf(radius),
    params,
    { min: [-radius, -radius, -radius], max: [radius, radius, radius] },
    generationSeed,
  );
}

export function buildCubeLattice(
  halfSize: number,
  params: LatticeParams,
  generationSeed = DEFAULT_GENERATION_SEED,
): SdfFunction {
  return buildAnalyticLattice(
    cubeSdf(halfSize),
    params,
    { min: [-halfSize, -halfSize, -halfSize], max: [halfSize, halfSize, halfSize] },
    generationSeed,
  );
}

export function buildCylinderLattice(
  radius: number,
  halfHeight: number,
  params: LatticeParams,
  generationSeed = DEFAULT_GENERATION_SEED,
): SdfFunction {
  return buildAnalyticLattice(
    cylinderSdf(radius, halfHeight),
    params,
    { min: [-radius, -radius, -halfHeight], max: [radius, radius, halfHeight] },
    generationSeed,
  );
}

export function buildTorusLattice(
  majorRadius: number,
  tubeRadius: number,
  params: LatticeParams,
  generationSeed = DEFAULT_GENERATION_SEED,
): SdfFunction {
  return buildAnalyticLattice(torusSdf(majorRadius, tubeRadius), params, {
    min: [-(majorRadius + tubeRadius), -(majorRadius + tubeRadius), -tubeRadius],
    max: [majorRadius + tubeRadius, majorRadius + tubeRadius, tubeRadius],
  }, generationSeed);
}

export function buildCapsuleLattice(
  radius: number,
  halfHeight: number,
  params: LatticeParams,
  generationSeed = DEFAULT_GENERATION_SEED,
): SdfFunction {
  return buildAnalyticLattice(capsuleSdf(radius, halfHeight), params, {
    min: [-radius, -radius, -(halfHeight + radius)],
    max: [radius, radius, halfHeight + radius],
  }, generationSeed);
}

/**
 * Lattice field for a built-in sample shape at its fixed dimensions
 * (`SAMPLE_SHAPE_DIMENSIONS`). Generation, tile workers, parity fixtures and
 * validation all build sample-shape fields through this one function.
 */
export function buildSampleShapeLattice(
  shape: SampleShape,
  sphereRadius: number,
  params: LatticeParams,
  generationSeed = DEFAULT_GENERATION_SEED,
): SdfFunction {
  switch (shape) {
    case 'sphere':
      return buildSphereLattice(sampleSphereRadius(sphereRadius), params, generationSeed);
    case 'cube':
      return buildCubeLattice(SAMPLE_SHAPE_DIMENSIONS.cube.halfSize, params, generationSeed);
    case 'cylinder': {
      const { radius, halfHeight } = SAMPLE_SHAPE_DIMENSIONS.cylinder;
      return buildCylinderLattice(radius, halfHeight, params, generationSeed);
    }
    case 'torus': {
      const { majorRadius, tubeRadius } = SAMPLE_SHAPE_DIMENSIONS.torus;
      return buildTorusLattice(majorRadius, tubeRadius, params, generationSeed);
    }
    case 'capsule': {
      const { radius, halfHeight } = SAMPLE_SHAPE_DIMENSIONS.capsule;
      return buildCapsuleLattice(radius, halfHeight, params, generationSeed);
    }
  }
}
