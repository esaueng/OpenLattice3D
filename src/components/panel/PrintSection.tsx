import { formatGenerationSeed } from '../../geometry/deterministic-random';
import { expectedGenerationPath, fullFieldRequirement, maxResolutionLevel } from '../../geometry/generation-limits';
import { useModelImport } from '../../hooks/useModelImport';
import { useStore } from '../../store/useStore';
import type { ProcessPreset } from '../../types/project';
import { partMaterial, PROCESSES } from '../../utils/material';
import { modelExtents } from '../../utils/model-summary';
import { buildPreflight, detailMm, formatDetail, formatPreflight, MIN_RESOLUTION_LEVEL } from '../../utils/preflight';
import { Fold, NumberField, PanelGroup, SelectField, Slider } from './controls';

const PROCESS_OPTIONS = (Object.keys(PROCESSES) as ProcessPreset[]).map((value) => ({ value, label: PROCESSES[value].label }));

const THIN_FILTERS = [
  { value: '0', label: 'Keep all' },
  { value: '0.5', label: 'Under 0.5 mm' },
  { value: '0.8', label: 'Under 0.8 mm' },
  { value: '1.2', label: 'Under 1.2 mm' },
  { value: '2', label: 'Under 2.0 mm' },
];

export function PrintSection() {
  const params = useStore((s) => s.params);
  const updateParams = useStore((s) => s.updateParams);
  const setProcessPreset = useStore((s) => s.setProcessPreset);
  const meshInfo = useStore((s) => s.meshInfo);
  const sampleShape = useStore((s) => s.sampleShape);
  const sphereRadius = useStore((s) => s.sphereRadius);
  const generating = useStore((s) => s.generating);
  const extents = modelExtents(meshInfo, sampleShape, sphereRadius);
  const preflight = buildPreflight(params, extents, meshInfo);
  const finest = maxResolutionLevel(expectedGenerationPath(params));
  const detail = formatDetail(detailMm(params.exportResolution, params, extents));
  const limit = fullFieldRequirement(params);

  return (
    <PanelGroup title="Print">
      <SelectField id="process-preset" label="Process" value={params.processPreset} options={PROCESS_OPTIONS} onChange={setProcessPreset} />
      <div className="slider-field">
        <label id="export-resolution-label" htmlFor="export-resolution">Detail</label>
        <span className="slider-value"><output htmlFor="export-resolution">{detail.replace(' mm', '')}</output><span className="slider-unit">mm</span></span>
        <Slider
          id="export-resolution"
          labelledBy="export-resolution-label"
          index={Math.min(params.exportResolution, finest) - MIN_RESOLUTION_LEVEL}
          last={finest - MIN_RESOLUTION_LEVEL}
          text={detail}
          onChange={(index) => updateParams({ exportResolution: index + MIN_RESOLUTION_LEVEL })}
        />
        <p className="hint">{formatPreflight(preflight)}.</p>
      </div>
      {preflight.warnings.map((warning) => (
        <div key={warning.message} className={`notice is-${warning.level === 'block' ? 'bad' : 'warn'}`} role={warning.level === 'block' ? 'alert' : undefined}>
          <p>{warning.message}</p>
          {warning.fix && (
            <button type="button" className="link-button" disabled={generating} onClick={() => updateParams(warning.fix!.params)}>
              {warning.fix.label}
            </button>
          )}
        </div>
      ))}
      <LimitsFold limit={limit} />
    </PanelGroup>
  );
}

function LimitsFold({ limit }: { limit: string | null }) {
  const params = useStore((s) => s.params);
  const updateParams = useStore((s) => s.updateParams);
  const generationSeed = useStore((s) => s.generationSeed);
  const generating = useStore((s) => s.generating);
  const intake = useModelImport();
  const typical = partMaterial({ ...params, materialDensityGPerCm3: 0 });

  return (
    <Fold label="Limits, density, seed">
      <NumberField
        id="min-feature-size"
        label="Thinnest wall allowed"
        unit="mm"
        value={params.minFeatureSize}
        min={0.3} max={5} step={0.1}
        onCommit={(minFeatureSize) => updateParams({ minFeatureSize })}
      />
      <NumberField
        id="tolerance"
        label="Surface tolerance"
        unit="mm"
        value={params.toleranceMm}
        min={0.05} max={2} step={0.05}
        hint="How far the outer surface may be from the part."
        onCommit={(toleranceMm) => updateParams({ toleranceMm })}
      />
      <SelectField
        id="thin-filter"
        label="Remove thin features"
        value={String(params.thinSectionFilter)}
        options={THIN_FILTERS}
        hint={limit && params.thinSectionFilter > 0 ? 'Limits how fine the detail can be.' : undefined}
        onChange={(value) => updateParams({ thinSectionFilter: Number(value) })}
      />
      <NumberField
        id="material-density"
        label="Material density"
        unit="g/cm³"
        value={params.materialDensityGPerCm3}
        min={0} max={100} step={0.01}
        hint={params.materialDensityGPerCm3 > 0
          ? 'Set to 0 for the typical density of the process.'
          : `At 0, weights use ${typical.gPerCm3} g/cm³, typical for ${typical.material}.`}
        onCommit={(materialDensityGPerCm3) => updateParams({ materialDensityGPerCm3 })}
      />
      <div className="field">
        <span>Seed {formatGenerationSeed(generationSeed)}</span>
        <button type="button" className="link-button" disabled={generating} onClick={intake.reseed}>New seed</button>
      </div>
      <p className="hint">Changes the pattern of Voronoi and Spinodal only.</p>
    </Fold>
  );
}
