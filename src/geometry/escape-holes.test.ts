import { describe, expect, it } from 'vitest';
import {
  cutEscapeHolesInField,
  escapeHoleCenters,
  withEscapeHoles,
  type SampledSdf,
} from './escape-holes';
import { openField } from './morphology';
import { sampleShapeBounds } from './sample-shapes';
import { computeShapeTile } from '../workers/shape-tiles';
import { DEFAULT_PARAMS } from '../types/project';

describe('escape-hole channels', () => {
  it('cuts continuous channels through both scalar and optimized sampled fields', () => {
    const bounds = {
      min: [-10, -10, -10] as [number, number, number],
      max: [10, 10, 10] as [number, number, number],
    };
    const params = {
      ...DEFAULT_PARAMS,
      escapeHoles: true,
      escapeHoleAxis: 'z' as const,
      escapeHoleCount: 2,
      escapeHoleDiameter: 4,
    };
    const solid: SampledSdf = () => -1;
    solid.sampleField = (_bounds, resolution, output) => {
      output.fill(-1, 0, (resolution + 1) ** 3);
    };
    const cut = withEscapeHoles(solid, params, bounds);
    const centers = escapeHoleCenters(bounds, params.escapeHoleAxis, params.escapeHoleCount);

    for (const center of centers) {
      for (const z of [-10, -5, 0, 5, 10]) {
        expect(cut(center[0], center[1], z)).toBeGreaterThan(0);
      }
      expect(cut(center[0] + params.escapeHoleDiameter, center[1], 0)).toBeLessThan(0);
    }

    const resolution = 10;
    const field = new Float32Array((resolution + 1) ** 3);
    cut.sampleField!(bounds, resolution, field);
    const count = resolution + 1;
    const center = centers[0];
    const x = Math.round((center[0] - bounds.min[0]) / 2);
    const y = Math.round((center[1] - bounds.min[1]) / 2);
    for (let z = 0; z <= resolution; z++) {
      expect(field[x + y * count + z * count * count]).toBeGreaterThan(0);
    }
  });

  it('cuts configured holes into a sampled field after other field operations', () => {
    const bounds = {
      min: [-2, -2, -2] as [number, number, number],
      max: [2, 2, 2] as [number, number, number],
    };
    const cells: [number, number, number] = [4, 4, 4];
    const params = {
      ...DEFAULT_PARAMS,
      variant: 'shell_core' as const,
      noShell: false,
      surfaceOnly: false,
      escapeHoles: true,
      escapeHoleAxis: 'z' as const,
      escapeHoleCount: 1,
      escapeHoleDiameter: 2,
    };
    const count = cells[0] + 1;
    const field = new Float32Array(count ** 3);
    field.fill(-1);

    cutEscapeHolesInField(field, bounds, cells, params, bounds);

    for (let z = 0; z < count; z++) {
      expect(field[2 + 2 * count + z * count * count]).toBeGreaterThan(0);
      expect(field[4 + 2 * count + z * count * count]).toBeLessThan(0);
    }
  });

  it('preserves the requested diameter when holes are cut after morphology', () => {
    const bounds = {
      min: [-10, -10, -10] as [number, number, number],
      max: [10, 10, 10] as [number, number, number],
    };
    const cells: [number, number, number] = [80, 80, 80];
    const spacing: [number, number, number] = [0.25, 0.25, 0.25];
    const count = cells[0] + 1;
    const field = new Float32Array(count ** 3);
    field.fill(-1);
    const diameter = 4;
    const params = {
      ...DEFAULT_PARAMS,
      variant: 'shell_core' as const,
      noShell: false,
      surfaceOnly: false,
      escapeHoles: true,
      escapeHoleAxis: 'z' as const,
      escapeHoleCount: 1,
      escapeHoleDiameter: diameter,
    };

    openField(field, [count, count, count], spacing, 0.5);
    cutEscapeHolesInField(field, bounds, cells, params, bounds);

    const y = cells[1] / 2;
    const z = cells[2] / 2;
    const values = Array.from({ length: count }, (_, x) =>
      field[x + y * count + z * count * count]);
    const crossings: number[] = [];
    for (let x = 0; x < cells[0]; x++) {
      if ((values[x] >= 0) === (values[x + 1] >= 0)) continue;
      const t = values[x] / (values[x] - values[x + 1]);
      crossings.push(bounds.min[0] + (x + t) * spacing[0]);
    }

    expect(crossings).toHaveLength(2);
    expect(crossings[1] - crossings[0]).toBeCloseTo(diameter, 6);
  });
});

