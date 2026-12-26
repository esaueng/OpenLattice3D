// The part cut open in all twelve lattices, side by side.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { trackDiagnostic } from '../../analytics';
import { useCompareTiles, type CompareTile } from '../../hooks/useCompareTiles';
import { useStageBackground } from '../../hooks/useStageBackground';
import type { GenerationEngine } from '../../hooks/generation-engine';
import type { DisplayMesh } from '../../hooks/smooth-normals';
import { useStore } from '../../store/useStore';
import type { LatticeType } from '../../types/project';
import { useSolidVolume } from '../../hooks/useSolidVolume';
import { partMass, quantityText } from '../../utils/material';
import { latticeName } from '../lattice-catalog';
import { sampleMesh } from './display-geometry';
import { outlinePoints } from './stage-camera';
import { TileRenderer } from './tile-renderer';

export function CompareGrid({ engine }: { engine: GenerationEngine }) {
  const tiles = useCompareTiles(engine);
  const { originalMesh, sampleShape, sphereRadius, clipPlane, selected, setLatticeType } = useStore(useShallow((s) => ({
    originalMesh: s.originalMesh,
    sampleShape: s.sampleShape,
    sphereRadius: s.sphereRadius,
    clipPlane: s.clipPlane,
    selected: s.params.latticeType,
    setLatticeType: s.setLatticeType,
  })));
  const background = useStageBackground();
  const solidVolume = useSolidVolume();
  const solid = useMemo(
    () => originalMesh ?? (sampleShape ? sampleMesh(sampleShape, sphereRadius) : null),
    [originalMesh, sampleShape, sphereRadius],
  );
  const outline = useMemo(() => (solid ? outlinePoints(solid.positions) : []), [solid]);
  const canvases = useRef(new Map<LatticeType, HTMLCanvasElement>());
  const renderer = useRef<TileRenderer | null>(null);
  const [failed, setFailed] = useState(false);
  const [size, setSize] = useState(0);
  const grid = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    renderer.current?.dispose();
    renderer.current = null;
  }, []);

  useEffect(() => {
    const element = grid.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setSize(Math.round(element.clientWidth) * 10_000 + Math.round(element.clientHeight)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Drawn after layout, once per frame at most; a moving cut redraws all twelve.
  useEffect(() => {
    if (!solid || failed) return;
    const frame = requestAnimationFrame(() => {
      try {
        const draw = renderer.current ??= new TileRenderer();
        const meshes = new Set<DisplayMesh>([solid]);
        for (const { type, result } of tiles) {
          const canvas = canvases.current.get(type);
          if (result?.mesh) meshes.add(result.mesh);
          if (canvas) draw.draw(canvas, { mesh: result?.mesh ?? null, solid, outline, clip: clipPlane, background });
        }
        draw.keep(meshes);
      } catch {
        trackDiagnostic('error_render');
        setFailed(true);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [background, clipPlane, failed, outline, size, solid, tiles]);

  const ready = tiles.filter((tile) => tile.current).length;
  return (
    <div className="compare" ref={grid}>
      <p className="visually-hidden" role="status">
        {ready === tiles.length ? 'All previews ready' : `${ready} of ${tiles.length} previews ready`}
      </p>
      {failed && <p className="stage-message" role="alert">The pictures could not be drawn. The numbers still hold.</p>}
      <div className="compare-grid" role="group" aria-label="Lattices on this part">
        {tiles.map((tile) => (
          <button
            key={tile.type}
            type="button"
            className={`compare-tile${tile.current ? '' : ' is-waiting'}`}
            aria-pressed={tile.type === selected}
            onClick={() => setLatticeType(tile.type)}
          >
            <canvas
              aria-hidden="true"
              ref={(element) => {
                if (element) canvases.current.set(tile.type, element);
                else canvases.current.delete(tile.type);
              }}
            />
            <span className="compare-name">{latticeName(tile.type)}</span>
            <TileFacts tile={tile} solidVolume={solidVolume} />
          </button>
        ))}
      </div>
    </div>
  );
}

function TileFacts({ tile, solidVolume }: { tile: CompareTile; solidVolume: number | null }) {
  const { result, current, params } = tile;
  if (!result || !current) return <span className="compare-facts">Drafting…</span>;
  if (!result.mesh) return <span className="compare-facts">{result.problem}</span>;
  const filled = solidVolume ? `, ${Math.round((result.volumeMm3 / solidVolume) * 100)}% filled` : '';
  const voids = result.topology?.voids ?? 0;
  return (
    <span className="compare-facts">
      ≈ {quantityText(partMass(result.volumeMm3, params))}{filled}
      {voids > 0 && <span className="compare-voids">{voids.toLocaleString()} sealed {voids === 1 ? 'void' : 'voids'}</span>}
    </span>
  );
}
