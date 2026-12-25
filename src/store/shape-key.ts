// Names the shape a set of inputs asks for, so a draft or a finished result can
// be matched to the form. Coarser than the result's own signature: settings that
// only change sampling, checks or statistics leave the shape alone.
import { shouldApplyEscapeHoles } from '../geometry/escape-holes';
import { DEFAULT_PARAMS, type LatticeParams } from '../types/project';
import { meshKeyFor } from '../utils/mesh-key';
import type { GenerationInputs } from './generation-snapshot';

const ESCAPE_HOLE_PARAMS = [
  'escapeHoles', 'escapeHoleDiameter', 'escapeHoleCount', 'escapeHoleAxis', 'escapeHolePlacement', 'escapeHoleManualCenters',
] as const satisfies readonly (keyof LatticeParams)[];

/** The parameters with everything that cannot change this shape set to one fixed value. */
export function shapeParams(params: LatticeParams, painted: { keepOut: boolean; keepIn: boolean }): LatticeParams {
  const shape: LatticeParams = {
    ...params,
    processPreset: DEFAULT_PARAMS.processPreset,
    toleranceMm: DEFAULT_PARAMS.toleranceMm,
    exportResolution: DEFAULT_PARAMS.exportResolution,
    materialDensityGPerCm3: DEFAULT_PARAMS.materialDensityGPerCm3,
  };
  // How fine the run is decides whether it can remove features this thin.
  if (params.thinSectionFilter > 0) shape.exportResolution = params.exportResolution;
  if (!painted.keepOut) shape.minFeatureSize = DEFAULT_PARAMS.minFeatureSize;
  if (!painted.keepIn) shape.keepInDepth = DEFAULT_PARAMS.keepInDepth;
  if (!params.gradientEnabled) shape.gradientStrength = DEFAULT_PARAMS.gradientStrength;
  if (!shouldApplyEscapeHoles(params)) {
    for (const key of ESCAPE_HOLE_PARAMS) (shape as unknown as Record<string, unknown>)[key] = DEFAULT_PARAMS[key];
  }
  return shape;
}

type ModelInputs = Pick<GenerationInputs, 'originalMesh' | 'sampleShape' | 'sphereRadius'>;

/** Names the loaded model, or null without one. A rescaled or repaired mesh is another model. */
export function modelKeyFor(inputs: ModelInputs): string | null {
  if (inputs.originalMesh) return `mesh:${meshKeyFor(inputs.originalMesh)}`;
  return inputs.sampleShape ? `shape:${inputs.sampleShape}:${inputs.sphereRadius}` : null;
}

const sorted = (mask: ReadonlySet<number>) => Array.from(mask).sort((a, b) => a - b);

let last: { inputs: GenerationInputs; key: string } | null = null;

export function shapeKeyFor(inputs: GenerationInputs): string {
  // Several parts of the page ask about the same inputs, and painted masks can be large.
  if (last && (Object.keys(inputs) as (keyof GenerationInputs)[]).every((name) => last!.inputs[name] === inputs[name])) {
    return last.key;
  }
  const { keepOutTris, keepInTris } = inputs;
  const key = JSON.stringify({
    model: modelKeyFor(inputs),
    params: shapeParams(inputs.params, { keepOut: keepOutTris.size > 0, keepIn: keepInTris.size > 0 }),
    seed: inputs.generationSeed,
    keepOut: sorted(keepOutTris),
    keepIn: sorted(keepInTris),
  });
  last = { inputs: { ...inputs }, key };
  return key;
}
