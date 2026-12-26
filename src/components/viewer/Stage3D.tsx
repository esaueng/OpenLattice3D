// The stage: the part drawn in 3D, the handle on its cut, and keyboard control of the camera.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Canvas, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { useShallow } from 'zustand/react/shallow';
import { watchContextLoss } from '../../analytics';
import { useStageBackground } from '../../hooks/useStageBackground';
import { useStageMesh } from '../../hooks/useStageMesh';
import { useDraft } from '../../store/useDraft';
import { useStore } from '../../store/useStore';
import { isDarkColor } from '../../utils/viewer-color';
import { BuildPlateGrid } from './BuildPlateGrid';
import { buildPlateGridSpec, formatGridSpacing } from './build-plate-grid';
import { cutPlane } from './cut-material';
import { CutHandle, CutHandleTracker, type CutTrack } from './CutHandle';
import { meshBounds, sampleMesh, useRetainedMeshes } from './display-geometry';
import { keyboardOrbit } from './keyboard-orbit';
import { outlinePoints, STAGE_FOV_DEG } from './stage-camera';
import { StageCamera, type CameraApi } from './StageCamera';
import { EscapeHolePreview, PaintView, PartView, ThinFeatureMarkers } from './StageParts';

export function Stage3D() {
  const {
    originalMesh, sampleShape, sphereRadius, viewMode, clipPlane, keepOutTris, keepInTris, selectionMode, brushRadius,
    paintTriangles, beginSelectionStroke, endSelectionStroke, params, showThinFeatures,
    resultMesh, pinnedRun, showBuildPlateGrid,
  } = useStore(useShallow((s) => ({
    originalMesh: s.originalMesh,
    sampleShape: s.sampleShape,
    sphereRadius: s.sphereRadius,
    viewMode: s.viewMode,
    clipPlane: s.clipPlane,
    keepOutTris: s.keepOutTris,
    keepInTris: s.keepInTris,
    selectionMode: s.selectionMode,
    brushRadius: s.brushRadius,
    paintTriangles: s.paintTriangles,
    beginSelectionStroke: s.beginSelectionStroke,
    endSelectionStroke: s.endSelectionStroke,
    params: s.params,
    showThinFeatures: s.showThinFeatures,
    resultMesh: s.resultMesh,
    pinnedRun: s.pinnedRun,
    showBuildPlateGrid: s.showBuildPlateGrid,
  })));
  const draftMesh = useDraft((s) => s.draft?.mesh);
  const { shown } = useStageMesh();
  const background = useStageBackground();
  const backdrop = isDarkColor(background) ? 'dark' : 'light';

  const solid = useMemo(
    () => originalMesh ?? (sampleShape ? sampleMesh(sampleShape, sphereRadius) : null),
    [originalMesh, sampleShape, sphereRadius],
  );
  const bounds = useMemo(() => (solid ? meshBounds(solid) : new THREE.Box3()), [solid]);
  const outline = useMemo(() => (solid ? outlinePoints(solid.positions) : []), [solid]);
  const radius = Math.max(bounds.isEmpty() ? 25 : bounds.getSize(new THREE.Vector3()).length() / 2, 1e-3);
  const plane = useMemo(() => cutPlane(clipPlane, bounds), [bounds, clipPlane]);
  const gridSpec = useMemo(() => (
    showBuildPlateGrid && !bounds.isEmpty()
      ? buildPlateGridSpec({ min: bounds.min.toArray(), max: bounds.max.toArray() })
      : null
  ), [bounds, showBuildPlateGrid]);

  // Brushes and hole clicks work on the part itself, so it takes the stage meanwhile.
  const marking = selectionMode !== 'none';
  const lattice = !marking && shown && shown.kind !== 'solid' ? shown.mesh : null;
  const thinPoints = showThinFeatures && shown?.kind === 'result' ? shown.validation?.minThickness.thinPoints ?? [] : [];
  const cutting = viewMode === 'cross_section' && !marking;

  const [painting, setPainting] = useState(false);
  const [draggingCut, setDraggingCut] = useState(false);
  const handle = useRef<HTMLDivElement>(null);
  const track = useRef<CutTrack>({ x: 1, y: 0 });
  const cameraApi = useRef<CameraApi | null>(null);
  const setCameraApi = useCallback((api: CameraApi) => { cameraApi.current = api; }, []);

  const placeHole = useCallback((point: [number, number, number]) => {
    const state = useStore.getState();
    state.updateParams({
      escapeHolePlacement: 'manual',
      escapeHoleManualCenters: [...state.params.escapeHoleManualCenters, ...point.map((v) => Math.round(v * 100) / 100)],
    });
  }, []);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const api = cameraApi.current;
    if (!api || event.metaKey || event.ctrlKey || event.altKey) return;
    const next = keyboardOrbit(event.key, event.shiftKey, api.pose());
    if (!next) return;
    event.preventDefault();
    api.move(next);
  }, []);

  if (!solid) return null;
  return (
    <>
      <div
        className={`stage-canvas${marking ? ' is-marking' : ''}`}
        role="application"
        aria-label="3D view of the part. Arrow keys orbit, plus and minus zoom, Shift with arrow keys pans."
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        <Canvas
          flat
          frameloop="demand"
          dpr={[1, 2]}
          camera={{ fov: STAGE_FOV_DEG, near: 0.1, far: 10_000, up: [0, 0, 1], position: [100, 100, 100] }}
          gl={{ alpha: false, antialias: true, localClippingEnabled: true }}
          onCreated={({ gl }) => { watchContextLoss(gl.domElement); }}
        >
          <color attach="background" args={[background]} />
          <StageSize />
          <RetainMeshes meshes={[solid, resultMesh, pinnedRun?.resultMesh, draftMesh]} />
          {marking && originalMesh ? (
            <PaintView
              mesh={originalMesh}
              keepOutTris={keepOutTris}
              keepInTris={keepInTris}
              selectionMode={selectionMode}
              brushRadius={brushRadius}
              onPaint={paintTriangles}
              onStrokeStart={beginSelectionStroke}
              onStrokeEnd={endSelectionStroke}
              onPaintingChange={setPainting}
              onPlaceHole={placeHole}
            />
          ) : (
            <PartView
              mesh={lattice ?? solid}
              solid={solid}
              view={marking ? 'lattice' : viewMode}
              plane={plane}
              hasLattice={lattice !== null}
              backdrop={backdrop}
              onPlaceHole={selectionMode === 'place_hole' ? placeHole : undefined}
            />
          )}
          {selectionMode === 'place_hole' && <EscapeHolePreview bounds={bounds} params={params} />}
          {lattice && thinPoints.length > 0 && (
            <ThinFeatureMarkers points={thinPoints} size={Math.max(0.4, radius * 0.024)} plane={cutting ? plane : null} />
          )}
          {gridSpec && <BuildPlateGrid spec={gridSpec} backdrop={backdrop} />}
          {cutting && <CutHandleTracker clip={clipPlane} bounds={bounds} handle={handle} track={track} />}
          <StageCamera outline={outline} radius={radius} enabled={!painting && !draggingCut} onReady={setCameraApi} />
        </Canvas>
      </div>
      {cutting && <CutHandle clip={clipPlane} bounds={bounds} handle={handle} track={track} onDragging={setDraggingCut} />}
      {gridSpec && (
        <p className="stage-grid-scale">
          Grid {formatGridSpacing(gridSpec.major)}<span className="visually-hidden"> squares, subdivided every</span>
          <span aria-hidden="true"> / </span>{formatGridSpacing(gridSpec.minor)}
        </p>
      )}
    </>
  );
}

function RetainMeshes({ meshes }: { meshes: Parameters<typeof useRetainedMeshes> }) {
  useRetainedMeshes(...meshes);
  return null;
}

/** Keep the drawing buffer in step with the stage's box; R3F's own measurement can lag a layout behind. */
function StageSize() {
  const { gl, setSize, invalidate } = useThree();
  useEffect(() => {
    const host = gl.domElement.parentElement?.parentElement ?? gl.domElement.parentElement;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const sync = () => {
      const { width, height } = host.getBoundingClientRect();
      if (width < 1 || height < 1) return;
      setSize(Math.round(width), Math.round(height));
      invalidate();
    };
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    sync();
    return () => observer.disconnect();
  }, [gl, invalidate, setSize]);
  return null;
}
