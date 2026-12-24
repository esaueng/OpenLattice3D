import { describe, expect, it } from 'vitest';
import {
  checkMinThickness,
  checkSphereDeviation,
  FDM_OPEN_LATTICE_WARNING,
  NO_DEVIATION_REFERENCE_WARNING,
  OUTER_DEVIATION_UNMEASURED_WARNING,
  perforatedFaces,
  runValidation,
  THICKNESS_UNMEASURED_WARNING,
  topologyWarnings,
} from './validation';
import { DEFAULT_PARAMS, type LatticeParams } from '../types/project';
import { buildSampleShapeLattice } from './lattice';
import { sampleShapeBounds, sampleShapeObjectSdf } from './sample-shapes';
import { marchingCubes, type MarchingCubesResult } from './marching-cubes';

function planarSurface(x: number): MarchingCubesResult {
  return {
    positions: new Float32Array([
      x, -1, -1,
      x, 1, -1,
      x, 0, 2,
    ]),
    // Deliberately wrong: thickness must come from the field gradient.
    normals: new Float32Array([-1, 0, 0]),
    triCount: 1,
  };
}

function slabMesh(thickness: number, side = 20): MarchingCubesResult {
  const x = thickness * 0.5;
  const halfSide = side * 0.5;
  const vertices = [
    [-x, -halfSide, -halfSide], [x, -halfSide, -halfSide], [x, halfSide, -halfSide], [-x, halfSide, -halfSide],
    [-x, -halfSide, halfSide], [x, -halfSide, halfSide], [x, halfSide, halfSide], [-x, halfSide, halfSide],
  ];
  const faces = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [3, 7, 6], [3, 6, 2],
    [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5],
  ];
  return {
    positions: new Float32Array(faces.flatMap((face) => face.flatMap((vertex) => vertices[vertex]))),
    normals: new Float32Array(faces.length * 3),
    triCount: faces.length,
  };
}

describe('minimum-thickness validation against known solids', () => {
  it.each([0.3, 0.6, 1, 1.5, 2, 3])('measures a %fmm slab continuously', (thickness) => {
    const sdf = (x: number) => Math.abs(x) - thickness * 0.5;
    const result = checkMinThickness(sdf, planarSurface(thickness * 0.5), 0.8, 1);
    expect(result.minMeasured).toBeCloseTo(thickness, 5);
    expect(result.absoluteMin).toBeCloseTo(thickness, 5);
    expect(result.sampled).toBe(1);
    expect(result.passed).toBe(thickness >= 0.8 - 1e-3);
  });

  it('measures the same geometry independently of the requested threshold', () => {
    const thickness = 1;
    const sdf = (x: number) => Math.abs(x) - thickness * 0.5;
    for (const required of [0.5, 0.8, 1, 1.5]) {
      const result = checkMinThickness(sdf, planarSurface(thickness * 0.5), required, 1);
      expect(result.minMeasured).toBeCloseTo(thickness, 5);
      expect(result.passed).toBe(thickness >= required - 1e-3);
    }
  });

  it.each([4, 10])('measures a closed %fmm slab beyond four times the minimum', (thickness) => {
    const sdf = (x: number, y: number, z: number) => Math.max(Math.abs(x) - thickness * 0.5, Math.abs(y) - 10, Math.abs(z) - 10);
    const mesh = slabMesh(thickness);
    for (const required of [0.2, 0.8, 1]) {
      const result = checkMinThickness(sdf, mesh, required, mesh.triCount);
      expect(result.sampled).toBe(mesh.triCount);
      expect(result.minMeasured).toBeCloseTo(thickness, 5);
      expect(result.absoluteMin).toBeCloseTo(thickness, 5);
      expect(result.passed).toBe(true);
    }
  });

  it('fails when one measured ray is thinner than the requirement', () => {
    const thicknesses = [0.1, ...Array.from({ length: 99 }, () => 1)];
    const positions = new Float32Array(thicknesses.length * 9);
    for (let index = 0; index < thicknesses.length; index++) {
      const x = thicknesses[index] * 0.5;
      const y = index === 0 ? -2 : 2;
      positions.set([x, y, -1, x, y + 0.5, -1, x, y + 0.25, 1], index * 9);
    }
    const result: MarchingCubesResult = {
      positions,
      normals: new Float32Array(thicknesses.length * 3),
      triCount: thicknesses.length,
    };
    const sdf = (x: number, y: number) => Math.abs(x) - (y < 0 ? 0.05 : 0.5);

    const measured = checkMinThickness(sdf, result, 0.8, thicknesses.length);
    expect(measured.minMeasured).toBeCloseTo(1, 5);
    expect(measured.absoluteMin).toBeCloseTo(0.1, 5);
    expect(measured.passed).toBe(false);
  });
});

