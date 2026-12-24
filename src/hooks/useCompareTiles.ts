import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { trackFailureCause } from '../analytics';
import { LATTICES } from '../components/lattice-catalog';
import type { MarchingCubesResult } from '../geometry/marching-cubes';
import { isPerforatedBand } from '../geometry/perforation';
import { modelKeyFor, shapeKeyFor } from '../store/shape-key';
import { switchLatticeType, useStore } from '../store/useStore';
import type { LatticeParams, LatticeType } from '../types/project';
import { modelExtents } from '../utils/model-summary';
import { draftJob } from './draft-job';
import { clampToRange, draftRange } from './draft-plan';
import type { GenerationEngine } from './generation-engine';
import { GenerationWorkerController, type GenerationResultResponse } from './generation-worker-controller';
import { meshFinisher, type MeshTopology } from './mesh-finisher';
import { rememberSmoothNormals } from './smooth-normals';

/** Tiles are about 200 px wide; a finer mesh would not show. */
const TILE_RESOLUTION = 84;
const START_DELAY_MS = 120;
const GIVE_UP_MS = 15_000;

interface TileResult {
  key: string;
  mesh: MarchingCubesResult | null;
  volumeMm3: number;
  topology: MeshTopology | null;
  problem: string | null;
}

export interface CompareTile {
  type: LatticeType;
  params: LatticeParams;
  /** The last mesh made for this lattice; `current` once it has today's settings. */
  result: TileResult | null;
  current: boolean;
}

/** The part in every lattice, with the settings each would have if it were chosen. */
export function useCompareTiles(engine: GenerationEngine): CompareTile[] {
  const inputs = useStore(useShallow((s) => ({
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
  const polygonOverrideBackup = useStore((s) => s.polygonOverrideBackup);
  const meshInfo = useStore((s) => s.meshInfo);
  const [results, setResults] = useState<Partial<Record<LatticeType, TileResult>>>({});
  const latest = useRef(results);

  const wanted = useMemo(() => LATTICES.map(({ id }) => {
    const { params } = switchLatticeType({ params: inputs.params, polygonOverrideBackup }, id);
    return { type: id, params, key: shapeKeyFor({ ...inputs, params }) };
  }), [inputs, polygonOverrideBackup]);

  useEffect(() => {
    const modelKey = modelKeyFor(inputs);
    if (!modelKey) return;
    const extents = modelExtents(meshInfo, inputs.sampleShape, inputs.sphereRadius);
    const controller = new GenerationWorkerController();
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const store = (type: LatticeType, result: TileResult) => {
      latest.current = { ...latest.current, [type]: result };
      setResults(latest.current);
    };
    // The chosen lattice first; perforated bands on imported parts take the longest.
    const chosen = inputs.params.latticeType;
    const rank = (tile: (typeof wanted)[number]) => (
      tile.type === chosen ? 0 : isPerforatedBand(tile.params) && inputs.originalMesh ? 2 : 1
    );
    const queue = wanted
      .filter(({ type, key }) => latest.current[type]?.key !== key)
      .sort((a, b) => rank(a) - rank(b));

    const next = () => {
      const tile = queue.shift();
      if (!tile || !live) return;
      const { type, key, params } = tile;
      const fail = (problem: string) => {
        clearTimeout(timer);
        controller.dispose();
        store(type, { key, mesh: null, volumeMm3: 0, topology: null, problem });
        next();
      };
      const range = draftRange(params, extents);
      if (!range) {
        fail('Walls too thin to preview');
        return;
      }
      const finish = async ({ positions, normals, triCount }: GenerationResultResponse) => {
        clearTimeout(timer);
        if (triCount === 0) {
          fail('Nothing left at these settings');
          return;
        }
        const report = (topology: MeshTopology) => {
          const current = latest.current[type];
          if (live && current?.key === key) store(type, { ...current, topology });
        };
        const finished = await meshFinisher.finish(positions, triCount, { when: 'now', report }).catch(() => null);
        if (!live) return;
        if (!finished) {
          fail('No preview');
          return;
        }
        const mesh = { positions: finished.positions, normals, triCount };
        rememberSmoothNormals(mesh, finished.vertexNormals);
        store(type, { key, mesh, volumeMm3: finished.volumeMm3, topology: null, problem: null });
        next();
      };
      try {
        const { message, transfer } = draftJob({ ...inputs, params }, key, modelKey, range)
          .message(clampToRange(TILE_RESOLUTION, range));
        controller.start(engine.lease(), {
          onProgress: () => undefined,
          onResult: (result) => void finish(result),
          onFailure: (_message, cause) => {
            trackFailureCause(cause);
            fail('No preview');
          },
        });
        timer = setTimeout(() => fail('Too slow to preview'), GIVE_UP_MS);
        controller.post(message, transfer);
      } catch {
        fail('No preview');
      }
    };
    timer = setTimeout(next, START_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      controller.dispose();
    };
  }, [engine, inputs, meshInfo, wanted]);

  return useMemo(() => wanted.map(({ type, params, key }) => {
    const result = results[type] ?? null;
    return { type, params, result, current: result?.key === key };
  }), [results, wanted]);
}
