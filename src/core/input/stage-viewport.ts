// Stage viewport geometry: pure math for pinch-zoom, pan clamping,
// and pointer-to-remote coordinate mapping. Zero DOM dependencies so
// the stage controller and unit tests share one source of truth.

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;
export const LANDSCAPE_CHECK_MS = 300;

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ViewportZoomState {
  zoom: number;
  panX: number;
  panY: number;
}

export interface ViewportSizes {
  baseWidth: number;
  baseHeight: number;
  viewWidth: number;
  viewHeight: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/** Whether a viewport point lies inside the target rectangle. */
export function isPointInsideRect(clientX: number, clientY: number, box: RectLike): boolean {
  return (
    box.width > 0 &&
    box.height > 0 &&
    clientX >= box.left &&
    clientX <= box.right &&
    clientY >= box.top &&
    clientY <= box.bottom
  );
}

/** Whether the screen orientation or viewport dimensions are currently landscape. */
export function isLandscapeOrientation(
  orientationType?: string | null,
  viewportWidth?: number,
  viewportHeight?: number,
): boolean {
  if (orientationType) {
    if (orientationType.startsWith('landscape')) return true;
    if (orientationType.startsWith('portrait')) return false;
  }
  if (typeof viewportWidth === 'number' && typeof viewportHeight === 'number') {
    return viewportWidth > viewportHeight;
  }
  return false;
}

/** Map viewport pointer coordinates into normalized 0..1 remote frame
 *  coordinates using the transformed canvas box (and optional 90deg CW
 *  CSS rotation). Returns null when the box is empty or (unless `clamp`
 *  is true) when the point is outside. */
export function clientToStageCoords(
  clientX: number,
  clientY: number,
  box: RectLike,
  clampToEdge = false,
  rotated90 = false,
): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0) return null;
  const x = rotated90 ? (clientY - box.top) / box.height : (clientX - box.left) / box.width;
  const y = rotated90 ? (box.right - clientX) / box.width : (clientY - box.top) / box.height;
  if (!clampToEdge && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
  return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
}

/** Project a viewport-space delta into local frame coordinates under optional 90deg CW rotation. */
export function screenDeltaToLocal(
  dx: number,
  dy: number,
  rotated90 = false,
): { x: number; y: number } {
  return rotated90 ? { x: dy, y: -dx } : { x: dx, y: dy };
}

/** Convert viewport pointer coordinates into local CSS pixel coordinates
 *  inside `box`, accounting for optional 90deg CW CSS rotation. */
export function clientToLocalPixels(
  clientX: number,
  clientY: number,
  box: RectLike,
  rotated90 = false,
): { x: number; y: number } {
  return rotated90
    ? { x: clientY - box.top, y: box.right - clientX }
    : { x: clientX - box.left, y: clientY - box.top };
}

/** Clamp zoomed pan offsets so the picture stays inside the stage
 *  viewport without drifting into empty margin. */
export function clampPan(
  panX: number,
  panY: number,
  zoom: number,
  baseWidth: number,
  baseHeight: number,
  viewWidth: number,
  viewHeight: number,
): { x: number; y: number } {
  if (zoom <= MIN_ZOOM) return { x: 0, y: 0 };
  const maxX = Math.max(0, (baseWidth * zoom - viewWidth) / 2);
  const maxY = Math.max(0, (baseHeight * zoom - viewHeight) / 2);
  return { x: clamp(panX, -maxX, maxX), y: clamp(panY, -maxY, maxY) };
}

/** Clamp unzoomed (1x) long-press pan within half the canvas extent. */
export function clampUnzoomedPan(
  panX: number,
  panY: number,
  baseWidth: number,
  baseHeight: number,
): { x: number; y: number } {
  const maxX = Math.max(0, baseWidth / 2);
  const maxY = Math.max(0, baseHeight / 2);
  return { x: clamp(panX, -maxX, maxX), y: clamp(panY, -maxY, maxY) };
}

/** Scale around a screen-space focal point while applying a midpoint
 *  pan delta, anchoring the point under the user's fingers. */
export function zoomPanAroundPoint(
  state: ViewportZoomState,
  targetZoom: number,
  pointClientX: number,
  pointClientY: number,
  panDeltaScreenX: number,
  panDeltaScreenY: number,
  canvasBox: RectLike,
  sizes: ViewportSizes,
  rotated90 = false,
): ViewportZoomState {
  const nextZoom = clamp(targetZoom, MIN_ZOOM, MAX_ZOOM);
  if (nextZoom <= MIN_ZOOM) return { zoom: MIN_ZOOM, panX: 0, panY: 0 };
  const curCx = canvasBox.left + canvasBox.width / 2;
  const curCy = canvasBox.top + canvasBox.height / 2;
  const localOffset = screenDeltaToLocal(pointClientX - curCx, pointClientY - curCy, rotated90);
  const localPanDelta = screenDeltaToLocal(panDeltaScreenX, panDeltaScreenY, rotated90);
  const ratio = nextZoom / state.zoom;
  const rawX = state.panX + localOffset.x * (1 - ratio) + localPanDelta.x;
  const rawY = state.panY + localOffset.y * (1 - ratio) + localPanDelta.y;
  const clamped = clampPan(
    rawX,
    rawY,
    nextZoom,
    sizes.baseWidth,
    sizes.baseHeight,
    sizes.viewWidth,
    sizes.viewHeight,
  );
  return { zoom: nextZoom, panX: clamped.x, panY: clamped.y };
}

/** Pan an already-zoomed picture by a screen-space pointer delta. */
export function panByScreenDelta(
  state: ViewportZoomState,
  deltaScreenX: number,
  deltaScreenY: number,
  sizes: ViewportSizes,
  rotated90 = false,
): ViewportZoomState {
  if (state.zoom <= MIN_ZOOM) return { zoom: MIN_ZOOM, panX: 0, panY: 0 };
  const localDelta = screenDeltaToLocal(deltaScreenX, deltaScreenY, rotated90);
  const clamped = clampPan(
    state.panX + localDelta.x,
    state.panY + localDelta.y,
    state.zoom,
    sizes.baseWidth,
    sizes.baseHeight,
    sizes.viewWidth,
    sizes.viewHeight,
  );
  return { zoom: state.zoom, panX: clamped.x, panY: clamped.y };
}