describe('thickness rays that clip an edge', () => {
  /** One tiny triangle at a point, so exactly one ray starts there. */
  const probe = (x: number, y: number, z: number): MarchingCubesResult => ({
    positions: new Float32Array([x, y - 1e-3, z - 1e-3, x, y + 1e-3, z - 1e-3, x, y, z + 2e-3]),
    normals: new Float32Array(3), triCount: 1,
  });

  /** A 4 mm hole along z through a solid ball. */
  const drilledBall = (radius: number) => (x: number, y: number, z: number) =>
    Math.max(Math.hypot(x, y, z) - radius, 2 - Math.hypot(x, y));

  it('does not read a near-square hole rim on a curved face as a thin wall', () => {
    // Just under the surface a ray leaving the hole wall runs almost parallel to
    // the surface and exits after a short chord.
    const sdf = drilledBall(15);
    const z = 14.85;
    expect(Math.sqrt(15 * 15 - z * z) - 2).toBeLessThan(0.8);
    expect(checkMinThickness(sdf, probe(2, 0, z), 0.8, 1).sampled).toBe(0);
    // Slightly lower, the same hole wall has real material behind it.
    expect(checkMinThickness(sdf, probe(2, 0, 14.5), 0.8, 1).absoluteMin).toBeCloseTo(Math.sqrt(15 * 15 - 14.5 * 14.5) - 2, 3);
  });

  it('gives only the hole rims of a perforated band more room, not its own thin parts', () => {
    const band: LatticeParams = {
      ...DEFAULT_PARAMS, latticeType: 'hexagon', variant: 'implicit_conformal', surfaceOnly: true, surfaceDepth: 2.5,
    };
    // On a tighter curve the rim sharpens to 64 degrees.
    const ball = (x: number, y: number, z: number) => Math.hypot(x, y, z) - 5;
    const ballFaces = perforatedFaces(ball, null, band);
    const rim = probe(2, 0, 4.5);
    expect(checkMinThickness(drilledBall(5), rim, 0.8, 1).passed).toBe(false);
    expect(checkMinThickness(drilledBall(5), rim, 0.8, 1, undefined, ballFaces).sampled).toBe(0);
    // Two faces of the object meeting at 64 degrees are thin in a band as well.
    const half = (32 * Math.PI) / 180;
    const wedge = (x: number, y: number) => Math.abs(x) * Math.cos(half) - y * Math.sin(half);
    const tip = probe(0.2 * Math.tan(half), 0.2, 0);
    expect(checkMinThickness(wedge, tip, 0.8, 1, undefined, perforatedFaces(wedge, null, band))).toMatchObject({ passed: false, sampled: 1 });
    // So is a thin wall between two holes.
    const holes = (x: number, y: number, z: number) => Math.max(ball(x, y, z), 2 - Math.hypot(x - 2.2, y), 2 - Math.hypot(x + 2.2, y));
    expect(checkMinThickness(holes, probe(0.2, 0, 0), 0.8, 1, undefined, ballFaces).absoluteMin).toBeCloseTo(0.4, 3);
  });

  it('passes a solid ball with an escape hole, whose rim is no thin wall', () => {
    const params: LatticeParams = {
      ...DEFAULT_PARAMS, minFeatureSize: 0.5, shellThickness: 5,
      escapeHoles: true, escapeHoleCount: 1, escapeHoleDiameter: 4, escapeHoleAxis: 'z',
    };
    const bounds = sampleShapeBounds('sphere', 5, 0);
    const object = sampleShapeObjectSdf('sphere', 5);
    const sdf = buildSampleShapeLattice('sphere', 5, params, 1);
    const mesh = marchingCubes(sdf, sampleShapeBounds('sphere', 5, 1), 96);
    const holes = perforatedFaces(object, bounds, params);
    for (const samples of [200, mesh.triCount]) {
      const thickness = checkMinThickness(sdf, mesh, 0.5, samples, undefined, holes);
      expect(thickness.absoluteMin).toBeGreaterThanOrEqual(0.5 - 1e-3);
      expect(thickness.passed).toBe(true);
    }
    // The hole itself does not excuse a wall that really is thin beside it.
    const thin = (x: number, y: number, z: number) => Math.max(sdf(x, y, z), 2 - Math.hypot(x - 4.3, y));
    expect(checkMinThickness(thin, probe(2, 0, 0), 0.5, 1, undefined, holes).absoluteMin).toBeCloseTo(0.3, 3);
  });

  it('knows which designs cut holes through the faces of the object', () => {
    const object = sampleShapeObjectSdf('cube', 25);
    const bounds = sampleShapeBounds('cube', 25, 0);
    const holes: LatticeParams = { ...DEFAULT_PARAMS, escapeHoles: true, escapeHoleCount: 1, escapeHoleDiameter: 6, escapeHoleAxis: 'z' };
    expect(perforatedFaces(object, bounds, DEFAULT_PARAMS)).toBeNull();
    expect(perforatedFaces(null, null, holes)).toBeNull();
    const escape = perforatedFaces(object, bounds, holes)!;
    expect(escape.onHoleWall([3, 0, 9], 1e-6)).toBe(true);
    expect(escape.onHoleWall([9, 0, 15], 1e-6)).toBe(false);
    const band = perforatedFaces(object, bounds, {
      ...holes, latticeType: 'hexagon', variant: 'implicit_conformal', surfaceOnly: true, surfaceDepth: 2.5,
    })!;
    // The cube spans 30 mm: the band's faces lie at z = 15 and z = 12.5.
    expect([15, 14, 12.5].map((z) => band.onHoleWall([0, 0, z], 1e-6))).toEqual([false, true, false]);
  });

  it('measures the wall between two escape holes, even where one of them runs along the object', () => {
    // Deep inside a ball the wall of a hole can face the way the ball does.
    const params: LatticeParams = {
      ...DEFAULT_PARAMS, minFeatureSize: 1.1, shellThickness: 10, escapeHoles: true, escapeHoleDiameter: 4, escapeHoleAxis: 'z',
      escapeHolePlacement: 'manual', escapeHoleManualCenters: [0, 0, 0, 3.6, 1.907878, 0],
    };
    const ball = (x: number, y: number, z: number) => Math.hypot(x, y, z) - 10;
    const sdf = (x: number, y: number, z: number) => Math.max(
      ball(x, y, z), 2 - Math.hypot(x, y), 2 - Math.hypot(x - 3.6, y - 1.907878),
    );
    const faces = perforatedFaces(ball, sampleShapeBounds('sphere', 10, 0), params);
    const between = checkMinThickness(sdf, probe(2, 0, 0), 1.1, 1, undefined, faces);
    expect(between.absoluteMin).toBeCloseTo(1, 3);
    expect(between.passed).toBe(false);
  });

  it('still fails thin struts, thin curved walls and sharp wedges', () => {
    const strut = (x: number, y: number) => Math.hypot(x, y) - 0.25;
    expect(checkMinThickness(strut, probe(0.25, 0, 0), 0.8, 1)).toMatchObject({ passed: false, sampled: 1 });
    const tube = (x: number, y: number) => Math.abs(Math.hypot(x, y) - 5) - 0.2;
    expect(checkMinThickness(tube, probe(5.2, 0, 0), 0.8, 1).absoluteMin).toBeCloseTo(0.4, 3);
    // A 40 degree wedge along z, 0.8 mm from its tip.
    const half = (20 * Math.PI) / 180;
    const wedge = (x: number, y: number) => Math.abs(x) * Math.cos(half) - y * Math.sin(half);
    const result = checkMinThickness(wedge, probe(0.8 * Math.tan(half), 0.8, 0), 0.8, 1);
    expect(result).toMatchObject({ passed: false, sampled: 1 });
  });

  it.each([50, 60, 70])('still finds the thin tip of a %i degree cone', (angle) => {
    const half = (angle / 2) * (Math.PI / 180);
    // A cone with its tip at the top and a base that meets the side at a right angle.
    const cone = (x: number, y: number, z: number) => Math.max(
      Math.hypot(x, y) * Math.cos(half) + z * Math.sin(half),
      Math.hypot(x, y, z) - 6,
    );
    const mesh = marchingCubes(cone, { min: [-5, -5, -7], max: [5, 5, 1] }, 80);
    const thickness = checkMinThickness(cone, mesh, 0.8, mesh.triCount);
    expect(thickness.passed).toBe(false);
    expect(thickness.absoluteMin).toBeLessThan(0.75);
  });
});

