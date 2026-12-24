import { describe, expect, it } from 'vitest';
import { shouldApplyEscapeHoles } from './escape-holes';
import { buildAnalyticLattice, buildSurfaceHexLattice, hexagonPrismSDF, type SurfaceHexSample } from './lattice';
import { marchingCubes } from './marching-cubes';
import { effectiveVariant, isPerforatedBand, layoutPerforations, perforationGeometry } from './perforation';
import { sampleShapeBounds, sampleShapeObjectSdf } from './sample-shapes';
import { checkMinThickness, checkTopology, perforatedFaces } from './validation';
import { useStore } from '../store/useStore';
import { DEFAULT_PARAMS, type LatticeParams, type SampleShape } from '../types/project';
import { SAMPLE_SHAPE_DIMENSIONS } from './sample-shapes';
import { generateShapeSurfaceSamples } from '../workers/surface-sampling';
import type { Vec3 } from './vec3';

const { cube, cylinder, torus, capsule } = SAMPLE_SHAPE_DIMENSIONS;
const SHAPE_SAMPLING = {
  radius: 25, halfSize: cube.halfSize, cylRadius: cylinder.radius, cylHalfHeight: cylinder.halfHeight,
  torusMajor: torus.majorRadius, torusTube: torus.tubeRadius, capRadius: capsule.radius, capHalfHeight: capsule.halfHeight,
};

/** The parameters the app sets when the type is picked. */
function shippedParams(type: 'hexagon' | 'triangle'): LatticeParams {
  useStore.getState().resetProject();
  useStore.getState().setLatticeType(type);
  return useStore.getState().params;
}

function shapeSamples(shape: SampleShape, params: LatticeParams, count: number): SurfaceHexSample[] {
  return generateShapeSurfaceSamples(shape, SHAPE_SAMPLING, count, params.cellSize * 0.75, 11);
}

