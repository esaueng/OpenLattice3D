import { useModelImport } from '../../hooks/useModelImport';
import { SAMPLE_SHAPE_INFO, useStore } from '../../store/useStore';
import type { SampleShape } from '../../types/project';

const SHAPES = Object.keys(SAMPLE_SHAPE_INFO) as SampleShape[];

export function SampleParts({ onPick }: { onPick?: () => void }) {
  const selected = useStore((s) => s.sampleShape);
  const intake = useModelImport();
  return (
    <div className="samples" role="group" aria-label="Sample parts">
      {SHAPES.map((shape) => (
        <button
          key={shape}
          type="button"
          aria-pressed={selected === shape}
          title={SAMPLE_SHAPE_INFO[shape].label}
          onClick={() => { intake.loadSample(shape); onPick?.(); }}
        >
          <SampleOutline shape={shape} />
          {SAMPLE_SHAPE_INFO[shape].fileName.split(' ')[0]}
        </button>
      ))}
    </div>
  );
}

function SampleOutline({ shape }: { shape: SampleShape }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {shape === 'sphere' && (<><circle cx="12" cy="12" r="8.5" /><ellipse cx="12" cy="12" rx="8.5" ry="3" /></>)}
      {shape === 'cube' && (<><path d="M12 3.5 19.5 7.5v9L12 20.5 4.5 16.5v-9z" /><path d="M4.5 7.5 12 11.5l7.5-4M12 11.5v9" /></>)}
      {shape === 'cylinder' && (<><ellipse cx="12" cy="6" rx="6.5" ry="2.5" /><path d="M5.5 6v12c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5V6" /></>)}
      {shape === 'torus' && (<><ellipse cx="12" cy="12" rx="9" ry="5.5" /><ellipse cx="12" cy="11.5" rx="3.5" ry="1.6" /></>)}
      {shape === 'capsule' && (<><rect x="7" y="2.5" width="10" height="19" rx="5" /><path d="M7 9.5c1.5 1 8.5 1 10 0" /></>)}
    </svg>
  );
}
