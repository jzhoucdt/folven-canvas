import type { Camera } from './geometry';

export type WorldRect = { minX: number; minY: number; maxX: number; maxY: number };
export type FocusPoint = { x: number; y: number };
export type DirectorPaneInfo = { paneId: string; tabId?: string; docId?: string; kind: string; title: string };
export type DirectorSignalTier = 'strong' | 'medium' | 'weak';
export type SafeFrameAspect = '16:10' | '4:3' | 'auto-min-aspect';
export type FollowCameraMode = 'contain' | 'smart-focus';
export type SafeFrameScreenRect = { left: number; top: number; width: number; height: number; aspectRatio: number };

const WIDE_ASPECT = 16 / 10;
const STANDARD_ASPECT = 4 / 3;
const NARROW_ASPECT = 9 / 16;
const SAFE_FRAME_INSET = 0.92;
const MAX_CAMERA_ZOOM = 5;

function positiveFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function isValidWorldRect(rect: WorldRect | undefined): rect is WorldRect {
  return Boolean(rect && [rect.minX, rect.minY, rect.maxX, rect.maxY].every(Number.isFinite) &&
    positiveFinite(rect.maxX - rect.minX) && positiveFinite(rect.maxY - rect.minY));
}

export function fitWorldRectContain(worldRect: WorldRect, viewportWidth: number, viewportHeight: number, padding = 0): Camera {
  if (!isValidWorldRect(worldRect) || !positiveFinite(viewportWidth) || !positiveFinite(viewportHeight)) {
    return { x: 0, y: 0, zoom: 1 };
  }
  const rectW = worldRect.maxX - worldRect.minX;
  const rectH = worldRect.maxY - worldRect.minY;
  const safePadding = positiveFinite(padding) ? padding : 0;
  const usableW = Math.max(1, viewportWidth - safePadding * 2);
  const usableH = Math.max(1, viewportHeight - safePadding * 2);
  const zoom = Math.min(MAX_CAMERA_ZOOM, usableW / rectW, usableH / rectH);
  const centerX = worldRect.minX + rectW / 2;
  const centerY = worldRect.minY + rectH / 2;
  const x = viewportWidth / 2 - centerX * zoom;
  const y = viewportHeight / 2 - centerY * zoom;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y, zoom } : { x: 0, y: 0, zoom: 1 };
}

type SmartFocusOptions = { presenterZoom?: number; minReadableZoom?: number; maxZoom?: number; padding?: number };

export function fitSmartFocusCamera(focusPoint: FocusPoint | undefined, worldRect: WorldRect | undefined,
  viewportWidth: number, viewportHeight: number, options: SmartFocusOptions = {}): Camera | null {
  if (!positiveFinite(viewportWidth) || !positiveFinite(viewportHeight)) return null;
  const contain = isValidWorldRect(worldRect) ? fitWorldRectContain(worldRect, viewportWidth, viewportHeight, options.padding) : null;
  if (!focusPoint || !Number.isFinite(focusPoint.x) || !Number.isFinite(focusPoint.y)) return contain;

  const presenterZoom = positiveFinite(options.presenterZoom) ? options.presenterZoom : 1;
  const minReadableZoom = positiveFinite(options.minReadableZoom) ? options.minReadableZoom : 0.85;
  const maxZoom = positiveFinite(options.maxZoom) ? options.maxZoom : MAX_CAMERA_ZOOM;
  const containZoom = contain?.zoom ?? 0;
  const readableZoom = contain
    ? Math.min(presenterZoom, Math.max(containZoom * 2.2, minReadableZoom))
    : Math.max(presenterZoom, minReadableZoom);
  const zoom = Math.max(containZoom, Math.min(maxZoom, readableZoom));
  const x = viewportWidth / 2 - focusPoint.x * zoom;
  const y = viewportHeight / 2 - focusPoint.y * zoom;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y, zoom } : contain;
}

export function computeSafeFrameRect(viewportWidth: number, viewportHeight: number,
  aspect: SafeFrameAspect = '16:10', minViewerAspect?: number): SafeFrameScreenRect {
  let aspectRatio = aspect === '4:3' ? STANDARD_ASPECT : WIDE_ASPECT;
  // Auto uses 16:10 until a viewer reports an aspect. Portrait reports can take it down to 9:16.
  if (aspect === 'auto-min-aspect' && positiveFinite(minViewerAspect)) {
    aspectRatio = Math.min(WIDE_ASPECT, Math.max(NARROW_ASPECT, minViewerAspect));
  }
  const availableWidth = positiveFinite(viewportWidth) ? viewportWidth : 0;
  const availableHeight = positiveFinite(viewportHeight) ? viewportHeight : 0;
  const width = Math.min(availableWidth, availableHeight * aspectRatio) * SAFE_FRAME_INSET;
  const height = width / aspectRatio;
  return { left: (availableWidth - width) / 2, top: (availableHeight - height) / 2, width, height, aspectRatio };
}

export function computeSafeFrameWorldRect(camera: Camera, viewportWidth: number, viewportHeight: number,
  aspect: SafeFrameAspect = '16:10', minViewerAspect?: number): WorldRect {
  const { left, top, width, height } = computeSafeFrameRect(viewportWidth, viewportHeight, aspect, minViewerAspect);
  if (Number.isFinite(camera.x) && Number.isFinite(camera.y) && positiveFinite(camera.zoom)) {
    const worldRect = {
      minX: (left - camera.x) / camera.zoom,
      minY: (top - camera.y) / camera.zoom,
      maxX: (left + width - camera.x) / camera.zoom,
      maxY: (top + height - camera.y) / camera.zoom,
    };
    if (isValidWorldRect(worldRect)) return worldRect;
  }
  return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

export function computeEffectiveViewerScale(worldRect: WorldRect, presenterZoom: number,
  viewerWidth: number, viewerHeight: number, padding = 0): number {
  if (!isValidWorldRect(worldRect) || !positiveFinite(presenterZoom) || !positiveFinite(viewerWidth) || !positiveFinite(viewerHeight)) return 1;
  const scale = fitWorldRectContain(worldRect, viewerWidth, viewerHeight, padding).zoom / presenterZoom;
  return positiveFinite(scale) ? scale : 1;
}

export function isSmallScreenScale(effectiveScale: number | undefined, threshold = 0.5): boolean {
  return positiveFinite(effectiveScale) && effectiveScale < threshold;
}
