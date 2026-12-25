import { isSheetType } from '../../geometry/lattice';
import { isIdentityLatticeOrientation } from '../../geometry/lattice-transform';
import { isPerforatedBand } from '../../geometry/perforation';
import { useRadioGroup } from '../../hooks/useRadioGroup';
import { useStore } from '../../store/useStore';
import { CELL_SCALE_MAX, CELL_SCALE_MIN, DEFAULT_PARAMS, LATTICE_ROTATION_LIMIT_DEG } from '../../types/project';
import { LATTICES, latticePicture } from '../lattice-catalog';
import { Fold, NumberField, PanelGroup, SliderField } from './controls';

const AXES = ['X', 'Y', 'Z'] as const;
const ORDER = LATTICES.map((entry) => entry.id);

function withAxis(values: readonly [number, number, number], index: number, value: number): [number, number, number] {
  const next: [number, number, number] = [...values];
  next[index] = value;
  return next;
}

export function LatticeSection() {
  const params = useStore((s) => s.params);
  const updateParams = useStore((s) => s.updateParams);
  const setLatticeType = useStore((s) => s.setLatticeType);
  const radio = useRadioGroup({ values: ORDER, selected: params.latticeType, onSelect: setLatticeType });
  const selected = LATTICES.find((entry) => entry.id === params.latticeType) ?? LATTICES[0];
  const sheet = isSheetType(params.latticeType);

  return (
    <PanelGroup title="Lattice">
      <div className="swatches" role="radiogroup" aria-label="Lattice type">
        {LATTICES.map(({ id, name, description }, index) => (
          <button
            key={id}
            type="button"
            className="swatch"
            aria-label={name}
            aria-describedby={`lattice-about-${id}`}
            title={name}
            {...radio(id, index)}
          >
            <img src={latticePicture(id, id === params.latticeType)} alt="" width={46} height={46} draggable={false} />
            <span id={`lattice-about-${id}`} className="visually-hidden">{description}</span>
          </button>
        ))}
      </div>
      <p className="swatch-about"><strong>{selected.name}</strong> {selected.description}</p>

      <SliderField
        id="cell-size"
        label="Cell size"
        unit="mm"
        value={params.cellSize}
        min={2} max={50} step={0.5}
        onCommit={(cellSize) => updateParams({ cellSize })}
      />
      {/* Keyed, so an edit in progress never moves from one setting to the other. */}
      {sheet ? (
        <SliderField
          key="wall"
          id="wall-thickness"
          label="Wall"
          unit="mm"
          value={params.wallThickness}
          min={0.3} max={5} step={0.1}
          onCommit={(wallThickness) => updateParams({ wallThickness })}
        />
      ) : (
        <SliderField
          key="strut"
          id="strut-diameter"
          label={isPerforatedBand(params) ? 'Wall between holes' : 'Strut'}
          unit="mm"
          value={params.strutDiameter}
          min={0.3} max={5} step={0.1}
          onCommit={(strutDiameter) => updateParams({ strutDiameter })}
        />
      )}
      <OrientationFold sheet={sheet} />
    </PanelGroup>
  );
}

function OrientationFold({ sheet }: { sheet: boolean }) {
  const params = useStore((s) => s.params);
  const updateParams = useStore((s) => s.updateParams);
  const rotation = params.latticeRotationDeg ?? DEFAULT_PARAMS.latticeRotationDeg;
  const stretch = params.cellScale ?? DEFAULT_PARAMS.cellScale;
  const nominal = sheet ? params.wallThickness : params.strutDiameter;

  if (isPerforatedBand(params)) {
    return <p className="hint">The holes follow the surface, so rotation, stretch and gradient have no effect here.</p>;
  }
  return (
    <Fold label="Rotation, stretch, gradient">
      {AXES.map((axis, index) => (
        <NumberField
          key={`rotation-${axis}`}
          id={`lattice-rotation-${axis.toLowerCase()}`}
          label={`Rotation ${axis}`}
          unit="°"
          value={rotation[index]}
          min={-LATTICE_ROTATION_LIMIT_DEG} max={LATTICE_ROTATION_LIMIT_DEG} step={5}
          onCommit={(angle) => updateParams({ latticeRotationDeg: withAxis(rotation, index, angle) })}
        />
      ))}
      <p className="hint">Turned about the part's X, then Y, then Z axis.</p>
      {AXES.map((axis, index) => (
        <NumberField
          key={`stretch-${axis}`}
          id={`lattice-stretch-${axis.toLowerCase()}`}
          label={`Stretch ${axis}`}
          unit="×"
          value={stretch[index]}
          min={CELL_SCALE_MIN} max={CELL_SCALE_MAX} step={0.25}
          onCommit={(factor) => updateParams({ cellScale: withAxis(stretch, index, factor) })}
        />
      ))}
      <p className="hint">Makes the cells longer. Walls and struts keep their thickness.</p>
      {!isIdentityLatticeOrientation(params) && (
        <button
          type="button"
          className="link-button"
          onClick={() => updateParams({
            latticeRotationDeg: [...DEFAULT_PARAMS.latticeRotationDeg],
            cellScale: [...DEFAULT_PARAMS.cellScale],
          })}
        >
          Reset rotation and stretch
        </button>
      )}
      <label className="check-field">
        <input
          id="gradient-enabled"
          type="checkbox"
          checked={params.gradientEnabled}
          onChange={(event) => updateParams({ gradientEnabled: event.target.checked })}
        />
        Thicker near the skin
      </label>
      {params.gradientEnabled && (
        <SliderField
          id="gradient-strength"
          label="Strength"
          unit="%"
          // One decimal keeps 0.07 from showing as 7.000000000000001.
          value={Math.round(params.gradientStrength * 1000) / 10}
          min={0} max={100} step={5}
          hint={`${(nominal * (1 + params.gradientStrength)).toFixed(2)} mm at the skin, down to ${nominal} mm about 3 cells in.`}
          onCommit={(percent) => updateParams({ gradientStrength: percent / 100 })}
        />
      )}
    </Fold>
  );
}