describe('unmeasurable thickness', () => {
  it('fails topology, connectivity, and overall validation for an empty mesh', () => {
    const result = runValidation(
      { positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0 },
      () => 1, DEFAULT_PARAMS, null, 25,
    );
    expect(result.passed).toBe(false);
    expect(result.manifold.passed).toBe(false);
    expect(result.manifold.details).toMatch(/empty/);
    expect(result.disconnected).toEqual({ passed: false, fragmentCount: 0, voidCount: 0, sliverCount: 0 });
    expect(result.minThickness.passed).toBe(false);
    expect(result.warnings).toContain('Minimum thickness could not be measured');
    expect(result.warningDetails).toContainEqual({ code: 'thickness-unmeasured', message: THICKNESS_UNMEASURED_WARNING });
  });

  it('fails without inventing thickness when no usable ray is found', () => {
    const result = checkMinThickness(() => 1, planarSurface(0), 0.8);
    expect(result).toEqual({ passed: false, minMeasured: 0, absoluteMin: 0, sampled: 0, thinPoints: [] });
  });

  it('bounds work on a large solid and leaves exhausted rays unmeasured', () => {
    const mesh = slabMesh(1000, 1000);
    let fieldCalls = 0;
    const result = checkMinThickness((x, y, z) => {
      fieldCalls++;
      return Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) - 500;
    }, mesh, 0.8, mesh.triCount);
    expect(result).toEqual({ passed: false, minMeasured: 0, absoluteMin: 0, sampled: 0, thinPoints: [] });
    expect(fieldCalls).toBeLessThan(mesh.triCount * 10_000);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MIN_VALUE])('fails closed for an unusable minimum %s', (required) => {
    const result = checkMinThickness((x) => Math.abs(x) - 1, planarSurface(1), required);
    expect(result).toEqual({ passed: false, minMeasured: 0, absoluteMin: 0, sampled: 0, thinPoints: [] });
  });

  it('does not turn a nonfinite field interval into a measured crossing', () => {
    const result = checkMinThickness((x) => x < -1 ? Number.NaN : Math.abs(x) - 2, slabMesh(4), 0.8);
    expect(result.sampled).toBe(0);
    expect(result.passed).toBe(false);
  });
});

