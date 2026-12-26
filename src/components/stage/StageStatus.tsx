// Short lines beside the part: what is being worked on, or why something is not shown.
import { useEffect } from 'react';
import { useStageMesh } from '../../hooks/useStageMesh';
import type { DraftProblem } from '../../store/useDraft';
import { useStore } from '../../store/useStore';
import { KEEP_IN_COLOR, KEEP_OUT_COLOR } from '../face-colors';

const PROBLEMS: Record<DraftProblem, string> = {
  'too-fine': 'Too fine for a live draft. Generate to see it.',
  'too-slow': 'Too large for a live draft. Generate to see it.',
  empty: 'Nothing is left of the part at these settings.',
  failed: 'The live draft failed. Generate to see it.',
};

export function StageStatus() {
  const { shown, drafting, problem } = useStageMesh();
  const selectionMode = useStore((s) => s.selectionMode);
  const sessionRestored = useStore((s) => s.sessionRestored);
  const restoredPart = useStore((s) => s.sampleShape !== null);
  const hasResult = useStore((s) => s.resultMesh !== null);
  const limit = useStore((s) => s.params.thinSectionFilter);
  const keepsThinFeatures = shown?.kind === 'draft' && shown.matches && shown.draft.keepsThinFeatures;
  const marking = selectionMode !== 'none';

  useEffect(() => {
    if (sessionRestored && hasResult) useStore.setState({ sessionRestored: false });
  }, [hasResult, sessionRestored]);

  return (
    <div className="stage-status">
      <div role="status">
        {!marking && problem && <p>{PROBLEMS[problem]}</p>}
        {!marking && keepsThinFeatures && <p>Features under {limit} mm go when you generate.</p>}
        {!marking && shown?.kind === 'result' && shown.pinned && <p>Pinned run</p>}
        {sessionRestored && restoredPart && !hasResult && <p>Restored from your last visit.</p>}
      </div>
      {/* Not announced: it comes and goes with every move of a slider. */}
      {!marking && drafting && <p className="stage-drafting" aria-hidden="true">Drafting</p>}
      {marking && <Marking />}
    </div>
  );
}

function Marking() {
  const placing = useStore((s) => s.selectionMode === 'place_hole');
  const setSelectionMode = useStore((s) => s.setSelectionMode);
  return (
    <>
      <p>{placing ? 'Click the part to place a hole.' : 'Drag over the part to mark faces.'}</p>
      {!placing && (
        <ul className="face-legend" aria-label="Face colours">
          <li><span className="face-dot" style={{ background: KEEP_IN_COLOR }} aria-hidden="true" />Solid</li>
          <li><span className="face-dot" style={{ background: KEEP_OUT_COLOR }} aria-hidden="true" />Skin</li>
        </ul>
      )}
      <button type="button" className="button" onClick={() => setSelectionMode('none')}>Done</button>
    </>
  );
}
