import type { TriangleMesh } from '../geometry/stl-parser';
import type { GenerationInputs } from '../store/generation-snapshot';
import { shapeParams } from '../store/shape-key';
import { createBackendGeometryBuffers, type BackendGeometryBuffers } from '../utils/browser-features';
import { meshKeyFor } from '../utils/mesh-key';
import type { WorkerMessage } from '../workers/lattice-worker';
import type { DraftPlan } from './draft-plan';
import type { DraftJob } from './draft-runner';

/** Shared memory can serve every draft of a mesh; otherwise each run takes its own copy. */
const sharedBuffers = new WeakMap<TriangleMesh, BackendGeometryBuffers>();

function buffersFor(mesh: TriangleMesh): BackendGeometryBuffers {
  const known = sharedBuffers.get(mesh);
  if (known) return known;
  const buffers = createBackendGeometryBuffers(mesh.positions, mesh.normals, mesh.triCount);
  if (buffers.kind === 'shared') sharedBuffers.set(mesh, buffers);
  return buffers;
}

/** A coarse run of these inputs; also used for the comparison's tiles. */
export function draftJob(inputs: GenerationInputs, key: string, modelKey: string, plan: DraftPlan): DraftJob {
  const { originalMesh, keepOutTris, keepInTris } = inputs;
  const { params, range, keepsThinFeatures } = plan;
  return {
    key,
    modelKey,
    costKey: `${modelKey}|${params.latticeType}|${params.surfaceOnly}|${params.noShell}|${params.thinSectionFilter > 0}`,
    range,
    keepsThinFeatures,
    message: (resolution) => {
      const message: WorkerMessage = {
        type: 'generate',
        persistent: true,
        params: shapeParams(params, { keepOut: keepOutTris.size > 0, keepIn: keepInTris.size > 0 }),
        generationSeed: inputs.generationSeed,
        sphereMode: inputs.sphereMode,
        sphereRadius: inputs.sphereRadius,
        sampleShape: inputs.sampleShape,
        resolution,
        keepOutTris: Array.from(keepOutTris),
        keepInTris: Array.from(keepInTris),
      };
      if (!originalMesh) return { message, transfer: [] };
      const buffers = buffersFor(originalMesh);
      message.meshPositions = buffers.positions;
      message.meshNormals = buffers.normals;
      message.meshTriCount = buffers.triCount;
      message.meshKey = meshKeyFor(originalMesh);
      message.meshBufferKind = buffers.kind;
      return {
        message,
        transfer: buffers.kind === 'shared' ? [] : [buffers.positions.buffer, buffers.normals.buffer],
      };
    },
  };
}