describe('thin feature reporting', () => {
  it('records where thin rays started and reports sampling progress', () => {
    const progress: number[] = [];
    const slab = planarSurface(0.05);
    const measured = checkMinThickness((x) => Math.abs(x) - 0.05, slab, 0.8, 1, (f) => progress.push(f));
    expect(measured.passed).toBe(false);
    expect(measured.thinPoints.length).toBeGreaterThan(0);
    expect(measured.thinPoints.length % 3).toBe(0);
    expect(measured.thinPoints.length).toBeLessThanOrEqual(400 * 3);
    if (slab.triCount >= 64) expect(progress.length).toBeGreaterThan(0);
  });
});

describe('outer deviation without a usable reference', () => {
  const slabSdf = (x: number) => Math.abs(x) - 1;

  it('reports a missing reference as not measured, never as a 0 mm pass', () => {
    const result = runValidation(slabMesh(2), slabSdf, DEFAULT_PARAMS, null, null);
    expect(result.outerDeviation).toEqual({
      passed: false,
      maxDeviation: 0,
      sampled: 0,
      tolerance: DEFAULT_PARAMS.toleranceMm,
    });
    expect(result.passed).toBe(false);
    expect(result.warnings).toContain(NO_DEVIATION_REFERENCE_WARNING);
    expect(result.warnings).not.toContain(OUTER_DEVIATION_UNMEASURED_WARNING);
    expect(result.warningDetails).toContainEqual({ code: 'no-deviation-reference', message: NO_DEVIATION_REFERENCE_WARNING });
    expect(result.warningDetails?.map((warning) => warning.code)).not.toContain('deviation-unmeasured');
  });

  it('reports an empty result measured against a sphere as unmeasured', () => {
    const empty = { positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0 };
    const result = runValidation(empty, () => 1, DEFAULT_PARAMS, null, 25);
    expect(result.outerDeviation).toMatchObject({ passed: false, maxDeviation: 0, sampled: 0 });
    expect(result.warnings).toContain(OUTER_DEVIATION_UNMEASURED_WARNING);
    expect(result.warnings).not.toContain(NO_DEVIATION_REFERENCE_WARNING);
    expect(result.warningDetails).toContainEqual({ code: 'deviation-unmeasured', message: OUTER_DEVIATION_UNMEASURED_WARNING });
    expect(result.warningDetails?.map((warning) => warning.code)).not.toContain('no-deviation-reference');
  });

  it('counts the samples a sphere deviation check measured', () => {
    // Every centroid of the 2 mm slab lies within 25 mm of the origin.
    const measured = checkSphereDeviation(slabMesh(2), 25, 0.1);
    expect(measured).toEqual({ passed: true, maxDeviation: 0, sampled: 12 });
    const outside = checkSphereDeviation(slabMesh(2), 1, 0.1);
    expect(outside.sampled).toBe(12);
    expect(outside.passed).toBe(false);
    expect(outside.maxDeviation).toBeGreaterThan(1);
  });
});

