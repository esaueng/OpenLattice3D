// Runs expensive mesh validation after generation has already returned geometry.
// The pipeline itself lives in validation-core.ts so it can be tested without a Worker.
import { failureCause } from '../utils/failure-cause';
import {
  validateGeneratedResult,
  type ValidationWorkerMessage,
  type ValidationWorkerResponse,
} from './validation-core';
import { compileKernel, LatticeKernel } from './kernel/kernel';

export type { ValidationWorkerMessage, ValidationWorkerResponse } from './validation-core';

let lastProgressPost = 0;
function reportValidationProgress(fraction: number) {
  const now = performance.now();
  if (fraction < 1 && now - lastProgressPost < 120) return;
  lastProgressPost = now;
  postMessage({ type: 'progress', progress: fraction } as ValidationWorkerResponse);
}

function validateWithKernel(msg: ValidationWorkerMessage, module: WebAssembly.Module) {
  try {
    return validateGeneratedResult(msg, reportValidationProgress, new LatticeKernel(module));
  } catch {
    // Out of its memory, for example. The measurements do not depend on it.
    return validateGeneratedResult(msg, reportValidationProgress);
  }
}

self.onmessage = async (event: MessageEvent<ValidationWorkerMessage>) => {
  const msg = event.data;
  if (msg.type !== 'validate') return;

  try {
    postMessage({ type: 'progress', message: 'Validation running...' } as ValidationWorkerResponse);
    const module = await compileKernel();
    const validation = module
      ? validateWithKernel(msg, module)
      : validateGeneratedResult(msg, reportValidationProgress);
    postMessage({ type: 'result', validation } as ValidationWorkerResponse);
  } catch (err: unknown) {
    const message = err instanceof Error && err.message.trim() ? err.message : 'Unknown validation error';
    postMessage({ type: 'error', message, diagnostic: failureCause(err) } as ValidationWorkerResponse);
  }
};
