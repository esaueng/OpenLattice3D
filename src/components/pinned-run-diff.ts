// What changed between the pinned run and the current result, for the pinned-run panel.
import type { GenerationSnapshot } from '../store/generation-snapshot';
import { paramValuesEqual, type LatticeParams } from '../types/project';
import { latticeName } from './lattice-catalog';

/** Settings that read well as "8 → 12". The rest are named without values. */
const VALUES: Partial<Record<keyof LatticeParams, string>> = {
  cellSize: 'cell size', cellScale: 'stretch', latticeRotationDeg: 'rotation',
  wallThickness: 'wall', strutDiameter: 'strut', shellThickness: 'skin thickness', surfaceDepth: 'band depth',
  minFeatureSize: 'thinnest wall allowed', toleranceMm: 'tolerance', thinSectionFilter: 'thin features removed',
};

const HOLE_PARAMS = [
  'escapeHoles', 'escapeHoleDiameter', 'escapeHoleCount', 'escapeHoleAxis', 'escapeHolePlacement', 'escapeHoleManualCenters',
] as const satisfies readonly (keyof LatticeParams)[];

export function skinName(params: Pick<LatticeParams, 'surfaceOnly' | 'noShell'>): 'solid' | 'open' | 'band' {
  return params.surfaceOnly ? 'band' : params.noShell ? 'open' : 'solid';
}

function formatValue(value: unknown): string {
  return Array.isArray(value) ? `(${value.join(', ')})` : String(value);
}

/** Labelled "before → after" entries; array params compare by value. */
export function diffSnapshotParams(a: GenerationSnapshot | null, b: GenerationSnapshot | null): string[] {
  if (!a || !b) return [];
  const changed = (key: keyof LatticeParams) => !paramValuesEqual(a.params[key], b.params[key]);
  const out: string[] = [];
  if (changed('latticeType')) out.push(`${latticeName(a.params.latticeType)} → ${latticeName(b.params.latticeType)}`);
  if (skinName(a.params) !== skinName(b.params)) out.push(`skin ${skinName(a.params)} → ${skinName(b.params)}`);
  for (const key of Object.keys(VALUES) as (keyof LatticeParams)[]) {
    if (changed(key)) out.push(`${VALUES[key]} ${formatValue(a.params[key])} → ${formatValue(b.params[key])}`);
  }
  if (changed('gradientEnabled') || changed('gradientStrength')) out.push('gradient');
  if (HOLE_PARAMS.some(changed)) out.push('escape holes');
  if (changed('exportResolution')) {
    out.push(b.params.exportResolution > a.params.exportResolution ? 'finer detail' : 'coarser detail');
  }
  if (changed('processPreset')) out.push('process');
  if (a.generationSeed !== b.generationSeed) out.push('seed');
  if (a.keepOutCount !== b.keepOutCount || a.keepInCount !== b.keepInCount) out.push('painted faces');
  return out;
}
