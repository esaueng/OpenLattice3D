import { useStore, type ClipAxis, type ViewMode } from '../../store/useStore';
import { Segmented } from '../panel/controls';
import { showView } from './show-view';

const VIEWS: readonly { mode: ViewMode; label: string; key: string }[] = [
  { mode: 'cross_section', label: 'Cut open', key: '1' },
  { mode: 'lattice', label: 'Whole part', key: '2' },
  { mode: 'xray', label: 'X-ray', key: '3' },
];

const AXES = [
  { value: 'x', label: 'X' },
  { value: 'y', label: 'Y' },
  { value: 'z', label: 'Z' },
] as const satisfies readonly { value: ClipAxis; label: string }[];

export function ViewList() {
  const viewMode = useStore((s) => s.viewMode);
  const comparing = useStore((s) => s.comparing);
  const marking = useStore((s) => s.selectionMode !== 'none');
  const generating = useStore((s) => s.generating);
  const cutting = !marking && (comparing || viewMode === 'cross_section');
  return (
    <div className="views" role="group" aria-label="View">
      {VIEWS.map(({ mode, label, key }) => (
        <button
          key={mode}
          type="button"
          aria-pressed={!comparing && !marking && viewMode === mode}
          aria-keyshortcuts={key}
          onClick={() => showView(mode)}
        >
          {label}
        </button>
      ))}
      <button type="button" aria-pressed={comparing} aria-keyshortcuts="4" disabled={generating} onClick={() => showView('compare')}>
        Compare lattices
      </button>
      {cutting && <CutDirection />}
    </div>
  );
}

function CutDirection() {
  const { axis, flipped } = useStore((s) => s.clipPlane);
  const setClipPlane = useStore((s) => s.setClipPlane);
  const requestCameraView = useStore((s) => s.requestCameraView);
  const turn = (change: { axis?: ClipAxis; flipped?: boolean }) => {
    setClipPlane(change);
    requestCameraView('cut');
  };
  return (
    <div className="cut-direction">
      <Segmented label="Cut across" value={axis} options={AXES} onChange={(next) => turn({ axis: next })} />
      <button type="button" className="button" aria-pressed={flipped} title="Remove the other half" onClick={() => turn({ flipped: !flipped })}>
        Flip
      </button>
    </div>
  );
}
