import { useEffect } from 'react';
import { showView } from '../components/stage/show-view';
import { canSelectView, useStore, type ViewMode } from '../store/useStore';
import type { LatticeGenerationControls } from './useLatticeGeneration';

const VIEW_HOTKEYS: Record<string, ViewMode | 'compare'> = {
  '1': 'cross_section',
  '2': 'lattice',
  '3': 'xray',
  '4': 'compare',
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  // A slider takes arrows, Home and End, none of which are shortcuts here.
  if (target instanceof HTMLInputElement) return target.type !== 'range';
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

export function useWorkspaceHotkeys({ startGeneration, canGenerate }: LatticeGenerationControls) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (isEditableTarget(event.target)) return;

      const key = event.key.toLowerCase();
      const store = useStore.getState();

      if ((event.metaKey || event.ctrlKey) && !event.altKey && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          store.redoSelection();
          store.addLog('Redone');
        } else {
          store.undoSelection();
          store.addLog('Undone');
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (key === 'h') {
        event.preventDefault();
        store.resetViewport();
        store.addLog('Viewport reset (H)');
        return;
      }

      if (key === 'g') {
        if (!canGenerate()) return;
        event.preventDefault();
        startGeneration();
        return;
      }

      const view = VIEW_HOTKEYS[key];
      if (!view || !canSelectView(store)) return;
      event.preventDefault();
      showView(view);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [canGenerate, startGeneration]);
}
