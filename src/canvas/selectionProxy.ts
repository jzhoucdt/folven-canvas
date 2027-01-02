import type { BBox } from '../types/ink';
import type { Camera, Matrix } from './geometry';

export const LARGE_SELECTION_PROXY_THRESHOLD = 200;
export const LONG_SELECTION_STROKE_POINTS = 1024;

interface TranslationPaint {
  canvas: HTMLCanvasElement;
  source: object;
  strokeId: string;
  camera: Camera;
  dpr: number;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  leftPad: number;
  topPad: number;
  coverage: BBox;
  raster: SelectionTranslationSpec;
}

interface SelectionTranslationSpec {
  width: number;
  height: number;
  scale: number;
  translateX: number;
  translateY: number;
  bounds: BBox;
}

interface PendingSelectionPaint {
  paint: TranslationPaint;
  ready: boolean;
  bitmap?: ImageBitmap;
}

interface SelectionTranslationFrame {
  camera: Camera;
  dpr: number;
  width: number;
  height: number;
  matrix?: Matrix;
}

interface SelectionTranslationWorker {
  request(spec: SelectionTranslationSpec): Promise<ImageBitmap | undefined> | undefined;
  ready(): void;
}

function containsVisibleInk(coverage: BBox, ink: BBox, view: BBox): boolean {
  const minX = Math.max(ink.minX, view.minX);
  const minY = Math.max(ink.minY, view.minY);
  const maxX = Math.min(ink.maxX, view.maxX);
  const maxY = Math.min(ink.maxY, view.maxY);
  return minX >= maxX || minY >= maxY ||
    (coverage.minX <= minX && coverage.minY <= minY && coverage.maxX >= maxX && coverage.maxY >= maxY);
}

function moveSelectionCanvas(painted: TranslationPaint, x: number, y: number): void {
  const { zoom } = painted.camera;
  const moveX = (x - painted.offsetX) * zoom - painted.leftPad / painted.dpr;
  const moveY = (y - painted.offsetY) * zoom - painted.topPad / painted.dpr;
  const transform = moveX || moveY ? `translate3d(${moveX}px, ${moveY}px, 0)` : '';
  if (painted.canvas.style.transform !== transform) painted.canvas.style.transform = transform;
}

/** Moves the existing selection canvas at its current backing DPR. */
export class SelectionTranslationRaster {
  private painted?: TranslationPaint;
  private pending?: PendingSelectionPaint;

  clear(): void {
    this.discardPending();
    this.clearPaint();
  }

  private discardPending(): void {
    this.pending?.bitmap?.close();
    this.pending = undefined;
  }

  private clearPaint(): void {
    const canvas = this.painted?.canvas;
    if (!canvas) return;
    canvas.style.removeProperty('transform');
    canvas.style.removeProperty('--selected-ink-cache-width');
    canvas.style.removeProperty('--selected-ink-cache-height');
    this.painted = undefined;
  }

