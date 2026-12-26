// The verdict on a finished lattice and the measurements behind it.
import type { ReactNode } from 'react';
import { useStore } from '../../store/useStore';
import { useResultStaleness } from '../../store/useResultStaleness';
import type { ValidationResult } from '../../types/project';
import { modelExtents } from '../../utils/model-summary';
import { checkSuggestion, resultNotes, type CheckId, type GuidanceAction, type GuidanceContext } from '../../utils/result-guidance';
import { summarizeValidation } from '../../utils/validation-summary';
import { runGuidanceAction } from '../guidance-actions';
import { AlertIcon, CheckIcon, ChevronRightIcon, XIcon } from '../icons';
import { PanelGroup } from './controls';

export function ChecksSection() {
  const validation = useStore((s) => s.validation);
  const hasResult = useStore((s) => s.resultMesh !== null);
  const meshInfo = useStore((s) => s.meshInfo);
  const sampleShape = useStore((s) => s.sampleShape);
  const sphereRadius = useStore((s) => s.sphereRadius);
  const generating = useStore((s) => s.generating);
  const validationProgress = useStore((s) => s.validationProgress);
  const showPinnedRun = useStore((s) => s.showPinnedRun);
  const params = useStore((s) => s.params);
  const runParams = useStore((s) => s.resultSnapshot?.params) ?? params;
  const { stale, changes } = useResultStaleness();
  if (!hasResult) return null;

  const checks = summarizeValidation(validation, true, generating, stale, validationProgress);
  const context: GuidanceContext = {
    runParams,
    currentParams: params,
    extents: modelExtents(meshInfo, sampleShape, sphereRadius),
  };
  return (
    <PanelGroup title={<span className={`verdict is-${checks.tone}`}>{checks.label}</span>} id="validation-panel">
      {stale && (
        <p className="hint">
          From the last full run. Changed since: {changes.length > 0 ? changes.join(', ') : 'settings'}.
        </p>
      )}
      {showPinnedRun && <p className="hint">For the current run, not the pinned one in view.</p>}
      {!validation && checks.tone === 'unvalidated' && (
        <p className="hint">The checks did not finish. Generate again to run them.</p>
      )}
      {validation && <CheckList validation={validation} context={context} />}
    </PanelGroup>
  );
}

function CheckList({ validation, context }: { validation: ValidationResult; context: GuidanceContext }) {
  const { minThickness, disconnected, outerDeviation } = validation;
  const thinnest = minThickness.absoluteMin ?? minThickness.minMeasured;
  const notes = resultNotes(validation, context);
  const voids = disconnected.voidCount ?? 0;
  const slivers = disconnected.sliverCount ?? 0;
  return (
    <>
      <ul className="checks">
        <Check
          id="outerDeviation"
          name="Outer surface"
          value={measured(outerDeviation, Math.max(outerDeviation.maxDeviation, outerDeviation.maxShortfall ?? 0), 'off')}
          validation={validation} context={context}>
          <OuterDeviationDetail outerDeviation={validation.outerDeviation} />
        </Check>
        <Check id="minThickness" name="Thinnest wall" value={measured(minThickness, thinnest)} validation={validation} context={context}>
          {minThickness.sampled > 0 ? (
            <>
              {/* The thinnest ray decides the verdict, so that number leads. */}
              {thinnest.toFixed(3)} mm, needs {minThickness.required} mm.
              {' '}99% of {minThickness.sampled.toLocaleString()} samples are over {minThickness.minMeasured.toFixed(3)} mm.
              <ThinSpots count={(minThickness.thinPoints?.length ?? 0) / 3} />
            </>
          ) : <>Not measured: no usable samples. Needs {minThickness.required} mm.</>}
        </Check>
        <Check id="manifold" name="Closed surface" value={validation.manifold.passed ? 'Yes' : 'No'} validation={validation} context={context}>{validation.manifold.details}</Check>
        <Check
          id="connectivity"
          name="In one piece"
          value={`${disconnected.fragmentCount.toLocaleString()} ${disconnected.fragmentCount === 1 ? 'body' : 'bodies'}`}
          validation={validation} context={context}>
          {disconnected.fragmentCount} solid {disconnected.fragmentCount === 1 ? 'body' : 'bodies'}
          {voids > 0 && `, ${voids.toLocaleString()} sealed ${voids === 1 ? 'void' : 'voids'}`}
          {slivers > 0 && `, ${slivers.toLocaleString()} negligible ${slivers === 1 ? 'sliver' : 'slivers'}`}
        </Check>
      </ul>
      {notes.map((note) => (
        <div key={note.message} className={`notice${note.actionable ? ' is-warn' : ''}`}>
          <p>{note.message}</p>
          {note.action && <ActionButton action={note.action} />}
        </div>
      ))}
    </>
  );
}

