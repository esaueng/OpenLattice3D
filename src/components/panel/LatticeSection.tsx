import { isSheetType } from '../../geometry/lattice';
import { isIdentityLatticeOrientation } from '../../geometry/lattice-transform';
import { isPerforatedBand } from '../../geometry/perforation';
import { useRadioGroup } from '../../hooks/useRadioGroup';
import { useStore } from '../../store/useStore';
import { CELL_SCALE_MAX, CELL_SCALE_MIN, DEFAULT_PARAMS, LATTICE_ROTATION_LIMIT_DEG } from '../../types/project';
import { LATTICES, latticePicture } from '../lattice-catalog';
import { AxisField, Fold, PanelGroup, SliderField, SwitchField } from './controls';

const ORDER = LATTICES.map((entry) => entry.id);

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
            title={description}
            {...radio(id, index)}
          >
            <img src={latticePicture(id, id === params.latticeType)} alt="" width={46} height={46} draggable={false} />
            <span className="swatch-name" aria-hidden="true">{name}</span>
            <span id={`lattice-about-${id}`} className="visually-hidden">{description}</span>
          </button>
        ))}
      </div>
      <p className="choice-about">{selected.description}</p>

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
    return <p className="hint">Rotation, stretch and gradient do not apply to these holes.</p>;
  }
  const turned = !isIdentityLatticeOrientation(params);
  return (
    <Fold label="Rotation, stretch, gradient" note={(turned || params.gradientEnabled) && 'Edited'}>
      <AxisField
        id="lattice-rotation"
        label="Rotation"
        unit="°"
        values={rotation}
        min={-LATTICE_ROTATION_LIMIT_DEG} max={LATTICE_ROTATION_LIMIT_DEG} step={5}
        info="Turned about the part's X, then Y, then Z axis."
        onCommit={(latticeRotationDeg) => updateParams({ latticeRotationDeg })}
      />
      <AxisField
        id="lattice-stretch"
        label="Stretch"
        unit="×"
        values={stretch}
        min={CELL_SCALE_MIN} max={CELL_SCALE_MAX} step={0.25}
        info="Makes the cells longer. Walls and struts keep their thickness."
        onCommit={(cellScale) => updateParams({ cellScale })}
      />
      {turned && (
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
      <SwitchField
        id="gradient-enabled"
        label="Thicker near the skin"
        checked={params.gradientEnabled}
        onChange={(gradientEnabled) => updateParams({ gradientEnabled })}
      />
      {params.gradientEnabled && (
        <SliderField
          id="gradient-strength"
          label="Strength"
          unit="%"
          // One decimal keeps 0.07 from showing as 7.000000000000001.
          value={Math.round(params.gradientStrength * 1000) / 10}
          min={0} max={100} step={5}
          hint={`${(nominal * (1 + params.gradientStrength)).toFixed(2)} mm at the skin, ${nominal} mm about 3 cells in.`}
          onCommit={(percent) => updateParams({ gradientStrength: percent / 100 })}
        />
      )}
    </Fold>
  );
}