  paint(ctx: CanvasRenderingContext2D, source: object, strokeId: string, bounds: BBox,
    { camera, dpr, width, height, matrix }: SelectionTranslationFrame,
    draw: (ctx: CanvasRenderingContext2D, bounds: BBox) => void,
    worker?: SelectionTranslationWorker): 'painted' | 'pending-in-base' | 'pending-on-overlay' | 'unsupported' {
    if (!width || !height || (matrix && (matrix.a !== 1 || matrix.b !== 0 || matrix.c !== 0 || matrix.d !== 1))) {
      this.clear();
      return 'unsupported';
    }
    const { canvas } = ctx;
    const offsetX = matrix?.e ?? 0;
    const offsetY = matrix?.f ?? 0;
    const { x, y, zoom } = camera;
    const scale = dpr * zoom;
    const originX = dpr * x + scale * offsetX;
    const originY = dpr * y + scale * offsetY;
    const view = { minX: -originX / scale, minY: -originY / scale,
      maxX: (width - originX) / scale, maxY: (height - originY) / scale };
    const edge = 2 / scale;
    const ink = { minX: bounds.minX - edge, minY: bounds.minY - edge,
      maxX: bounds.maxX + edge, maxY: bounds.maxY + edge };
    const sameView = (paint?: TranslationPaint) => paint && paint.canvas === canvas && paint.dpr === dpr &&
      paint.width === width && paint.height === height && paint.camera.x === x && paint.camera.y === y && paint.camera.zoom === zoom;
    const canReuse = (paint?: TranslationPaint): paint is TranslationPaint =>
      Boolean(sameView(paint) && paint?.source === source && containsVisibleInk(paint.coverage, ink, view));
    let painted = this.painted;
    if (!canReuse(painted)) {
      // Only add gutters on the exposed sides of a clipped stroke. Cap the
      // additional backing at 2 MiB of RGBA pixels, with no change to density.
      const maxPad = Math.min(Math.ceil(96 * dpr), Math.floor(524288 / (2 * (width + height + 192 * dpr))));
      const pad = (distance: number) => Math.min(maxPad, Math.max(0, Math.ceil(distance * scale)));
      const leftPad = pad(view.minX - ink.minX);
      const topPad = pad(view.minY - ink.minY);
      const rasterWidth = width + leftPad + pad(ink.maxX - view.maxX);
      const rasterHeight = height + topPad + pad(ink.maxY - view.maxY);
      const coverage = { minX: view.minX - leftPad / scale, minY: view.minY - topPad / scale,
        maxX: (rasterWidth - leftPad - originX) / scale, maxY: (rasterHeight - topPad - originY) / scale };
      const raster = { width: rasterWidth, height: rasterHeight, scale,
        translateX: originX + leftPad, translateY: originY + topPad, bounds: coverage };
      let next: TranslationPaint = { canvas, strokeId, source, camera, dpr, width, height, offsetX, offsetY,
        leftPad, topPad, coverage, raster };
      let bitmap: ImageBitmap | undefined;
      const pending = this.pending;
      const waitForWorker = () => {
        const previous = this.painted;
        if (previous && sameView(previous) && previous.strokeId === strokeId) {
          if (previous.source === source) moveSelectionCanvas(previous, offsetX, offsetY);
          return 'pending-on-overlay';
        }
        this.clearPaint();
        if (canvas.width !== 1) canvas.width = 1;
        if (canvas.height !== 1) canvas.height = 1;
        return 'pending-in-base';
      };
      if (worker && pending && !pending.ready) return waitForWorker();
      if (worker && pending && canReuse(pending.paint)) {
        this.pending = undefined;
        bitmap = pending.bitmap;
        if (bitmap) next = pending.paint;
      } else {
        this.discardPending();
        const request = worker?.request(raster);
        if (request && worker) {
          const entry: PendingSelectionPaint = { paint: next, ready: false };
          this.pending = entry;
          void request.then((result) => {
            if (this.pending !== entry) {
              result?.close();
              return;
            }
            entry.bitmap = result;
            entry.ready = true;
            worker.ready();
          });
          return waitForWorker();
        }
      }
      const { width: pixelWidth, height: pixelHeight, translateX, translateY } = next.raster;
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      ctx.resetTransform();
      ctx.clearRect(0, 0, pixelWidth, pixelHeight);
      if (bitmap) {
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
      } else {
        ctx.setTransform(scale, 0, 0, scale, translateX, translateY);
        draw(ctx, next.coverage);
      }
      canvas.style.setProperty('--selected-ink-cache-width', `${pixelWidth / dpr}px`);
      canvas.style.setProperty('--selected-ink-cache-height', `${pixelHeight / dpr}px`);
      painted = next;
      this.painted = painted;
    }
    moveSelectionCanvas(painted, offsetX, offsetY);
    return 'painted';
  }
}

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
