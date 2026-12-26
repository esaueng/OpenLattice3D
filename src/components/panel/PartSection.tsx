import { useModelImport } from '../../hooks/useModelImport';
import { useStore } from '../../store/useStore';
import { describeMeshCondition, formatDimensions, formatVolume, modelExtents } from '../../utils/model-summary';
import { XIcon } from '../icons';
import { Fold } from './controls';

/** What the last import had to say, with the unit question when the size looks off. */
export function ImportNotice() {
  const notice = useStore((s) => s.importNotice);
  const reading = useStore((s) => s.readingPart);
  const setImportNotice = useStore((s) => s.setImportNotice);
  const imported = useStore((s) => s.originalMesh !== null);
  const intake = useModelImport();
  if (reading) {
    return (
      <div className="notice" role="status">
        <p>Reading {reading.fileName}…</p>
      </div>
    );
  }
  if (!notice) return null;
  // That an import went well shows on the stage; say it to those who cannot see it.
  if (notice.routine) {
    return <p className="visually-hidden" role="status">{notice.message}</p>;
  }
  const tone = notice.level === 'error' ? ' is-bad' : notice.level === 'warn' ? ' is-warn' : '';
  return (
    <div className={`notice is-dismissable${tone}`} role={notice.level === 'error' ? 'alert' : 'status'}>
      <p>{notice.message}</p>
      {notice.detail && <p>{notice.detail}</p>}
      {notice.scalePrompt && imported && (
        <div className="button-row">
          <button type="button" className="button" onClick={() => setImportNotice(null)}>It is millimetres</button>
          <button type="button" className="button" onClick={() => intake.applyScale(25.4, 'from inches (×25.4)')}>Convert from inches</button>
          <button type="button" className="button" onClick={() => intake.applyScale(10, '×10')}>×10</button>
          <button type="button" className="button" onClick={() => intake.applyScale(0.1, '×0.1')}>×0.1</button>
        </div>
      )}
      <button type="button" className="icon-button notice-dismiss" aria-label="Dismiss import message" onClick={() => setImportNotice(null)}>
        <XIcon size={14} />
      </button>
    </div>
  );
}

/** An open or tangled mesh cannot be filled reliably; say so before anything else. */
export function MeshCondition() {
  const meshInfo = useStore((s) => s.meshInfo);
  const intake = useModelImport();
  const condition = meshInfo ? describeMeshCondition(meshInfo) : null;
  if (!meshInfo || condition?.level !== 'warn') return null;
  return (
    <div className="notice is-warn">
      <p>{condition.message}</p>
      {meshInfo.boundaryEdges > 0 && (
        <button type="button" className="link-button" onClick={intake.closeHoles}>Close holes</button>
      )}
    </div>
  );
}

export function PartSection() {
  const meshInfo = useStore((s) => s.meshInfo);
  const meshFileName = useStore((s) => s.meshFileName);
  const sampleShape = useStore((s) => s.sampleShape);
  const sphereRadius = useStore((s) => s.sphereRadius);
  const extents = modelExtents(meshInfo, sampleShape, sphereRadius);
  if (!extents) return null;
  return (
    <section className="panel-group" aria-label="Part">
      <Fold label="Part details">
        <dl className="facts">
          <dt>{meshInfo ? 'File' : 'Sample'}</dt><dd>{meshFileName}</dd>
          <dt>Size</dt><dd>{formatDimensions(extents.size)}</dd>
          <dt>Volume</dt><dd>{formatVolume(extents.volumeMm3)}</dd>
          {meshInfo && (
            <>
              <dt>Triangles</dt><dd>{meshInfo.triangleCount.toLocaleString()}</dd>
              <dt>Vertices</dt><dd>{meshInfo.vertexCount.toLocaleString()}</dd>
              <dt>Watertight</dt><dd>{meshInfo.isWatertight ? 'Yes' : 'No'}</dd>
              <dt>Manifold</dt><dd>{meshInfo.isManifold ? 'Yes' : 'No'}</dd>
            </>
          )}
        </dl>
      </Fold>
    </section>
  );
}
