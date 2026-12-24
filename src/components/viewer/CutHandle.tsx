// The handle on the cut: drag it through the part, or step it with the arrow keys.
import { useRef, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore, type ClipPlaneState } from '../../store/useStore';

/** Filled in on every frame: how the cut's axis runs across the screen at the handle. */
export interface CutTrack {
  /** CSS pixels per millimetre along the axis. */
  x: number;
  y: number;
}

const ARROW_PX = 56;
const LABEL_GAP_PX = 34;
const LABEL_ROOM_PX = 170;

/** Where on the cut the handle sits: the middle of the lower edge, a little inside the part. */
function handlePoint(clip: ClipPlaneState, bounds: THREE.Box3, target: THREE.Vector3): THREE.Vector3 {
  const axis = 'xyz'.indexOf(clip.axis);
  bounds.getCenter(target);
  const low = axis === 2 ? 1 : 2;
  const { min, max } = bounds;
  target.setComponent(low, min.getComponent(low) + (max.getComponent(low) - min.getComponent(low)) * 0.07);
  if (axis === 2) target.setComponent(low, max.getComponent(low) - (max.getComponent(low) - min.getComponent(low)) * 0.07);
  return target.setComponent(axis, min.getComponent(axis) + clip.position * (max.getComponent(axis) - min.getComponent(axis)));
}

/** Put the handle on its point for this camera, its arrows along the axis and its label clear of them. */
function placeHandle(
  element: HTMLElement,
  track: CutTrack,
  { camera, size }: { camera: THREE.Camera; size: { width: number; height: number } },
  { clip, bounds }: { clip: ClipPlaneState; bounds: THREE.Box3 },
): void {
  const axis = 'xyz'.indexOf(clip.axis);
  const span = bounds.max.getComponent(axis) - bounds.min.getComponent(axis);
  const step = Math.max(span * 0.02, 1e-3);
  const at = handlePoint(clip, bounds, new THREE.Vector3());
  const ahead = at.clone().setComponent(axis, at.getComponent(axis) + step);
  at.project(camera);
  ahead.project(camera);
  const x = (at.x + 1) / 2 * size.width;
  const y = (1 - at.y) / 2 * size.height;
  let dx = ((ahead.x + 1) / 2 * size.width - x) / step;
  let dy = ((1 - ahead.y) / 2 * size.height - y) / step;
  // Looking straight along the axis it has no direction on screen; use up and down.
  if (Math.hypot(dx, dy) * span < 48) {
    dx = 0;
    dy = -Math.max(120, size.height * 0.4) / Math.max(span, 1e-6);
  }
  track.x = dx;
  track.y = dy;
  element.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
  element.style.setProperty('--cut-turn', `${Math.atan2(dy, dx).toFixed(4)}rad`);
  // The label stands clear of the arrows, on the side with room for it.
  const length = Math.hypot(dx, dy);
  const cramped = x + LABEL_ROOM_PX > size.width;
  const side = (dy < 0 || (dy === 0 && dx > 0) ? 1 : -1) * (cramped ? -1 : 1);
  element.style.setProperty('--label-x', `${((-dy / length) * LABEL_GAP_PX * side).toFixed(1)}px`);
  element.style.setProperty('--label-y', `${((dx / length) * LABEL_GAP_PX * side).toFixed(1)}px`);
  element.style.setProperty('--label-shift', cramped ? '-100%' : '0%');
}

/** Inside the canvas: keeps the handle on its point as the camera moves. */
export function CutHandleTracker({ clip, bounds, handle, track }: {
  clip: ClipPlaneState;
  bounds: THREE.Box3;
  handle: RefObject<HTMLDivElement | null>;
  track: RefObject<CutTrack>;
}) {
  useFrame((state) => {
    if (handle.current) placeHandle(handle.current, track.current, state, { clip, bounds });
  });
  return null;
}

/** Over the canvas: the control itself. */
export function CutHandle({ clip, bounds, handle, track, onDragging }: {
  clip: ClipPlaneState;
  bounds: THREE.Box3;
  handle: RefObject<HTMLDivElement | null>;
  track: RefObject<CutTrack>;
  onDragging: (dragging: boolean) => void;
}) {
  const setClipPlane = useStore((s) => s.setClipPlane);
  const drag = useRef<{ x: number; y: number; position: number } | null>(null);
  const axis = 'xyz'.indexOf(clip.axis);
  const span = Math.max(bounds.max.getComponent(axis) - bounds.min.getComponent(axis), 1e-6);
  const millimetres = clip.position * span;
  const text = `${millimetres.toFixed(span < 10 ? 2 : 1)} mm`;
  const moveTo = (position: number) => setClipPlane({ position: Math.min(1, Math.max(0, position)) });

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, position: clip.position };
    onDragging(true);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    const { x, y } = track.current;
    const along = ((event.clientX - start.x) * x + (event.clientY - start.y) * y) / Math.max(x * x + y * y, 1e-9);
    moveTo(start.position + along / span);
  };
  const up = () => {
    if (!drag.current) return;
    drag.current = null;
    onDragging(false);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const steps: Record<string, number> = {
      ArrowRight: 0.01, ArrowUp: 0.01, ArrowLeft: -0.01, ArrowDown: -0.01, PageUp: 0.1, PageDown: -0.1,
    };
    if (event.key === 'Home') moveTo(0);
    else if (event.key === 'End') moveTo(1);
    else if (steps[event.key]) moveTo(clip.position + steps[event.key]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      ref={handle}
      className="cut-handle"
      role="slider"
      tabIndex={0}
      aria-label={`Cut position along ${clip.axis.toUpperCase()}`}
      aria-valuemin={0}
      aria-valuemax={Number(span.toFixed(2))}
      aria-valuenow={Number(millimetres.toFixed(2))}
      aria-valuetext={text}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
    >
      <svg className="cut-handle-arrows" width={ARROW_PX * 2 + 20} height={36} viewBox={`${-ARROW_PX - 10} -18 ${ARROW_PX * 2 + 20} 36`} aria-hidden="true">
        {['halo', 'line'].map((layer) => (
          <path key={layer} className={layer} d={`M${-ARROW_PX} 0H${ARROW_PX}M${-ARROW_PX + 9} -6L${-ARROW_PX} 0L${-ARROW_PX + 9} 6M${ARROW_PX - 9} -6L${ARROW_PX} 0L${ARROW_PX - 9} 6`} />
        ))}
      </svg>
      <span className="cut-handle-grip" aria-hidden="true" />
      <span className="cut-handle-label" aria-hidden="true">Cut at {text}</span>
    </div>
  );
}
