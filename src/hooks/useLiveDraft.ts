import { useEffect } from 'react';
import type { GenerationEngine } from './generation-engine';
import { startLiveDrafts } from './live-drafts';
import { meshFinisher } from './mesh-finisher';

/** Keeps a draft of the current settings up to date; see live-drafts.ts. */
export function useLiveDraft(engine: GenerationEngine): void {
  useEffect(() => startLiveDrafts(() => engine.lease(), meshFinisher), [engine]);
}
