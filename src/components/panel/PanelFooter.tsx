// The one thing to do next: make the full lattice, watch it being made, or take it away.
import type { LatticeGenerationControls } from '../../hooks/useLatticeGeneration';
import type { ResultExport } from '../../hooks/useResultExport';
import { useStageMesh } from '../../hooks/useStageMesh';
import { useStore } from '../../store/useStore';
import { describeGenerationProgress } from '../../utils/generation-progress';
import { modelExtents } from '../../utils/model-summary';
import { buildPreflight } from '../../utils/preflight';
import { latticeName } from '../lattice-catalog';
import { VerdictNote } from './ChecksSection';
import { ExportButtons } from './ExportSection';

export function PanelFooter({ controls, exporter }: { controls: LatticeGenerationControls; exporter: ResultExport }) {
  const comparing = useStore((s) => s.comparing);
  const generating = useStore((s) => s.generating);
  return (
    <footer className="panel-footer">
      {comparing ? <UseLattice /> : generating ? <Progress onCancel={controls.cancelGeneration} />
        : exporter.resultMesh && !exporter.staleness.stale
          ? <><ExportButtons exporter={exporter} accent /><VerdictNote /></>
          : <Generate onStart={controls.startGeneration} />}
    </footer>
  );
}

function UseLattice() {
  const type = useStore((s) => s.params.latticeType);
  const setComparing = useStore((s) => s.setComparing);
  return (
    <>
      <button type="button" className="primary" onClick={() => setComparing(false)}>Use {latticeName(type)}</button>
      <p>Click a picture to choose another.</p>
    </>
  );
}

function Generate({ onStart }: { onStart: () => void }) {
  const params = useStore((s) => s.params);
  const meshInfo = useStore((s) => s.meshInfo);
  const sampleShape = useStore((s) => s.sampleShape);
  const sphereRadius = useStore((s) => s.sphereRadius);
  const error = useStore((s) => s.generationError);
  const { shown } = useStageMesh();
  const blocked = buildPreflight(params, modelExtents(meshInfo, sampleShape, sphereRadius), meshInfo)
    .warnings.some((warning) => warning.level === 'block');
  return (
    <>
      {error && <p className="is-bad" role="alert">{error}</p>}
      <button type="button" className={`primary${blocked ? ' is-caution' : ''}`} aria-keyshortcuts="G" title="Generate (G)" onClick={onStart}>
        {blocked ? 'Generate anyway' : 'Generate full detail'}
      </button>
      <p>
        {shown?.kind === 'draft' ? 'Live draft. Generate to check and export it.'
          : shown?.kind === 'result' ? 'Settings changed. Generate again to update.'
            : 'Needed before you can export.'}
      </p>
    </>
  );
}

function Progress({ onCancel }: { onCancel: () => void }) {
  const progress = useStore((s) => s.progress);
  const message = useStore((s) => s.progressMessage);
  const { label, percent, text } = describeGenerationProgress(progress, message);
  return (
    <>
      <div className="progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <span className="progress-fill" style={{ transform: `scaleX(${percent / 100})` }} />
        <span className="progress-text">{text.replace(' · ', ', ')}</span>
      </div>
      <p><button type="button" className="link-button" onClick={onCancel}>Cancel</button></p>
    </>
  );
}
