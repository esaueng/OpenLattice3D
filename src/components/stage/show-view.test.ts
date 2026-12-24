import { beforeEach, describe, expect, it } from 'vitest';
import { useStore } from '../../store/useStore';
import { showView } from './show-view';

beforeEach(() => {
  useStore.getState().resetProject();
  useStore.getState().setSampleShape('cube');
});

describe('choosing a view', () => {
  it('ends marking and the comparison', () => {
    useStore.getState().setSelectionMode('keep_in');
    showView('compare');
    expect(useStore.getState()).toMatchObject({ comparing: true, selectionMode: 'none', viewMode: 'cross_section' });
    showView('xray');
    expect(useStore.getState()).toMatchObject({ comparing: false, viewMode: 'xray' });
  });

  it('gives way to marking faces and placing holes, which need the part on the stage', () => {
    showView('compare');
    useStore.getState().setSelectionMode('place_hole');
    expect(useStore.getState()).toMatchObject({ comparing: false, selectionMode: 'place_hole' });
    showView('compare');
    useStore.getState().setSelectionMode('none');
    expect(useStore.getState().comparing).toBe(true);
  });

  it('does not open the comparison while a run needs the worker', () => {
    useStore.getState().setGenerating(true);
    useStore.getState().setSelectionMode('keep_in');
    showView('compare');
    expect(useStore.getState()).toMatchObject({ comparing: false, selectionMode: 'keep_in' });
    showView('lattice');
    expect(useStore.getState().viewMode).toBe('lattice');
  });
});