/** Smallest distance between two hole axes over the band depth, by dense sampling. */
function axisDistance(a: SurfaceHexSample, b: SurfaceHexSample, depth: number): number {
  const at = (s: SurfaceHexSample, t: number): Vec3 => [
    s.pos[0] - s.normal[0] * t, s.pos[1] - s.normal[1] * t, s.pos[2] - s.normal[2] * t,
  ];
  let least = Infinity;
  for (let i = 0; i <= 25; i++) {
    for (let j = 0; j <= 25; j++) {
      const p = at(a, (depth * i) / 25), q = at(b, (depth * j) / 25);
      least = Math.min(least, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
    }
  }
  return least;
}

describe('skin modes of hexagon and triangle lattices', () => {
  const base: LatticeParams = { ...DEFAULT_PARAMS, latticeType: 'hexagon', variant: 'implicit_conformal' };

  it('perforates only in surface-band mode', () => {
    expect(isPerforatedBand({ ...base, surfaceOnly: true })).toBe(true);
    expect(isPerforatedBand(base)).toBe(false);
    expect(isPerforatedBand({ ...base, latticeType: 'gyroid', surfaceOnly: true })).toBe(false);
  });

  it('uses the shell-and-core layout for the other modes, so escape holes apply to a solid skin', () => {
    expect(effectiveVariant(base)).toBe('shell_core');
    expect(effectiveVariant({ ...base, surfaceOnly: true })).toBe('implicit_conformal');
    expect(effectiveVariant({ ...base, latticeType: 'gyroid' })).toBe('implicit_conformal');
    expect(shouldApplyEscapeHoles({ ...base, escapeHoles: true })).toBe(true);
    expect(shouldApplyEscapeHoles({ ...base, escapeHoles: true, surfaceOnly: true })).toBe(false);
  });

  it.each(['hexagon', 'triangle'] as const)('%s: solid skin, open lattice and surface band differ inside the part', (latticeType) => {
    const params = { ...base, latticeType };
    const object = sampleShapeObjectSdf('cube', 25);
    const solidShare = (sdf: (x: number, y: number, z: number) => number, depthFrom: number, depthTo: number) => {
      let solid = 0, total = 0;
      for (let x = -14.75; x < 15; x += 0.5) {
        for (let y = -14.75; y < 15; y += 0.5) {
          for (const z of [0.3, 14.3]) {
            const depth = -object(x, y, z);
            if (depth < depthFrom || depth > depthTo) continue;
            total++;
            if (sdf(x, y, z) < 0) solid++;
          }
        }
      }
      return solid / total;
    };
    const shell = buildAnalyticLattice(object, params);
    const open = buildAnalyticLattice(object, { ...params, noShell: true });
    // The skin is solid, its core is a lattice, and the open mode has no skin.
    expect(solidShare(shell, 0.05, 1.4)).toBe(1);
    expect(solidShare(shell, 3, 15)).toBeGreaterThan(0.05);
    expect(solidShare(shell, 3, 15)).toBeLessThan(0.98);
    expect(solidShare(open, 0.05, 1.4)).toBeLessThan(0.98);
    const band = buildSurfaceHexLattice(object, { ...params, surfaceOnly: true, surfaceDepth: 5 }, []);
    // Band depth is the requested 5 mm, not capped at the 1.5 mm shell thickness.
    expect(band(0, 0, 15 - 4.9)).toBeLessThan(0);
    expect(band(0, 0, 15 - 5.1)).toBeGreaterThan(0);
  });
});

describe('honeycomb prisms', () => {
  it('share one wall between neighbouring cells', () => {
    const size = 8, strut = 1.2;
    // Neighbouring centres are one cell size apart; the wall runs halfway between them.
    for (const angle of [0, 60, 120, 180, 240, 300]) {
      const x = Math.cos((angle * Math.PI) / 180) * size * 0.5;
      const y = Math.sin((angle * Math.PI) / 180) * size * 0.5;
      expect(hexagonPrismSDF(x, y, 0, size, strut)).toBeCloseTo(-strut / 2, 9);
    }
    expect(hexagonPrismSDF(0, 0, 0, size, strut)).toBeCloseTo(size / 2 - strut / 2, 9);
  });
});

describe('perforation layout', () => {
  it.each(['cube', 'sphere', 'torus'] as const)('%s: keeps the requested wall between hole axes at every depth', (shape) => {
    const params = { ...shippedParams('hexagon'), surfaceDepth: 4 };
    const geometry = perforationGeometry(params);
    const holes = layoutPerforations(shapeSamples(shape, params, 320), sampleShapeObjectSdf(shape, 25), geometry);
    expect(holes.length).toBeGreaterThan(30);
    for (let i = 0; i < holes.length; i++) {
      const radius = holes[i].holeScale! * geometry.circumRadius;
      expect(holes[i].holeScale).toBeGreaterThan(0.3);
      expect(holes[i].holeScale).toBeLessThanOrEqual(1);
      for (let j = i + 1; j < holes.length; j++) {
        const [a, b] = [holes[i].pos, holes[j].pos];
        if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 16) continue;
        const wall = axisDistance(holes[i], holes[j], geometry.bandDepth) - radius - holes[j].holeScale! * geometry.circumRadius;
        expect(wall).toBeGreaterThanOrEqual(geometry.wall - 1e-6);
      }
    }
  });

  it('keeps holes a full wall away from the edges of a cube', () => {
    const params = shippedParams('hexagon');
    const geometry = perforationGeometry(params);
    const holes = layoutPerforations(shapeSamples('cube', params, 320), sampleShapeObjectSdf('cube', 25), geometry);
    for (const { pos, normal, holeScale } of holes) {
      for (let axis = 0; axis < 3; axis++) {
        if (Math.abs(normal[axis]) > 0.5) continue;
        // Eight probes around the hole leave at most a cos(22.5°) gap between them.
        expect(15 - Math.abs(pos[axis])).toBeGreaterThanOrEqual((geometry.wall + holeScale! * geometry.circumRadius) * Math.cos(Math.PI / 8));
      }
    }
  });

  it('is deterministic and leaves its input alone', () => {
    const params = shippedParams('triangle');
    const samples = shapeSamples('sphere', params, 200);
    const before = JSON.stringify(samples);
    const run = () => JSON.stringify(layoutPerforations(samples, sampleShapeObjectSdf('sphere', 25), perforationGeometry(params)));
    expect(run()).toBe(run());
    expect(JSON.stringify(samples)).toBe(before);
  });

  const SHIPPED = (['hexagon', 'triangle'] as const).flatMap((type) => (
    ['sphere', 'cube', 'cylinder', 'torus', 'capsule'] as const).map((shape) => [type, shape] as const));
  it.each(SHIPPED)('%s on the %s passes its own thickness and mesh checks with the shipped values', (type, shape) => {
    // Regression: 1.8 mm walls were checked against a 2 mm minimum, and the
    // walls between holes really measured as little as 0.14 mm.
    const params = shippedParams(type);
    expect(isPerforatedBand(params)).toBe(true);
    const object = sampleShapeObjectSdf(shape, 25);
    const holes = layoutPerforations(shapeSamples(shape, params, 320), object, perforationGeometry(params));
    const sdf = buildSurfaceHexLattice(object, params, holes);
    const mesh = marchingCubes(sdf, sampleShapeBounds(shape, 25, params.cellSize * 0.5), 96);
    const thickness = checkMinThickness(sdf, mesh, params.minFeatureSize, 600, undefined, perforatedFaces(object, null, params));
    expect(thickness.absoluteMin).toBeGreaterThanOrEqual(params.minFeatureSize - 1e-3);
    expect(thickness.passed).toBe(true);
    const { manifold, disconnected } = checkTopology(mesh);
    expect(manifold.passed).toBe(true);
    expect(disconnected).toMatchObject({ passed: true, voidCount: 0 });
  });
});

