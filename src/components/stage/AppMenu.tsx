// Everything that is not about shaping the lattice: files, camera, backdrop, privacy, links.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useModelImport } from '../../hooks/useModelImport';
import { useResultExport } from '../../hooks/useResultExport';
import { useStore, type CameraPreset } from '../../store/useStore';
import { AnalyticsConsent } from '../AnalyticsConsent';
import { ConfirmButton } from '../ConfirmButton';
import { ChevronDownIcon } from '../icons';
import { SampleParts } from './SampleParts';

const CAMERA_VIEWS: readonly { preset: CameraPreset; label: string }[] = [
  { preset: 'cut', label: 'Facing the cut' },
  { preset: 'iso', label: 'Isometric' },
  { preset: 'z', label: 'Top' },
  { preset: 'y', label: 'Front' },
  { preset: 'x', label: 'Right' },
];

const SHORTCUTS: readonly [string, string][] = [
  ['G', 'Generate full detail'],
  ['1, 2, 3', 'Cut open, whole part, X-ray'],
  ['4', 'Compare lattices'],
  ['H', 'Reset the camera'],
  ['Ctrl or ⌘ Z', 'Undo, with Shift to redo'],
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
        OpenLattice3D
        <span className="visually-hidden"> menu</span>
        <ChevronDownIcon size={13} />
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
  const undoSelection = useStore((s) => s.undoSelection);
  const redoSelection = useStore((s) => s.redoSelection);
  const canUndo = useStore((s) => s.selectionUndo.length > 0);
  const canRedo = useStore((s) => s.selectionRedo.length > 0);
  const { saveProject } = useResultExport();
  const run = (action: () => void) => () => { action(); close(); };

  return (
    <>
      <MenuGroup>
        <button type="button" onClick={run(intake.pickModel)}>Open a part…</button>
        <button type="button" onClick={run(intake.pickProject)}>Open a project…</button>
        {hasPart && <button type="button" onClick={run(saveProject)}>Save the project</button>}
        {hasPart && <ConfirmButton action="Start over" className="" onConfirm={run(intake.startOver)} />}
      </MenuGroup>
      {hasPart && (
        <>
          <MenuGroup title="Sample parts"><SampleParts onPick={close} /></MenuGroup>
          <MenuGroup>
            <button type="button" disabled={!canUndo} onClick={undoSelection}>Undo</button>
            <button type="button" disabled={!canRedo} onClick={redoSelection}>Redo</button>
          </MenuGroup>
          <MenuGroup title="Camera"><CameraItems close={close} /></MenuGroup>
          <MenuGroup title="Stage"><StageItems /></MenuGroup>
        </>
      )}
      <MenuGroup title="Shortcuts">
        <dl className="shortcuts">
          {SHORTCUTS.map(([keys, action]) => <div key={keys}><dt>{keys}</dt><dd>{action}</dd></div>)}
        </dl>
      </MenuGroup>
      <MenuGroup><AnalyticsConsent /></MenuGroup>
      <MenuGroup>
        <button type="button" onClick={run(onShowLog)}>Run log</button>
        <a href="https://form.esauengineering.com/feedback-openlattice3d" target="_blank" rel="noreferrer">Send feedback</a>
        <a href="https://github.com/esaueng/OpenLattice3D" target="_blank" rel="noreferrer">Source on GitHub</a>
        <a href="/licenses.txt" target="_blank" rel="noreferrer">Licenses</a>
        <a href="https://ko-fi.com/esau" target="_blank" rel="noreferrer">Buy me a coffee</a>
      </MenuGroup>
    </>
  );
}

function MenuGroup({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="menu-group">
      {title && <h2>{title}</h2>}
      {children}
    </div>
  );
}

function CameraItems({ close }: { close: () => void }) {
  const requestCameraView = useStore((s) => s.requestCameraView);
  return (
    <div className="menu-grid">
      {CAMERA_VIEWS.map(({ preset, label }) => (
        <button key={preset} type="button" className="button" onClick={() => { requestCameraView(preset); close(); }}>{label}</button>
      ))}
    </div>
  );
}

function StageItems() {
  const showGrid = useStore((s) => s.showBuildPlateGrid);
  const setShowGrid = useStore((s) => s.setShowBuildPlateGrid);
  const background = useStore((s) => s.viewerBackground);
  const setBackground = useStore((s) => s.setViewerBackground);
  return (
    <>
      <label className="check-field">
        <input type="checkbox" checked={showGrid} onChange={(event) => setShowGrid(event.target.checked)} />
        Grid under the part
      </label>
      <label className="field">
        Backdrop
        <input type="color" value={background} onChange={(event) => setBackground(event.target.value)} />
      </label>
    </>
  );
}
