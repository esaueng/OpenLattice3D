// The live draft: a coarse mesh of the current settings, shown until a full
// result for the same shape exists. Never exported, validated or persisted.
import { create } from 'zustand';
import type { MarchingCubesResult } from '../geometry/marching-cubes';
import type { MeshTopology } from '../hooks/mesh-finisher';

export interface Draft {
  /** The shape it was made from; see shape-key.ts. */
  key: string;
  modelKey: string;
  mesh: MarchingCubesResult;
  volumeMm3: number;
  resolution: number;
  /** The finest a draft could be at the detail chosen then. */
  finest: number;
  /** Still shows thin features that a full run will remove. */
  keepsThinFeatures: boolean;
  /** Arrives a moment later, once the settings rest. */
  topology: MeshTopology | null;
}

export type DraftProblem = 'too-fine' | 'too-slow' | 'empty' | 'failed';

interface DraftState {
  draft: Draft | null;
  /** The shape being worked on, or null when nothing is. */
  pendingKey: string | null;
  /** Why the shape named `key` has no draft. */
  problem: { key: string; reason: DraftProblem } | null;
}

export const useDraft = create<DraftState>(() => ({ draft: null, pendingKey: null, problem: null }));
