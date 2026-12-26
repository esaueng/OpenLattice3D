// Everything that is not about shaping the lattice: files and views, then what is rarely needed, folded.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useModelImport } from '../../hooks/useModelImport';
import { useResultExport } from '../../hooks/useResultExport';
import { useStageBackground } from '../../hooks/useStageBackground';
import { useStore, type CameraPreset } from '../../store/useStore';
import { AnalyticsConsent } from '../AnalyticsConsent';
import { ConfirmButton } from '../ConfirmButton';
import { DEFAULT_VIEWER_BACKGROUND } from '../../utils/viewer-color';
import { ChevronDownIcon, LogoMark } from '../icons';
import { Fold, SwitchField } from '../panel/controls';
import { SampleParts } from './SampleParts';

const CAMERA_VIEWS: readonly { preset: CameraPreset; label: string }[] = [
  { preset: 'cut', label: 'Cut' },
  { preset: 'iso', label: 'Iso' },
  { preset: 'z', label: 'Top' },
  { preset: 'y', label: 'Front' },
  { preset: 'x', label: 'Right' },
];

const SHORTCUTS: readonly [string, string][] = [
  ['Generate', 'G'],
  ['Cut open', '1'],
  ['Whole', '2'],
  ['X-ray', '3'],
  ['Compare', '4'],
  ['Reset the camera', 'H'],
  ['Undo', 'Ctrl or ⌘ Z'],
  ['Redo', 'Ctrl or ⌘ Shift Z'],
];

export function AppMenu({ onShowLog }: { onShowLog: () => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const intake = useModelImport();

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('button')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  return (
    <div className="app-menu">
      {intake.fileInputs}
      <button
        ref={trigger}
        type="button"
        className="brand"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? 'app-menu' : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <LogoMark />
        <span className="brand-name">OpenLattice<span>3D</span></span>
        <span className="visually-hidden"> menu</span>
        <ChevronDownIcon size={14} />
      </button>
      {open && (
        <div ref={menu} id="app-menu" className="menu" role="dialog" aria-label="Menu">
          <MenuContents intake={intake} close={close} onShowLog={onShowLog} />
        </div>
      )}
    </div>
  );
}

function MenuContents({ intake, close, onShowLog }: {
  intake: ReturnType<typeof useModelImport>;
  close: () => void;
  onShowLog: () => void;
}) {
  const hasPart = useStore((s) => s.originalMesh !== null || s.sphereMode);
  const { saveProject } = useResultExport();
  const run = (action: () => void) => () => { action(); close(); };

  return (
    <>
      <div className="menu-group menu-items">
        <button type="button" onClick={run(intake.pickModel)}>Open a part…</button>
        <button type="button" onClick={run(intake.pickProject)}>Open a project…</button>
        {hasPart && <button type="button" onClick={run(saveProject)}>Save project</button>}
        {hasPart && <ConfirmButton action="Start over" className="" onConfirm={run(intake.startOver)} />}
      </div>
      {hasPart && (
        <>
          <MenuGroup title="Sample parts"><SampleParts onPick={close} /></MenuGroup>
          <MenuGroup title="View"><CameraItems close={close} /><StageItems /></MenuGroup>
        </>
      )}
      <div className="menu-group menu-folds">
        <Fold label="Keyboard shortcuts">
          <dl className="shortcuts">
            {SHORTCUTS.map(([action, keys]) => <div key={keys}><dt>{action}</dt><dd><kbd>{keys}</kbd></dd></div>)}
          </dl>
        </Fold>
        <Fold label="Privacy &amp; data"><AnalyticsConsent /></Fold>
        <Fold label="Help &amp; about">
          <div className="menu-items">
            <button type="button" onClick={run(onShowLog)}>Run log</button>
            <a href="https://form.esauengineering.com/feedback-openlattice3d" target="_blank" rel="noreferrer">Send feedback</a>
            <a href="https://github.com/esaueng/OpenLattice3D" target="_blank" rel="noreferrer">Source on GitHub</a>
            <a href="/licenses.txt" target="_blank" rel="noreferrer">Licenses</a>
            <a href="https://ko-fi.com/esau" target="_blank" rel="noreferrer">Buy me a coffee</a>
          </div>
        </Fold>
      </div>
    </>
  );
}

function MenuGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="menu-group">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

function CameraItems({ close }: { close: () => void }) {
  const requestCameraView = useStore((s) => s.requestCameraView);
  return (
    <div className="menu-cameras" role="group" aria-label="Camera">
      {CAMERA_VIEWS.map(({ preset, label }) => (
        <button key={preset} type="button" className="button" onClick={() => { requestCameraView(preset); close(); }}>{label}</button>
      ))}
    </div>
  );
}

function StageItems() {
  const showGrid = useStore((s) => s.showBuildPlateGrid);
  const setShowGrid = useStore((s) => s.setShowBuildPlateGrid);
  const chosen = useStore((s) => s.viewerBackground);
  const background = useStageBackground();
  const setBackground = useStore((s) => s.setViewerBackground);
  return (
    <>
      <SwitchField id="show-grid" label="Grid under the part" checked={showGrid} onChange={setShowGrid} />
      <div className="field">
        <label htmlFor="backdrop">Backdrop</label>
        <span className="field-value">
          {chosen !== DEFAULT_VIEWER_BACKGROUND && (
            <button type="button" className="link-button" onClick={() => setBackground(DEFAULT_VIEWER_BACKGROUND)}>Reset</button>
          )}
          <input id="backdrop" type="color" value={background} onChange={(event) => setBackground(event.target.value)} />
        </span>
      </div>
    </>
  );
}
