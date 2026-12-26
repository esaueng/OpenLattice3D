// The small buttons in the stage's corner: step back, step forward, reframe, light or dark.
import type { ReactNode } from 'react';
import { useStore } from '../../store/useStore';
import { toggleTheme, useTheme } from '../../store/useTheme';
import { FrameIcon, MoonIcon, RedoIcon, SunIcon, UndoIcon } from '../icons';

export function StageTools({ hasPart }: { hasPart: boolean }) {
  return (
    <div className="stage-tools" role="group" aria-label="Tools">
      {hasPart && <PartTools />}
      <ThemeToggle />
    </div>
  );
}

function PartTools() {
  const undo = useStore((s) => s.undoSelection);
  const redo = useStore((s) => s.redoSelection);
  const canUndo = useStore((s) => s.selectionUndo.length > 0);
  const canRedo = useStore((s) => s.selectionRedo.length > 0);
  const comparing = useStore((s) => s.comparing);
  const resetViewport = useStore((s) => s.resetViewport);
  return (
    <>
      <Tool label="Undo" hint="Ctrl or ⌘ Z" disabled={!canUndo} onClick={undo}><UndoIcon size={17} /></Tool>
      <Tool label="Redo" hint="Ctrl or ⌘ Shift Z" disabled={!canRedo} onClick={redo}><RedoIcon size={17} /></Tool>
      {!comparing && <Tool label="Reset the camera" hint="H" onClick={resetViewport}><FrameIcon size={17} /></Tool>}
    </>
  );
}

function ThemeToggle() {
  const dark = useTheme((s) => s.theme === 'dark');
  return (
    <Tool label={dark ? 'Switch to light mode' : 'Switch to dark mode'} onClick={toggleTheme}>
      {dark ? <SunIcon size={17} /> : <MoonIcon size={17} />}
    </Tool>
  );
}

function Tool({ label, hint, disabled, onClick, children }: {
  label: string;
  /** Its keyboard shortcut. */
  hint?: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="icon-button" aria-label={label} title={hint ? `${label} (${hint})` : label} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}
