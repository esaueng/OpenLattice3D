// The inputs that decide what a generation run produces, frozen at run start so
// the UI can tell whether the result on screen still matches the form.
import { paramValuesEqual, type LatticeParams, type SampleShape } from '../types/project';
import type { TriangleMesh } from '../geometry/stl-parser';
import { shapeKeyFor } from './shape-key';

export interface GenerationInputs {
  params: LatticeParams;
  generationSeed: number;
  originalMesh: TriangleMesh | null;
  meshFileName: string;
  sampleShape: SampleShape | null;
  sphereMode: boolean;
  sphereRadius: number;
  keepOutTris: Set<number>;
  keepInTris: Set<number>;
}

export interface GenerationSnapshot {
  /** Stable string over every input that feeds generation. */
  signature: string;
  /** The shape alone, without sampling and check settings; matches drafts and results to the form. */
  shapeKey: string;
  params: LatticeParams;
  generationSeed: number;
  sourceKey: string;
  keepOutCount: number;
  keepInCount: number;
}

const PARAM_LABELS: Record<keyof LatticeParams, string> = {
  latticeType: 'lattice type',
  variant: 'skin',
  processPreset: 'process',
  minFeatureSize: 'thinnest wall allowed',
  cellSize: 'cell size',
  strutDiameter: 'strut diameter',
  wallThickness: 'wall thickness',
  shellThickness: 'skin thickness',
  noShell: 'skin',
  surfaceOnly: 'skin',
  surfaceDepth: 'lattice depth',
  gradientEnabled: 'gradient',
  gradientStrength: 'gradient',
  keepInDepth: 'solid depth',
  thinSectionFilter: 'remove features',
  exportResolution: 'detail',
  escapeHoles: 'escape holes',
  escapeHoleDiameter: 'hole diameter',
  escapeHoleCount: 'hole count',
  escapeHoleAxis: 'hole axis',
  escapeHolePlacement: 'hole placement',
  escapeHoleManualCenters: 'hole positions',
  materialDensityGPerCm3: 'material density',
  toleranceMm: 'tolerance',
  latticeRotationDeg: 'lattice rotation',
  cellScale: 'cell stretch',
};

/** Parameters that change the reported statistics but not the geometry. */
const NON_GEOMETRY_PARAMS: ReadonlySet<keyof LatticeParams> = new Set(['materialDensityGPerCm3']);

function sortedMask(mask: Set<number>): number[] {
  return Array.from(mask).sort((a, b) => a - b);
}

export function sourceKeyFor(inputs: Pick<GenerationInputs, 'originalMesh' | 'meshFileName' | 'sampleShape' | 'sphereMode' | 'sphereRadius'>): string {
  if (inputs.originalMesh) {
    return `mesh:${inputs.meshFileName}:${inputs.originalMesh.triCount}:${inputs.originalMesh.positions.length}`;
  }
  return `shape:${inputs.sampleShape ?? 'none'}:${inputs.sphereMode ? 1 : 0}:${inputs.sphereRadius}`;
}

export function buildGenerationSnapshot(inputs: GenerationInputs): GenerationSnapshot {
  const geometryParams: Partial<LatticeParams> = { ...inputs.params };
  for (const key of NON_GEOMETRY_PARAMS) delete geometryParams[key];
  const sourceKey = sourceKeyFor(inputs);
  const signature = JSON.stringify({
    params: geometryParams,
    generationSeed: inputs.generationSeed,
    source: sourceKey,
    keepOut: sortedMask(inputs.keepOutTris),
    keepIn: sortedMask(inputs.keepInTris),
  });
  return {
    signature,
    shapeKey: shapeKeyFor(inputs),
    params: { ...inputs.params },
    generationSeed: inputs.generationSeed,
    sourceKey,
    keepOutCount: inputs.keepOutTris.size,
    keepInCount: inputs.keepInTris.size,
  };
}

/** True when the inputs on screen no longer match the snapshot a result came from. */
export function isSnapshotStale(snapshot: GenerationSnapshot | null, inputs: GenerationInputs): boolean {
  if (!snapshot) return false;
  return buildGenerationSnapshot(inputs).signature !== snapshot.signature;
}

/**
 * Human-readable list of what changed since the snapshot, for the "out of date"
 * notice. Order: model, then parameters in form order, then seed, then masks.
 */
export function describeSnapshotChanges(snapshot: GenerationSnapshot, inputs: GenerationInputs): string[] {
  const changes: string[] = [];
  const current = buildGenerationSnapshot(inputs);
  if (current.sourceKey !== snapshot.sourceKey) changes.push('model');
  for (const key of Object.keys(PARAM_LABELS) as (keyof LatticeParams)[]) {
    if (NON_GEOMETRY_PARAMS.has(key)) continue;
    if (!paramValuesEqual(current.params[key], snapshot.params[key]) && !changes.includes(PARAM_LABELS[key])) {
      changes.push(PARAM_LABELS[key]);
    }
  }
  if (current.generationSeed !== snapshot.generationSeed) changes.push('seed');
  if (current.keepOutCount !== snapshot.keepOutCount || current.keepInCount !== snapshot.keepInCount) {
    changes.push('painted faces');
  } else if (changes.length === 0 && current.signature !== snapshot.signature) {
    // Same counts, different triangles.
    changes.push('painted faces');
  }
  return changes;
}
