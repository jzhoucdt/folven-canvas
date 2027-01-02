import { canvasBackingDpr } from '../canvas/canvasBackingDpr';
import { pdfRasterSize } from './pdfRasterPool';

export interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FiniteInkWindow extends ViewportRect {
  windowed: boolean;
}

export interface PdfDetailTile extends ViewportRect {
  pixelWidth: number;
  pixelHeight: number;
  density: number;
  transform: [number, number, number, number, number, number];
}

interface WindowOptions {
  scrollViewport: ViewportRect;
  deviceDpr: number;
  overscanPx?: number;
  hysteresisPx?: number;
}

const DEFAULT_OVERSCAN = 220;
const DEFAULT_HYSTERESIS = 64;
const DPR_TOLERANCE = 0.01;

function visibleAxis(start: number, length: number, origin: number, extent: number) {
  return [Math.max(0, start - origin), Math.min(extent, start + length - origin)] as const;
}

function edgeSlice(start: number, end: number, extent: number, overscan: number) {
  if (start < end) return [start, end] as const;
  const size = Math.min(extent, Math.max(1, overscan));
  return end <= 0 ? [0, size] as const : [extent - size, extent] as const;
}

function sameRect(a: ViewportRect, b: ViewportRect) {
  return Math.abs(a.left - b.left) < 1e-6 && Math.abs(a.top - b.top) < 1e-6 &&
    Math.abs(a.width - b.width) < 1e-6 && Math.abs(a.height - b.height) < 1e-6;
}

function covers(previous: ViewportRect, visible: ViewportRect, width: number, height: number, buffer: number) {
  const right = previous.left + previous.width;
  const bottom = previous.top + previous.height;
  return previous.width > 0 && previous.height > 0 &&
    previous.left >= 0 && previous.top >= 0 && right <= width && bottom <= height &&
    previous.left <= Math.max(0, visible.left - buffer) &&
    previous.top <= Math.max(0, visible.top - buffer) &&
    right >= Math.min(width, visible.left + visible.width + buffer) &&
    bottom >= Math.min(height, visible.top + visible.height + buffer);
}

function fitOverscan(visible: ViewportRect, width: number, height: number, overscan: number,
  fits: (rect: ViewportRect) => boolean): ViewportRect {
  const expand = (pad: number) => {
    const left = Math.max(0, visible.left - pad);
    const top = Math.max(0, visible.top - pad);
    return {
      left,
      top,
      width: Math.min(width, visible.left + visible.width + pad) - left,
      height: Math.min(height, visible.top + visible.height + pad) - top,
    };
  };
  let upper = Math.max(0, overscan);
  const expanded = expand(upper);
  if (fits(expanded)) return expanded;
  if (!fits(visible)) return visible;
  let lower = 0;
  for (let step = 0; step < 16; step++) {
    const middle = (lower + upper) / 2;
    if (fits(expand(middle))) lower = middle;
    else upper = middle;
  }
  return expand(lower);
}

export function computeFiniteInkWindow({
  frameLeft, frameTop, frameWidth, frameHeight, scrollViewport, deviceDpr, canvasCount = 4,
  overscanPx = DEFAULT_OVERSCAN, hysteresisPx = DEFAULT_HYSTERESIS, previous,
}: WindowOptions & {
  frameLeft: number;
  frameTop: number;
  frameWidth: number;
  frameHeight: number;
  canvasCount?: number;
  previous?: FiniteInkWindow;
}): FiniteInkWindow {
  const density = ({ width, height }: ViewportRect) => canvasBackingDpr(width, height, deviceDpr, true, canvasCount);
  const full = { windowed: false, left: 0, top: 0, width: frameWidth, height: frameHeight };
  if (scrollViewport.width <= 0 || scrollViewport.height <= 0 || density(full) >= deviceDpr - DPR_TOLERANCE) return full;

  const [x1, x2] = visibleAxis(scrollViewport.left, scrollViewport.width, frameLeft, frameWidth);
  const [y1, y2] = visibleAxis(scrollViewport.top, scrollViewport.height, frameTop, frameHeight);
  const [left, right] = edgeSlice(x1, x2, frameWidth, overscanPx);
  const [top, bottom] = edgeSlice(y1, y2, frameHeight, overscanPx);
  const visible = { left, top, width: right - left, height: bottom - top };
  const targetDensity = Math.min(deviceDpr, density(visible));
  if (previous?.windowed && covers(previous, visible, frameWidth, frameHeight, hysteresisPx) &&
    density(previous) >= targetDensity - DPR_TOLERANCE) return previous;
  const rect = fitOverscan(visible, frameWidth, frameHeight, overscanPx, (candidate) => density(candidate) >= targetDensity);
  if (previous?.windowed && sameRect(previous, rect)) return previous;
  return { windowed: true, ...rect };
}

export function computePdfDetailTile({
  contentLeft, contentTop, contentWidth, contentHeight, scrollViewport, deviceDpr, baseDensity,
  overscanPx = DEFAULT_OVERSCAN, hysteresisPx = DEFAULT_HYSTERESIS, previous, pixelLimit,
}: WindowOptions & {
  contentLeft: number;
  contentTop: number;
  contentWidth: number;
  contentHeight: number;
  baseDensity: number;
  previous?: PdfDetailTile;
  pixelLimit?: number;
}): PdfDetailTile | null {
  if (baseDensity >= deviceDpr - DPR_TOLERANCE || contentWidth <= 0 || contentHeight <= 0 ||
    scrollViewport.width <= 0 || scrollViewport.height <= 0) return null;
  const [left, right] = visibleAxis(scrollViewport.left, scrollViewport.width, contentLeft, contentWidth);
  const [top, bottom] = visibleAxis(scrollViewport.top, scrollViewport.height, contentTop, contentHeight);
  if (left >= right || top >= bottom) return null;
  const visible = { left, top, width: right - left, height: bottom - top };
  const targetDensity = Math.min(deviceDpr, pdfRasterSize(visible.width, visible.height, deviceDpr, pixelLimit).density);
  if (targetDensity <= baseDensity + 0.05) return null;
  if (previous && (pixelLimit === undefined || previous.pixelWidth * previous.pixelHeight <= pixelLimit) &&
    previous.density >= targetDensity - DPR_TOLERANCE &&
    covers(previous, visible, contentWidth, contentHeight, hysteresisPx)) return previous;

  const rect = fitOverscan(visible, contentWidth, contentHeight, overscanPx,
    ({ width, height }) => pdfRasterSize(width, height, deviceDpr, pixelLimit).density >= targetDensity - 1e-6);
  const { width: pixelWidth, height: pixelHeight, density } = pdfRasterSize(rect.width, rect.height, deviceDpr, pixelLimit);
  if (density <= baseDensity + 0.05) return null;
  if (previous && sameRect(previous, rect) && Math.abs(previous.density - density) < 1e-6) return previous;
  return { ...rect, pixelWidth, pixelHeight, density, transform: [density, 0, 0, density, -rect.left * density, -rect.top * density] };
}