describe('perforating thin parts', () => {
  const box = (hx: number, hy: number, hz: number) => (x: number, y: number, z: number) => {
    const qx = Math.abs(x) - hx, qy = Math.abs(y) - hy, qz = Math.abs(z) - hz;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
  };

  it.each([0.1, 0.5, 1.5, 4])('keeps the holes of a %s mm plate and the wall around its rim', (thickness) => {
    const geometry = perforationGeometry({ latticeType: 'hexagon', cellSize: 5, strutDiameter: 2, surfaceDepth: 2.5 });
    const samples: SurfaceHexSample[] = [];
    for (let x = -14; x <= 14; x += 7) {
      for (let y = -14; y <= 14; y += 7) samples.push({ pos: [x, y, thickness / 2], normal: [0, 0, 1] });
    }
    const holes = layoutPerforations(samples, box(15, 15, thickness / 2), geometry);
    // The nine inner samples are clear of the rim; the outer ring is 1 mm from it.
    expect(holes).toHaveLength(9);
    for (const hole of holes) {
      expect(hole.holeScale).toBe(1);
      expect(Math.max(Math.abs(hole.pos[0]), Math.abs(hole.pos[1]))).toBeLessThan(8);
    }
  });

  it.each([0.5, 6])('leaves out holes that would break into a slot in a %s mm part', (thickness) => {
    const geometry = perforationGeometry({ latticeType: 'hexagon', cellSize: 5, strutDiameter: 2, surfaceDepth: 2.5 });
    const plate = box(15, 15, thickness / 2);
    // A 1.1 mm slot at x = 0..1.1, bridged at the far end so the plate stays one piece.
    const slotted = (x: number, y: number, z: number) => Math.max(plate(x, y, z), -box(0.55, 13, 20)(x - 0.55, y + 2, z));
    const holes = (x: number) => layoutPerforations([{ pos: [x, 0, thickness / 2], normal: [0, 0, 1] }], slotted, geometry);
    // The material beyond the slot is no wall for a hole 1.3 mm in front of it.
    expect(holes(-1.3)).toEqual([]);
    expect(holes(2.4)).toEqual([]);
    // A hole that shrinks still keeps its wall, and one clear of the slot stays whole.
    const [smaller] = holes(-3);
    expect(smaller.holeScale).toBeLessThan(1);
    expect(smaller.holeScale! * geometry.circumRadius + geometry.wall).toBeLessThanOrEqual(3 + 1e-6);
    expect(holes(-4)[0].holeScale).toBe(1);
  });

  it.each([0.5, 1.5])('keeps the holes of a curved %s mm wall', (thickness) => {
    const geometry = perforationGeometry({ latticeType: 'hexagon', cellSize: 5, strutDiameter: 2, surfaceDepth: 2.5 });
    const shell = (x: number, y: number, z: number) => {
      const r = Math.hypot(x, y, z);
      return Math.max(r - 15, 15 - thickness - r);
    };
    const samples: SurfaceHexSample[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [-1, 0, 0], [0, -1, 0], [0, 0, -1]]
      .map(([x, y, z]) => ({ pos: [x * 15, y * 15, z * 15], normal: [x, y, z] }));
    const holes = layoutPerforations(samples, shell, geometry);
    expect(holes.map((hole) => hole.holeScale)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('measures a thin plate with few distance queries', () => {
    const geometry = perforationGeometry({ latticeType: 'hexagon', cellSize: 5, strutDiameter: 2, surfaceDepth: 2.5 });
    const plate = box(50, 50, 0.06);
    let queries = 0;
    const counted = (x: number, y: number, z: number) => { queries++; return plate(x, y, z); };
    const samples: SurfaceHexSample[] = [];
    for (let x = -40; x <= 40; x += 8) for (let y = -40; y <= 40; y += 8) samples.push({ pos: [x, y, 0.06], normal: [0, 0, 1] });
    const holes = layoutPerforations(samples, counted, geometry);
    expect(holes).toHaveLength(samples.length);
    expect(holes.every((hole) => hole.holeScale === 1)).toBe(true);
    // One query per probe step, and not a search through the plate at each of them.
    expect(queries / samples.length).toBeLessThan(700);
  });
});
