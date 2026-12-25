import type { MeshFormat, ResultExport } from '../../hooks/useResultExport';
import { PanelGroup, SelectField } from './controls';

const LEVELS = [
  { value: '1', label: 'All triangles' },
  { value: '0.75', label: 'Three quarters' },
  { value: '0.5', label: 'Half' },
  { value: '0.25', label: 'A quarter' },
  { value: '0.05', label: 'As few as possible' },
];

const FORMATS: readonly { format: MeshFormat; title: string }[] = [
  { format: '3MF', title: '3MF carries its unit, millimetres, with it.' },
  { format: 'STL', title: 'STL does not name its unit. Open it as millimetres.' },
  { format: 'OBJ', title: 'OBJ does not name its unit. Open it as millimetres.' },
];

/** 3MF first, as the one that keeps its unit; `accent` makes it the panel's main action. */
export function ExportButtons({ exporter, accent }: { exporter: ResultExport; accent: boolean }) {
  const { busy, busyFormat, caution, meshLabel, exportMesh } = exporter;
  return (
    <div className="export-buttons">
      {FORMATS.map(({ format, title }, index) => (
        <button
          key={format}
          type="button"
          className={accent && index === 0 ? `primary${caution ? ' is-caution' : ''}` : 'button'}
          disabled={busy}
          title={title}
          aria-label={meshLabel(format)}
          onClick={() => exportMesh(format)}
        >
          {busyFormat === format ? 'Saving…' : index === 0 ? meshLabel(format) : format}
        </button>
      ))}
    </div>
  );
}

export function ExportSection({ exporter, inFooter }: { exporter: ResultExport; inFooter: boolean }) {
  const { resultMesh, simplifyRatio, setSimplifyRatio, estimatedTriangles, meshParams, saveProject, busy } = exporter;
  return (
    <PanelGroup title="Files">
      {resultMesh && (
        <SelectField
          id="export-simplify"
          label="Triangles"
          value={String(simplifyRatio)}
          options={LEVELS}
          hint={simplifyRatio === 1
            ? `${estimatedTriangles.toLocaleString()} in the exported file.`
            : `About ${estimatedTriangles.toLocaleString()}. More where fewer would move the surface over ${meshParams.toleranceMm} mm.`}
          onChange={(value) => setSimplifyRatio(Number(value))}
        />
      )}
      {resultMesh && !inFooter && (
        <>
          <p className="hint">Your last full lattice is still here:</p>
          <ExportButtons exporter={exporter} accent={false} />
        </>
      )}
      <div className="field">
        <span>Project with part and settings</span>
        <button type="button" className="link-button" disabled={busy} onClick={saveProject}>Save</button>
      </div>
    </PanelGroup>
  );
}
