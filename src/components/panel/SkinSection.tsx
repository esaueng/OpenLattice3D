import { effectiveVariant } from '../../geometry/perforation';
import { useStore } from '../../store/useStore';
import { NumberField, PanelGroup, Segmented, SliderField, SwitchField } from './controls';
import { BandSkinIcon, OpenSkinIcon, SolidSkinIcon, XIcon } from '../icons';
import { skinName } from '../pinned-run-diff';
import { FacesFold } from './FacesFold';

const SKINS = [
  { value: 'solid', label: 'Solid', title: 'Closed outer surface', icon: <SolidSkinIcon size={22} /> },
  { value: 'open', label: 'Open', title: 'Bare lattice, no skin', icon: <OpenSkinIcon size={22} /> },
  { value: 'band', label: 'Band', title: 'Lattice under the surface, hollow inside', icon: <BandSkinIcon size={22} /> },
] as const;

export function SkinSection() {
  const params = useStore((s) => s.params);
  const updateParams = useStore((s) => s.updateParams);
  const imported = useStore((s) => s.originalMesh !== null);
  const skin = skinName(params);

  return (
    <PanelGroup title="Skin">
      <Segmented
        label="Skin"
        value={skin}
        options={SKINS}
        onChange={(next) => updateParams({ noShell: next === 'open', surfaceOnly: next === 'band' })}
      />
      <p className="choice-about">{SKINS.find((entry) => entry.value === skin)?.title}</p>
      {skin === 'solid' && (
        <SliderField
          key="solid"
          id="shell-thickness"
          label="Thickness"
          unit="mm"
          value={params.shellThickness}
          min={0.3} max={10} step={0.1}
          onCommit={(shellThickness) => updateParams({ shellThickness })}
        />
      )}
      {skin === 'band' && (
        <SliderField
          key="band"
          id="lattice-depth"
          label="Depth"
          unit="mm"
          value={params.surfaceDepth}
          min={1} max={50} step={0.5}
          onCommit={(surfaceDepth) => updateParams({ surfaceDepth })}
        />
      )}
      {skin === 'solid' && effectiveVariant(params) === 'shell_core' && <EscapeHoles />}
      {imported && <FacesFold />}
    </PanelGroup>
  );
}

const AXIS_OPTIONS = [
  { value: 'x', label: 'X' },
  { value: 'y', label: 'Y' },
  { value: 'z', label: 'Z' },
] as const;

const PLACEMENT_OPTIONS = [
  { value: 'auto', label: 'Spread evenly' },
  { value: 'manual', label: 'Where I click' },
] as const;

function EscapeHoles() {
  const params = useStore((s) => s.params);
  const updateParams = useStore((s) => s.updateParams);
  const selectionMode = useStore((s) => s.selectionMode);
  const setSelectionMode = useStore((s) => s.setSelectionMode);
  const placing = selectionMode === 'place_hole';
  const centers = params.escapeHoleManualCenters;

  const toggle = (escapeHoles: boolean) => {
    if (!escapeHoles && placing) setSelectionMode('none');
    updateParams({ escapeHoles });
  };

  return (
    <>
      <SwitchField
        id="escape-holes"
        label="Escape holes"
        checked={params.escapeHoles}
        info="Holes straight through the part, so loose powder or resin can get out."
        onChange={toggle}
      />
      {params.escapeHoles && (
        <div className="field-set" role="group" aria-label="Escape holes">
          <NumberField
            id="escape-hole-diameter"
            label="Diameter"
            unit="mm"
            value={params.escapeHoleDiameter}
            min={0.5} max={50} step={0.5}
            onCommit={(escapeHoleDiameter) => updateParams({ escapeHoleDiameter })}
          />
          <div className="field">
            <span aria-hidden="true">Along</span>
            <Segmented
              label="Hole direction"
              value={params.escapeHoleAxis}
              options={AXIS_OPTIONS}
              onChange={(escapeHoleAxis) => updateParams({ escapeHoleAxis })}
            />
          </div>
          <Segmented
            label="Hole position"
            value={params.escapeHolePlacement}
            options={PLACEMENT_OPTIONS}
            onChange={(escapeHolePlacement) => {
              updateParams({ escapeHolePlacement });
              setSelectionMode(escapeHolePlacement === 'manual' ? 'place_hole' : 'none');
            }}
          />
          {params.escapeHolePlacement === 'auto' ? (
            <NumberField
              id="escape-hole-count"
              label="Number"
              unit=""
              value={params.escapeHoleCount}
              min={1} max={100} step={1}
              onCommit={(count) => updateParams({ escapeHoleCount: Math.trunc(count) })}
            />
          ) : (
            <>
              {centers.length === 0 && !placing && <p className="hint">No holes yet.</p>}
              {centers.length > 0 && (
                <ul className="hole-list">
                  {Array.from({ length: centers.length / 3 }, (_, index) => (
                    <li key={index}>
                      <span>{index + 1}. {Array.from(centers.slice(index * 3, index * 3 + 3), (v) => v.toFixed(1)).join(', ')} mm</span>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Remove hole ${index + 1}`}
                        onClick={() => updateParams({ escapeHoleManualCenters: centers.filter((_, i) => Math.floor(i / 3) !== index) })}
                      >
                        <XIcon size={13} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="button-row">
                <button type="button" className="button" aria-pressed={placing} onClick={() => setSelectionMode(placing ? 'none' : 'place_hole')}>
                  {placing ? 'Done' : 'Place holes'}
                </button>
                {centers.length > 0 && (
                  <button type="button" className="button" onClick={() => updateParams({ escapeHoleManualCenters: [] })}>Clear</button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
