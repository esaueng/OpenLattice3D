// Faces of an imported part that stay solid or keep their skin.
import { useState } from 'react';
import { DEFAULT_FACING_TOLERANCE_DEG, FACE_DIRECTIONS, facesFacingDirection, type FaceDirection } from '../../geometry/face-selection';
import { useStore } from '../../store/useStore';
import type { SelectionMode } from '../../types/project';
import { Fold, NumberField, Segmented, SelectField } from './controls';
import { KEEP_IN_COLOR, KEEP_OUT_COLOR } from '../face-colors';

const BRUSHES: readonly { mode: SelectionMode; label: string; title: string; color?: string }[] = [
  { mode: 'keep_in', label: 'Solid', title: 'Solid material below these faces instead of lattice.', color: KEEP_IN_COLOR },
  { mode: 'keep_out', label: 'Skin', title: 'A closed skin over these faces, also where the rest is open.', color: KEEP_OUT_COLOR },
  { mode: 'erase', label: 'Erase', title: 'Removes marks under the brush.' },
];

type Region = 'keep_in' | 'keep_out';

const REGIONS = [
  { value: 'keep_in', label: 'Solid' },
  { value: 'keep_out', label: 'Skin' },
] as const;

const DIRECTIONS = (Object.keys(FACE_DIRECTIONS) as FaceDirection[])
  .map((value) => ({ value, label: FACE_DIRECTIONS[value].label }));

export function FacesFold() {
  const selectionMode = useStore((s) => s.selectionMode);
  const setSelectionMode = useStore((s) => s.setSelectionMode);
  const brushRadius = useStore((s) => s.brushRadius);
  const setBrushRadius = useStore((s) => s.setBrushRadius);
  const keepIn = useStore((s) => s.keepInTris.size);
  const keepOut = useStore((s) => s.keepOutTris.size);
  const clearSelection = useStore((s) => s.clearSelection);
  const keepInDepth = useStore((s) => s.params.keepInDepth);
  const updateParams = useStore((s) => s.updateParams);
  const painting = selectionMode !== 'none' && selectionMode !== 'place_hole';
  const marked = keepIn + keepOut;

  return (
    <Fold
      label={marked > 0 ? `Marked faces, ${marked.toLocaleString()}` : 'Faces to keep solid'}
      action={marked > 0 ? 'Edit' : 'Mark'}
      open={marked > 0}
    >
      <div className="brushes" role="group" aria-label="Paint brush">
        {BRUSHES.map(({ mode, label, title, color }) => (
          <button
            key={mode}
            type="button"
            className="button"
            aria-pressed={selectionMode === mode}
            title={title}
            onClick={() => setSelectionMode(selectionMode === mode ? 'none' : mode)}
          >
            {color && <span className="face-dot" style={{ background: color }} aria-hidden="true" />}
            {label}
          </button>
        ))}
      </div>
      <p className="hint">
        {!painting ? 'Pick a brush, then drag over the part.'
          : selectionMode === 'erase' ? 'Drag over marks to remove them.'
            : 'Drag over the part. Hold Alt to erase.'}
      </p>
      {painting && (
        <BrushRadius value={brushRadius} onCommit={setBrushRadius} />
      )}
      {keepIn > 0 && (
        <NumberField
          id="keep-in-depth"
          label="Solid depth"
          unit="mm"
          value={keepInDepth}
          min={0.1} max={100} step={0.5}
          onCommit={(depth) => updateParams({ keepInDepth: depth })}
        />
      )}
      <ByDirection />
      {marked > 0 && (
        <div className="button-row">
          <button type="button" className="button" onClick={clearSelection}>Clear all marks</button>
        </div>
      )}
    </Fold>
  );
}

function BrushRadius({ value, onCommit }: { value: number; onCommit: (radius: number) => void }) {
  return (
    <NumberField
      id="constraint-brush-radius"
      label="Brush radius"
      unit="mm"
      value={value}
      min={0} max={100} step={0.5}
      hint={value === 0 ? 'Marks one triangle at a time.' : undefined}
      onCommit={onCommit}
    />
  );
}

/** A way to mark faces without a brush, and from the keyboard. */
function ByDirection() {
  const originalMesh = useStore((s) => s.originalMesh);
  const markFaces = useStore((s) => s.markFaces);
  const addLog = useStore((s) => s.addLog);
  const [region, setRegion] = useState<Region>('keep_in');
  const [direction, setDirection] = useState<FaceDirection>('+z');
  const [tolerance, setTolerance] = useState(DEFAULT_FACING_TOLERANCE_DEG);
  const [status, setStatus] = useState('');

  const mark = () => {
    if (!originalMesh) return;
    const faces = facesFacingDirection(originalMesh, FACE_DIRECTIONS[direction].vector, tolerance);
    markFaces(faces, region);
    const message = faces.length > 0
      ? `Marked ${faces.length.toLocaleString()} ${faces.length === 1 ? 'triangle' : 'triangles'} facing ${FACE_DIRECTIONS[direction].label}.`
      : `Nothing faces ${FACE_DIRECTIONS[direction].label} within ${tolerance}°.`;
    setStatus(message);
    addLog(message);
  };

  return (
    <div className="field-set" role="group" aria-label="Mark faces by direction">
      <SelectField id="mark-direction" label="Faces pointing" value={direction} options={DIRECTIONS} onChange={setDirection} />
      <NumberField
        id="mark-tolerance"
        label="Within"
        unit="°"
        value={tolerance}
        min={0} max={90} step={5}
        onCommit={setTolerance}
      />
      <Segmented label="Mark as" value={region} options={REGIONS} onChange={setRegion} />
      <div className="button-row">
        <button type="button" className="button" disabled={!originalMesh} onClick={mark}>Mark these faces</button>
      </div>
      <p className="hint" role="status">{status}</p>
    </div>
  );
}
