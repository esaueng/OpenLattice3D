// Keeps a draft of the current settings in `useDraft`, whenever no full run
// needs the worker.
import { useDraft } from '../store/useDraft';
import { useStore } from '../store/useStore';
import { modelKeyFor, shapeKeyFor } from '../store/shape-key';
import { selectGenerationInputs } from '../store/useResultStaleness';
import { modelExtents } from '../utils/model-summary';
import { gridForResolution } from '../utils/preflight';
import { draftJob } from './draft-job';
import { noFinerThan, planDraft } from './draft-plan';
import { DraftRunner } from './draft-runner';
import type { GenerationWorkerLike } from './generation-worker-controller';
import type { MeshFinisher, MeshTopology } from './mesh-finisher';
import { rememberSmoothNormals } from './smooth-normals';

/** Follows the store until the returned function is called. */
export function startLiveDrafts(lease: () => GenerationWorkerLike, finisher: Pick<MeshFinisher, 'finish'>): () => void {
  /** The shape the settings ask for now. */
  let wantedKey: string | null = null;
  const runner = new DraftRunner({
    lease,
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
      finisher.finish(result.positions, result.triCount, { when: 'when-idle', report }).then(
        ({ positions, vertexNormals, volumeMm3 }) => {
          if (modelKeyFor(useStore.getState()) !== job.modelKey) return;
          const mesh = { positions, normals: result.normals, triCount: result.triCount };
          rememberSmoothNormals(mesh, vertexNormals);
          useDraft.setState(({ problem }) => ({
            // The settings may have moved on to a shape that has a problem of its own.
            problem: problem?.key === job.key ? null : problem,
            draft: {
              key: job.key,
              modelKey: job.modelKey,
              mesh,
              volumeMm3,
              resolution,
              finest: job.range.max,
              keepsThinFeatures: job.keepsThinFeatures,
              topology: null,
            },
          }));
        },
        () => { if (wantedKey === job.key) useDraft.setState({ problem: { key: job.key, reason: 'failed' } }); },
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
      wantedKey = null;
      useDraft.setState({ pendingKey: null });
      runner.want(null);
      return;
    }
    // The stroke's end brings its own change.
    if (state.selectionStrokeStart) return;

    const key = shapeKeyFor(inputs);
    wantedKey = key;
    if (state.resultSnapshot?.shapeKey === key) {
      useDraft.setState({ pendingKey: null });
      runner.want(null);
      return;
    }
    const plan = planDraft(inputs.params, modelExtents(state.meshInfo, state.sampleShape, state.sphereRadius));
    if (!plan) {
      runner.want(null);
      useDraft.setState({ pendingKey: null, problem: { key, reason: 'too-fine' } });
      return;
    }
    const range = noFinerThan(plan.range, gridForResolution(inputs.params.exportResolution));
    if (draft?.key === key && draft.finest === range.max && runner.idle) return;
    runner.want(draftJob(inputs, key, modelKey, { ...plan, range }));
  };
  follow();
  const unsubscribe = useStore.subscribe(follow);
  return () => {
    unsubscribe();
    runner.dispose();
  };
}