describe('automatic hole placement', () => {
  const objectBounds = { min: [-15, -15, -15] as [number, number, number], max: [15, 15, 15] as [number, number, number] };
  const params = { ...DEFAULT_PARAMS, escapeHoles: true, escapeHoleCount: 2, escapeHoleDiameter: 5 };

  it('cuts a padded grid at the holes placed on the object', () => {
    const pad = params.cellSize * 0.5;
    const grid = {
      min: objectBounds.min.map((v) => v - pad) as [number, number, number],
      max: objectBounds.max.map((v) => v + pad) as [number, number, number],
    };
    const cells: [number, number, number] = [76, 76, 2];
    const field = new Float32Array(77 * 77 * 3).fill(-1);
    cutEscapeHolesInField(field, grid, cells, params, objectBounds);

    const centers = escapeHoleCenters(objectBounds, 'z', 2);
    for (let y = 0; y <= 76; y++) {
      for (let x = 0; x <= 76; x++) {
        const px = grid.min[0] + x * 0.5, py = grid.min[1] + y * 0.5;
        const nearest = Math.min(...centers.map(([cx, cy]) => Math.hypot(px - cx, py - cy)));
        expect(field[x + y * 77] > 0, `${px},${py}`).toBe(nearest < 2.5);
      }
    }
  });

  it('opens the skin of a generated part at the requested holes only', () => {
    // Regression: a second set of holes, placed from the padded grid, used to
    // widen every automatic hole (55 mm² open where 39 mm² was requested).
    const pad = params.cellSize * 0.5;
    const cells: [number, number, number] = [32, 32, 32];
    const bounds = sampleShapeBounds('cube', 25, pad);
    const step = (bounds.max[0] - bounds.min[0]) / cells[0];
    const tile = computeShapeTile({
      type: 'tile', tileId: 0, params, generationSeed: 1, shape: 'cube', sphereRadius: 25,
      bounds, cells, gridCells: cells, origin: [0, 0, 0],
    });
    const centers = escapeHoleCenters(objectBounds, 'z', 2);
    let rimVertices = 0;
    for (let i = 0; i < tile.positions.length; i += 3) {
      const [x, y, z] = tile.positions.subarray(i, i + 3);
      // Vertices inside the thickness of the top skin, away from its faces and outer walls.
      if (z < 14 || z > 14.6 || Math.max(Math.abs(x), Math.abs(y)) > 14) continue;
      rimVertices++;
      const nearest = Math.min(...centers.map(([cx, cy]) => Math.hypot(x - cx, y - cy)));
      expect(Math.abs(nearest - 2.5), `${x},${y},${z}`).toBeLessThan(step / 2);
    }
    expect(rimVertices).toBeGreaterThan(20);
  });
});

describe('manual hole placement', () => {
  it('uses clicked centres instead of the automatic spread and needs at least one', async () => {
    const { DEFAULT_PARAMS } = await import('../types/project');
    const { resolveEscapeHoleCenters, shouldApplyEscapeHoles } = await import('./escape-holes');
    const bounds = { min: [-10, -10, -10] as [number, number, number], max: [10, 10, 10] as [number, number, number] };
    const manualEmpty = { ...DEFAULT_PARAMS, escapeHoles: true, escapeHolePlacement: 'manual' as const, escapeHoleManualCenters: [] };
    expect(shouldApplyEscapeHoles(manualEmpty)).toBe(false);

    const manual = { ...manualEmpty, escapeHoleManualCenters: [1, 2, 3, -4, 5, 6] };
    expect(shouldApplyEscapeHoles(manual)).toBe(true);
    expect(resolveEscapeHoleCenters(bounds, manual)).toEqual([[1, 2, 3], [-4, 5, 6]]);

    const auto = { ...DEFAULT_PARAMS, escapeHoles: true, escapeHoleCount: 2 };
    expect(resolveEscapeHoleCenters(bounds, auto)).toHaveLength(2);
  });
});