function ThinSpots({ count }: { count: number }) {
  const shown = useStore((s) => s.showThinFeatures);
  const setShown = useStore((s) => s.setShowThinFeatures);
  if (count === 0) return null;
  return (
    <button type="button" className="link-button" aria-pressed={shown} onClick={() => setShown(!shown)}>
      {shown ? 'Hide thin spots' : `Show ${count} thin ${count === 1 ? 'spot' : 'spots'}`}
    </button>
  );
}

/** The number that decides a check, for its closed line. */
function measured({ sampled }: { sampled?: number }, mm: number, what = ''): string {
  return sampled === 0 ? 'Not measured' : `${mm.toFixed(3)} mm ${what}`.trim();
}

/** sampled === 0 means the check could not run; never present that as a 0 mm pass. */
export function OuterDeviationDetail({ outerDeviation }: { outerDeviation: ValidationResult['outerDeviation'] }) {
  const { sampled, tolerance, maxDeviation, maxShortfall, maxEdgeShortfall } = outerDeviation;
  if (sampled === 0) return <>Not measured: no usable samples. Limit {tolerance} mm.</>;
  return (
    <>
      At most {maxDeviation.toFixed(3)} mm outside the part
      {maxShortfall !== undefined && `, ${maxShortfall.toFixed(3)} mm short of it`}
      {maxEdgeShortfall !== undefined && `, ${maxEdgeShortfall.toFixed(3)} mm short at sharp edges`}
      . Limit {tolerance} mm.
    </>
  );
}

export function ActionButton({ action }: { action: GuidanceAction }) {
  return <button type="button" className="link-button" onClick={() => runGuidanceAction(action)}>{action.label}</button>;
}

/** One line for a check that passed; one that failed opens with what to do about it. */
function Check({ id, name, value, validation, context, children }: {
  id: CheckId;
  name: string;
  value: string;
  validation: ValidationResult;
  context: GuidanceContext;
  children: ReactNode;
}) {
  const result = { outerDeviation: validation.outerDeviation, minThickness: validation.minThickness, manifold: validation.manifold, connectivity: validation.disconnected }[id];
  const suggestion = checkSuggestion(id, validation, context);
  return (
    <li className={result.passed ? 'is-pass' : 'is-bad'}>
      <details open={!result.passed || undefined}>
        <summary>
          {result.passed ? <CheckIcon size={15} strokeWidth={2.4} /> : <XIcon size={15} strokeWidth={2.4} />}
          <strong>{name}<span className="visually-hidden">: {result.passed ? 'passed' : 'failed'}, </span></strong>
          <span className="check-value">{value}</span>
          <ChevronRightIcon size={14} />
        </summary>
        <div className="check-body">
          <p>{children}</p>
          {suggestion && (
            <p className="check-advice">
              {suggestion.text} {suggestion.action && <ActionButton action={suggestion.action} />}
            </p>
          )}
        </div>
      </details>
    </li>
  );
}

/** One line under the footer's button, which leads to the checks. */
export function VerdictNote() {
  const validation = useStore((s) => s.validation);
  const generating = useStore((s) => s.generating);
  const validationProgress = useStore((s) => s.validationProgress);
  const checks = summarizeValidation(validation, true, generating, false, validationProgress);
  const bad = checks.tone === 'fail';
  return (
    <button type="button" className={`verdict-note is-${checks.tone}`} title={checks.detail} onClick={showChecks}>
      {(bad || checks.tone === 'warn') && <AlertIcon size={14} />}
      <span aria-live="polite">{checks.label}</span>
    </button>
  );
}

function showChecks(): void {
  const target = document.getElementById('validation-panel');
  if (!target) return;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' });
  target.focus({ preventScroll: true });
}
