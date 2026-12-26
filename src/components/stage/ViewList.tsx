import { useStore, type ClipAxis, type ViewMode } from '../../store/useStore';
import { CompareViewIcon, CutViewIcon, WholeViewIcon, XrayViewIcon } from '../icons';
import { Segmented } from '../panel/controls';
import { showView } from './show-view';

const VIEWS = [
  { mode: 'cross_section', label: 'Cut open', title: 'Cut the part open', key: '1', Icon: CutViewIcon },
  { mode: 'lattice', label: 'Whole', title: 'Whole part', key: '2', Icon: WholeViewIcon },
  { mode: 'xray', label: 'X-ray', title: 'See through the walls', key: '3', Icon: XrayViewIcon },
  { mode: 'compare', label: 'Compare', title: 'This part in all twelve lattices', key: '4', Icon: CompareViewIcon },
] as const satisfies readonly { mode: ViewMode | 'compare'; [key: string]: unknown }[];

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
      <div className="view-switch">
        {VIEWS.map(({ mode, label, title, key, Icon }) => (
          <button
            key={mode}
            type="button"
            aria-label={mode === 'compare' ? 'Compare lattices' : label}
            aria-pressed={mode === 'compare' ? comparing : !comparing && !marking && viewMode === mode}
            aria-keyshortcuts={key}
            title={`${title} (${key})`}
            disabled={mode === 'compare' && generating}
            onClick={() => showView(mode)}
          >
            <Icon size={17} strokeWidth={1.8} />
            <span>{label}</span>
          </button>
        ))}
      </div>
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
