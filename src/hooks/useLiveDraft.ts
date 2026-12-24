import { useEffect } from 'react';
import { useDraft } from '../store/useDraft';
import { useStore } from '../store/useStore';
import { modelKeyFor, shapeKeyFor } from '../store/shape-key';
import { selectGenerationInputs } from '../store/useResultStaleness';
import { modelExtents } from '../utils/model-summary';
import { gridForResolution } from '../utils/preflight';
import { draftJob } from './draft-job';
import { draftRange, noFinerThan } from './draft-plan';
import { DraftRunner } from './draft-runner';
import type { GenerationEngine } from './generation-engine';
import { meshFinisher, type MeshTopology } from './mesh-finisher';
import { rememberSmoothNormals } from './smooth-normals';

/** Keeps a draft of the current settings up to date whenever no full run needs the worker. */
export function useLiveDraft(engine: GenerationEngine): void {
  useEffect(() => {
    const runner = new DraftRunner({
      lease: () => engine.lease(),
      now: () => performance.now(),
      schedule: (task, delayMs) => setTimeout(task, delayMs),
      unschedule: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      onPending: (pendingKey) => useDraft.setState({ pendingKey }),
      onProblem: (job, reason) => useDraft.setState({ problem: { key: job.key, reason } }),
      onDraft: (job, result, resolution) => {
        const report = (topology: MeshTopology) => {
          const { draft } = useDraft.getState();
          if (draft?.key === job.key && draft.resolution === resolution) useDraft.setState({ draft: { ...draft, topology } });
        };
        meshFinisher.finish(result.positions, result.triCount, { when: 'when-idle', report }).then(
          ({ positions, vertexNormals, volumeMm3 }) => {
            if (modelKeyFor(useStore.getState()) !== job.modelKey) return;
            const mesh = { positions, normals: result.normals, triCount: result.triCount };
            rememberSmoothNormals(mesh, vertexNormals);
            useDraft.setState({
              problem: null,
              draft: { key: job.key, modelKey: job.modelKey, mesh, volumeMm3, resolution, finest: job.range.max, topology: null },
            });
          },
          () => useDraft.setState({ problem: { key: job.key, reason: 'failed' } }),
        );
      },
    });

    let seen: readonly unknown[] = [];
    const follow = () => {
      const state = useStore.getState();
      // The store also changes with every progress step and log line.
      const relevant = [
        state.params, state.generationSeed, state.originalMesh, state.sampleShape, state.sphereRadius,
        state.keepOutTris, state.keepInTris, state.generating, state.comparing, state.selectionStrokeStart, state.resultSnapshot,
      ];
      if (relevant.every((value, index) => value === seen[index]) && seen.length > 0) return;
      seen = relevant;

      const inputs = selectGenerationInputs(state);
      const modelKey = modelKeyFor(inputs);
      const { draft } = useDraft.getState();
      if (draft && draft.modelKey !== modelKey) useDraft.setState({ draft: null, problem: null });
      if (!modelKey || state.generating || state.comparing) {
        useDraft.setState({ pendingKey: null });
        runner.want(null);
        return;
      }
      // The stroke's end brings its own change.
      if (state.selectionStrokeStart) return;

      const key = shapeKeyFor(inputs);
      if (state.resultSnapshot?.shapeKey === key) {
        useDraft.setState({ pendingKey: null });
        runner.want(null);
        return;
      }
      const possible = draftRange(inputs.params, modelExtents(state.meshInfo, state.sampleShape, state.sphereRadius));
      if (!possible) {
        runner.want(null);
        useDraft.setState({ pendingKey: null, problem: { key, reason: 'too-fine' } });
        return;
      }
      const range = noFinerThan(possible, gridForResolution(inputs.params.exportResolution));
      if (draft?.key === key && draft.finest === range.max && runner.idle) return;
      runner.want(draftJob(inputs, key, modelKey, range));
    };
    follow();
    const unsubscribe = useStore.subscribe(follow);
    return () => {
      unsubscribe();
      runner.dispose();
    };
  }, [engine]);
}
