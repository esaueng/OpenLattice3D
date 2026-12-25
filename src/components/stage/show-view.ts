import { useStore, type ViewMode } from '../../store/useStore';

/** One choice of what the stage shows. Picking a view also ends marking and comparing. */
export function showView(mode: ViewMode | 'compare'): void {
  const store = useStore.getState();
  if (mode === 'compare' && store.generating) return;
  store.setSelectionMode('none');
  store.setComparing(mode === 'compare');
  if (mode !== 'compare') store.setViewMode(mode);
}
