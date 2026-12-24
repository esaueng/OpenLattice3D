// The panel's building blocks: groups, sliders with a typeable value, segmented choices and folds.
import { useId, useMemo, type CSSProperties, type ReactNode } from 'react';
import { useRadioGroup } from '../../hooks/useRadioGroup';
import { useStore } from '../../store/useStore';
import { nearestStop, sliderStops } from '../../utils/slider-stops';
import { NumericInput } from '../NumericInput';

export function PanelGroup({ title, id, children }: { title: ReactNode; id?: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section className="panel-group" id={id} tabIndex={id ? -1 : undefined} aria-labelledby={headingId}>
      <h2 id={headingId}>{title}</h2>
      {children}
    </section>
  );
}

interface SliderFieldProps {
  id: string;
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step: number;
  hint?: ReactNode;
  onCommit: (value: number) => void;
}

/** A slider for quick changes beside the exact number, which can be typed. */
export function SliderField({ id, label, unit, value, min, max, step, hint, onCommit }: SliderFieldProps) {
  const captureUndoCheckpoint = useStore((s) => s.captureUndoCheckpoint);
  const stops = useMemo(() => sliderStops(min, max, step), [max, min, step]);
  const at = nearestStop(stops, value);
  const last = stops.length - 1;
  return (
    <div className="slider-field">
      <label htmlFor={id}>{label}</label>
      <span className="slider-value">
        <NumericInput
          id={id}
          title={`${label}, ${min} to ${max} ${unit}`}
          value={value}
          min={min} max={max} step={step}
          describedBy={hint ? `${id}-hint` : undefined}
          captureUndoCheckpoint={captureUndoCheckpoint}
          onCommit={onCommit}
        />
        <span className="slider-unit" aria-hidden="true">{unit}</span>
      </span>
      <Slider
        label={`${label} slider`}
        index={at}
        last={last}
        text={`${value} ${unit}`}
        onChange={(index) => onCommit(stops[index])}
      />
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}

export function Slider({ id, label, labelledBy, index, last, text, onChange }: {
  id?: string;
  label?: string;
  labelledBy?: string;
  index: number;
  last: number;
  text: string;
  onChange: (index: number) => void;
}) {
  return (
    <input
      id={id}
      type="range"
      className="slider"
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-valuetext={text}
      min={0}
      max={last}
      step={1}
      value={index}
      style={{ '--fill': last > 0 ? index / last : 0 } as CSSProperties}
      onChange={(event) => onChange(Number(event.target.value))}
    />
  );
}

/** A number without a slider, for settings that are set once. */
export function NumberField({ id, label, unit, value, min, max, step, hint, onCommit }: SliderFieldProps) {
  const captureUndoCheckpoint = useStore((s) => s.captureUndoCheckpoint);
  return (
    <>
      <div className="field">
        <label htmlFor={id}>{label}</label>
        <span className="field-value">
          <NumericInput
            id={id}
            title={`${label}, ${min} to ${max} ${unit}`.trim()}
            value={value}
            min={min} max={max} step={step}
            describedBy={hint ? `${id}-hint` : undefined}
            captureUndoCheckpoint={captureUndoCheckpoint}
            onCommit={onCommit}
          />
          <span className="slider-unit" aria-hidden="true">{unit}</span>
        </span>
      </div>
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
    </>
  );
}

export function SelectField<T extends string>({ id, label, value, options, hint, onChange }: {
  id: string;
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  hint?: ReactNode;
  onChange: (value: T) => void;
}) {
  return (
    <>
      <div className="field">
        <label htmlFor={id}>{label}</label>
        <select id={id} value={value} aria-describedby={hint ? `${id}-hint` : undefined} onChange={(event) => onChange(event.target.value as T)}>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
    </>
  );
}

/** Settings most parts never need, one line until they are opened. */
export function Fold({ label, action = 'Adjust', open, children }: {
  label: ReactNode;
  action?: string;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="fold" open={open || undefined}>
      <summary>
        <span>{label}</span>
        <span className="fold-action" data-open="Close" data-closed={action} aria-hidden="true" />
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

/**
 * A labelled choice that reads as one control: a radio group styled as segments.
 * One tab stop; arrow keys, Home and End move and select (WAI-ARIA radio group).
 */
export function Segmented<T extends string>({ label, value, options, onChange, id }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; title?: string }[];
  onChange: (value: T) => void;
  id?: string;
}) {
  const groupId = useId();
  const radio = useRadioGroup({ values: options.map((option) => option.value), selected: value, onSelect: onChange });
  return (
    <>
      <div
        className="segmented"
        id={id}
        role="radiogroup"
        aria-label={label}
        style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      >
        {options.map((option, index) => (
          <button
            key={option.value}
            type="button"
            title={option.title}
            aria-describedby={option.title ? `${groupId}-${index}` : undefined}
            {...radio(option.value, index)}
          >
            {option.label}
          </button>
        ))}
      </div>
      {/* Outside the buttons, so the descriptions do not become part of their names. */}
      {options.map((option, index) => option.title && (
        <span key={option.value} id={`${groupId}-${index}`} className="visually-hidden">{option.title}</span>
      ))}
    </>
  );
}
