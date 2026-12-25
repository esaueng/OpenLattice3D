import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { MarchingCubesResult } from '../geometry/marching-cubes';
import type { ValidationResult } from '../types/project';
import { useDraft, type Draft, type DraftProblem } from '../store/useDraft';
import { useStore } from '../store/useStore';
import { modelKeyFor, shapeKeyFor } from '../store/shape-key';
import { selectGenerationInputs } from '../store/useResultStaleness';

export type StageMesh =
  /** A finished mesh. `matches` when it still has the shape the settings ask for. */
  | { kind: 'result'; mesh: MarchingCubesResult; validation: ValidationResult | null; pinned: boolean; matches: boolean }
  | { kind: 'draft'; mesh: MarchingCubesResult; draft: Draft; matches: boolean }
  /** No lattice to show yet, or none that can be drafted. */
  | { kind: 'solid' };

export interface StageState {
  /** Null without a part. */
  shown: StageMesh | null;
  /** A draft of the current settings is being made. */
  drafting: boolean;
  /** Why the current settings have no draft, unless what is shown has their shape anyway. */
  problem: DraftProblem | null;
}

/** Which mesh the stage shows: the pinned run, else a mesh of the current shape, else the nearest older one. */
export function useStageMesh(): StageState {
  const slice = useStore(useShallow((s) => ({
    params: s.params,
    generationSeed: s.generationSeed,
    originalMesh: s.originalMesh,
    meshFileName: s.meshFileName,
    sampleShape: s.sampleShape,
    sphereMode: s.sphereMode,
    sphereRadius: s.sphereRadius,
    keepOutTris: s.keepOutTris,
    keepInTris: s.keepInTris,
  })));
  const { resultMesh, resultSnapshot, validation, pinnedRun, showPinnedRun } = useStore(useShallow((s) => ({
    resultMesh: s.resultMesh,
    resultSnapshot: s.resultSnapshot,
    validation: s.validation,
    pinnedRun: s.pinnedRun,
    showPinnedRun: s.showPinnedRun,
  })));
  const { draft, pendingKey, problem } = useDraft();

  return useMemo(() => {
    const inputs = selectGenerationInputs(slice);
    const modelKey = modelKeyFor(inputs);
    if (!modelKey) return { shown: null, drafting: false, problem: null };
    const key = shapeKeyFor(inputs);
    const drafting = pendingKey !== null;
    const usable = draft?.modelKey === modelKey ? draft : null;
    const failed = problem?.key === key ? problem.reason : null;
    const result: StageMesh | null = resultMesh && {
      kind: 'result',
      mesh: resultMesh,
      validation,
      pinned: false,
      matches: !resultSnapshot || resultSnapshot.shapeKey === key,
    };

    let shown: StageMesh;
    if (showPinnedRun && pinnedRun) {
      shown = { kind: 'result', mesh: pinnedRun.resultMesh, validation: pinnedRun.validation, pinned: true, matches: true };
    } else if (result && result.kind === 'result' && result.matches) {
      shown = result;
    } else if (usable && !failed) {
      shown = { kind: 'draft', mesh: usable.mesh, draft: usable, matches: usable.key === key };
    } else {
      shown = result ?? { kind: 'solid' };
    }
    return { shown, drafting, problem: shown.kind === 'result' && shown.matches ? null : failed };
  }, [draft, pendingKey, pinnedRun, problem, resultMesh, resultSnapshot, showPinnedRun, slice, validation]);
}
