// The panel's building blocks: groups, sliders with a typeable value, segmented choices and folds.
import { useId, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useRadioGroup } from '../../hooks/useRadioGroup';
import { useStore } from '../../store/useStore';
import { nearestStop, sliderStops } from '../../utils/slider-stops';
import { ChevronRightIcon, InfoIcon } from '../icons';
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

/** An explanation kept behind a small button beside the label, and announced with the field either way. */
function useInfo(id: string, label: string, info: ReactNode): { button: ReactNode; text: ReactNode } {
  const [open, setOpen] = useState(false);
  if (!info) return { button: null, text: null };
  return {
    button: (
      <button type="button" className="info-button" aria-label={`About ${label}`} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <InfoIcon size={14} />
      </button>
    ),
    text: <p className="hint" id={id} hidden={!open}>{info}</p>,
  };
}

interface SliderFieldProps {
  id: string;
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** Always visible: something about the value it has now. */
  hint?: ReactNode;
  /** Behind a button: what the setting does. */
  info?: ReactNode;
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
export function NumberField({ id, label, unit, value, min, max, step, hint, info, onCommit }: SliderFieldProps) {
  const captureUndoCheckpoint = useStore((s) => s.captureUndoCheckpoint);
  const about = useInfo(`${id}-info`, label, info);
  return (
    <>
      <div className="field">
        <span className="field-label"><label htmlFor={id}>{label}</label>{about.button}</span>
        <span className="field-value">
          <NumericInput
            id={id}
            title={`${label}, ${min} to ${max} ${unit}`.trim()}
            value={value}
            min={min} max={max} step={step}
            describedBy={[hint && `${id}-hint`, info && `${id}-info`].filter(Boolean).join(' ') || undefined}
            captureUndoCheckpoint={captureUndoCheckpoint}
            onCommit={onCommit}
          />
          <span className="slider-unit" aria-hidden="true">{unit}</span>
        </span>
      </div>
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
      {about.text}
    </>
  );
}

const AXES = ['X', 'Y', 'Z'] as const;

/** One setting along X, Y and Z, in one row. */
export function AxisField({ id, label, unit, values, min, max, step, info, onCommit }: {
  /** Each input is `${id}-x`, `-y` or `-z`. */
  id: string;
  label: string;
  unit: string;
  values: readonly [number, number, number];
  min: number;
  max: number;
  step: number;
  info?: ReactNode;
  onCommit: (values: [number, number, number]) => void;
}) {
  const captureUndoCheckpoint = useStore((s) => s.captureUndoCheckpoint);
  const about = useInfo(`${id}-info`, label, info);
  return (
    <>
      <div className="axis-field" role="group" aria-label={label}>
        <span className="field-label">{label}{about.button}</span>
        {AXES.map((axis, index) => (
          <span key={axis} className="axis-value">
            <label htmlFor={`${id}-${axis.toLowerCase()}`}><span className="visually-hidden">{label} </span>{axis}</label>
            <NumericInput
              id={`${id}-${axis.toLowerCase()}`}
              title={`${label} ${axis}, ${min} to ${max} ${unit}`}
              value={values[index]}
              min={min} max={max} step={step}
              describedBy={info ? `${id}-info` : undefined}
              captureUndoCheckpoint={captureUndoCheckpoint}
              onCommit={(value) => {
                const next: [number, number, number] = [...values];
                next[index] = value;
                onCommit(next);
              }}
            />
            <span className="slider-unit" aria-hidden="true">{unit}</span>
          </span>
        ))}
      </div>
      {about.text}
    </>
  );
}

/** On or off, taking effect at once. */
export function SwitchField({ id, label, checked, info, describedBy, onChange }: {
  id: string;
  label: string;
  checked: boolean;
  info?: ReactNode;
  describedBy?: string;
  onChange: (checked: boolean) => void;
}) {
  const about = useInfo(`${id}-info`, label, info);
  return (
    <>
      <div className="field">
        <span className="field-label"><label htmlFor={id}>{label}</label>{about.button}</span>
        <input
          id={id}
          type="checkbox"
          role="switch"
          className="switch"
          checked={checked}
          aria-describedby={describedBy ?? (info ? `${id}-info` : undefined)}
          onChange={(event) => onChange(event.target.checked)}
        />
      </div>
      {about.text}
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

/** What most people never need, one line until it is opened. */
export function Fold({ label, note, open, children }: {
  label: ReactNode;
  /** Shown on the closed line, such as how much is set inside. */
  note?: ReactNode;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="fold" open={open || undefined}>
      <summary>
        <ChevronRightIcon size={14} />
        <span>{label}</span>
        {note && <span className="fold-note">{note}</span>}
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
  options: readonly { value: T; label: string; title?: string; icon?: ReactNode }[];
  onChange: (value: T) => void;
  id?: string;
}) {
  const groupId = useId();
  const radio = useRadioGroup({ values: options.map((option) => option.value), selected: value, onSelect: onChange });
  return (
    <>
      <div
        className={`segmented${options.some((option) => option.icon) ? ' has-icons' : ''}`}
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
            {option.icon}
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
