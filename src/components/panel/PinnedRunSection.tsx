// Keep one result aside and flip between it and the current one on the stage.
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { describeSnapshotChanges } from '../../store/generation-snapshot';
import { selectGenerationInputs } from '../../store/useResultStaleness';
import { useStore } from '../../store/useStore';
import { summarizeValidation } from '../../utils/validation-summary';
import { diffSnapshotParams } from '../pinned-run-diff';
import { PanelGroup } from './controls';

export function PinnedRunSection() {
  const resultMesh = useStore((s) => s.resultMesh);
  const resultSnapshot = useStore((s) => s.resultSnapshot);
  const pinnedRun = useStore((s) => s.pinnedRun);
  const showPinnedRun = useStore((s) => s.showPinnedRun);
  const pinCurrentResult = useStore((s) => s.pinCurrentResult);
  const unpinResult = useStore((s) => s.unpinResult);
  const setShowPinnedRun = useStore((s) => s.setShowPinnedRun);
  const inputSlice = useStore(useShallow(selectGenerationInputs));
  const changedSincePin = useMemo(
    () => (pinnedRun?.snapshot ? describeSnapshotChanges(pinnedRun.snapshot, inputSlice) : []),
    [inputSlice, pinnedRun],
  );
  const diff = useMemo(() => diffSnapshotParams(pinnedRun?.snapshot ?? null, resultSnapshot), [pinnedRun, resultSnapshot]);
  if (!resultMesh && !pinnedRun) return null;

  if (!pinnedRun) {
    return (
      <PanelGroup title="Compare two runs">
        <div className="field">
          <span>Keep this result to compare with the next</span>
          <button type="button" className="link-button" onClick={pinCurrentResult}>Pin</button>
        </div>
      </PanelGroup>
    );
  }

  const same = pinnedRun.resultMesh === resultMesh;
  const verdict = summarizeValidation(pinnedRun.validation, true, false).label;
  return (
    <PanelGroup title="Compare two runs">
      <p className="hint">
        Pinned: {pinnedRun.resultMesh.triCount.toLocaleString()} triangles, {verdict.toLowerCase()}.
        {' '}{same ? 'It is the current result. Change something and generate again.'
          : diff.length > 0 ? `Different in the current result: ${diff.join(', ')}.` : 'The current result has the same settings.'}
        {!resultMesh && changedSincePin.length > 0 && ` Changed since: ${changedSincePin.join(', ')}.`}
      </p>
      <div className="button-row">
        <button type="button" className="button" aria-pressed={showPinnedRun} disabled={same} onClick={() => setShowPinnedRun(!showPinnedRun)}>
          Show pinned run
        </button>
        {resultMesh && !same && <button type="button" className="button" onClick={pinCurrentResult}>Pin current</button>}
        <button type="button" className="button" onClick={unpinResult}>Unpin</button>
      </div>
    </PanelGroup>
  );
}
