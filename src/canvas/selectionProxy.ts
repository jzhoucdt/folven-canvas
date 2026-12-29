import type { BBox } from '../types/ink';

export const LARGE_SELECTION_PROXY_THRESHOLD = 200;

interface SelectionProxySpec {
  bounds: BBox;
  scale: number;
  width: number;
  height: number;
}

export interface SelectionProxy {
  canvas: HTMLCanvasElement;
  bounds: BBox;
}

export function shouldUseSelectionProxy(strokeCount: number, hasTransform: boolean): boolean {
  return hasTransform && strokeCount > LARGE_SELECTION_PROXY_THRESHOLD;
}

export function computeSelectionProxySpec(
  selectionBounds: BBox | null,
  worldVisible: BBox,
  zoom: number,
  dpr: number,
  maxDim = 4096,
): SelectionProxySpec | null {
  if (!selectionBounds) return null;
  const padX = worldVisible.maxX - worldVisible.minX;
  const padY = worldVisible.maxY - worldVisible.minY;
  const bounds = {
    minX: Math.max(selectionBounds.minX, worldVisible.minX - padX),
    minY: Math.max(selectionBounds.minY, worldVisible.minY - padY),
    maxX: Math.min(selectionBounds.maxX, worldVisible.maxX + padX),
    maxY: Math.min(selectionBounds.maxY, worldVisible.maxY + padY),
  };
  const width = bounds.maxX - bounds.minX;
  const height = bounds.maxY - bounds.minY;
  if (width <= 0 || height <= 0) return null;
  const targetScale = zoom * Math.min(dpr * 1.5, 3);
  const scale = Math.min(targetScale, maxDim / Math.max(1, width, height));
  return {
    bounds,
    scale,
    width: Math.min(maxDim, Math.max(1, Math.ceil(width * scale))),
    height: Math.min(maxDim, Math.max(1, Math.ceil(height * scale))),
  };
}

export function rasterizeSelectionProxy<T extends { bounds: BBox }>(
  { bounds, scale, width, height }: SelectionProxySpec,
  items: readonly T[],
  drawItem: (ctx: CanvasRenderingContext2D, item: T) => void,
): SelectionProxy | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const proxy = { canvas, bounds };
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    releaseSelectionProxy(proxy);
    return null;
  }
  ctx.setTransform(scale, 0, 0, scale, -bounds.minX * scale, -bounds.minY * scale);
  for (const item of items) {
    const b = item.bounds;
    if (b.minX <= bounds.maxX && b.maxX >= bounds.minX && b.minY <= bounds.maxY && b.maxY >= bounds.minY) {
      drawItem(ctx, item);
    }
  }
  return proxy;
}

export function drawSelectionProxy(ctx: CanvasRenderingContext2D, { canvas, bounds }: SelectionProxy): void {
  ctx.drawImage(canvas, bounds.minX, bounds.minY, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
}

export function releaseSelectionProxy(proxy: SelectionProxy | null): null {
  if (proxy) {
    proxy.canvas.width = 0;
    proxy.canvas.height = 0;
  }
  return null;
}