describe('coded validation warnings', () => {
  const counts = (fragmentCount: number, voidCount: number, sliverCount: number) => ({ fragmentCount, voidCount, sliverCount });

  it('codes each topology warning', () => {
    expect(topologyWarnings(counts(3, 0, 0), DEFAULT_PARAMS)).toEqual([
      { code: 'multiple-bodies', message: '3 separate solid bodies detected' },
    ]);
    expect(topologyWarnings(counts(1, 2, 0), DEFAULT_PARAMS)).toEqual([
      { code: 'trapped-voids', message: '2 enclosed void networks and no escape holes: trapped powder/resin likely' },
    ]);
    // Voids that survive escape holes are the ones the holes missed.
    expect(topologyWarnings(counts(1, 45, 0), { ...DEFAULT_PARAMS, escapeHoles: true })).toEqual([
      { code: 'trapped-voids', message: '45 enclosed void networks not reached by the escape holes: trapped powder/resin likely' },
    ]);
    expect(topologyWarnings(counts(1, 0, 0), { ...DEFAULT_PARAMS, escapeHoles: true })).toEqual([]);
    // Switched on, but the open layout has no skin to cut them into.
    expect(topologyWarnings(counts(1, 1, 0), { ...DEFAULT_PARAMS, escapeHoles: true, noShell: true })).toEqual([
      { code: 'trapped-voids', message: '1 enclosed void network and no escape holes: trapped powder/resin likely' },
    ]);
    expect(topologyWarnings(counts(1, 0, 1), DEFAULT_PARAMS)).toEqual([
      { code: 'zero-volume-slivers', message: '1 zero-volume sliver (negligible, but present in the export)' },
    ]);
  });

  it('codes the FDM open-lattice warning', () => {
    const fdm = { ...DEFAULT_PARAMS, processPreset: 'FDM' as const, variant: 'implicit_conformal' as const };
    const result = runValidation(slabMesh(2), (x) => Math.abs(x) - 1, fdm, null, 25);
    expect(result.warningDetails).toContainEqual({ code: 'fdm-open-lattice', message: FDM_OPEN_LATTICE_WARNING });
  });

  it('keeps the plain warnings identical to the coded messages, in order', () => {
    const empty = { positions: new Float32Array(0), normals: new Float32Array(0), triCount: 0 };
    const fdm = { ...DEFAULT_PARAMS, processPreset: 'FDM' as const, variant: 'implicit_conformal' as const };
    const result = runValidation(empty, () => 1, fdm, null, null);
    expect(result.warningDetails?.map((warning) => warning.code)).toEqual([
      'no-deviation-reference',
      'thickness-unmeasured',
      'fdm-open-lattice',
    ]);
    expect(result.warnings).toEqual(result.warningDetails?.map((warning) => warning.message));
  });
});
