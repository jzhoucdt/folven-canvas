// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { compactStrokePoints, isCompactStrokePoints, materializeStrokePoints } from '../../engine/compactStrokeStore';
import { StrokeSpatialIndex, computePointsBBox } from '../../engine/spatialIndex';
import type { Stroke, StrokePoint } from '../../types/ink';
import { emptySelection, preparePolygon, strokePathIntersectsPolygon, transformSelectionStroke, translate } from '../geometry';
import { areaSelectionIds } from '../selection';
import { SelectionTranslationRaster } from '../selectionProxy';

function point(x: number, y: number): StrokePoint {
  return { x, y, pressure: .5, timestamp: 0, tiltX: 0, tiltY: 0 };
}

function arrangeStroke(points: StrokePoint[]): Stroke {
  return {
    id: 'long-selected-stroke', targetId: 'board:long-selection', layerId: 'main', engineVersion: 2,
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 3.5, opacity: 1, smoothing: .28 },
    points, bbox: computePointsBBox(points), cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  };
}

it('prunes an 8,000-point stroke with a 1,000-edge lasso inside the overall stroke box', () => {
  const stroke = arrangeStroke(Array.from({ length: 8000 }, (_, index) => {
    if (index < 3000) return point(10 + index % 20, 20 + index % 10);
    if (index < 6000) return point(310 - index % 20, 20 + index % 10);
    return point(310 - index % 20, 300 + index % 10);
  }));
  let samplesRead = 0;
  stroke.points = new Proxy(stroke.points, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) samplesRead++;
      return Reflect.get(target, key, receiver);
    },
  });
  const lasso = Array.from({ length: 1000 }, (_, index) => {
    const angle = index * Math.PI / 500;
    return { x: 150 + Math.cos(angle) * 55, y: 145 + Math.sin(angle) * 55 };
  });
  const prepared = preparePolygon(lasso);
  expect(areaSelectionIds(lasso, prepared.bounds, [stroke], emptySelection)).toEqual([]);
  const index = new StrokeSpatialIndex([stroke]);
  samplesRead = 0;
  const start = performance.now();
  for (let i = 0; i < 50; i++) {
    if (strokePathIntersectsPolygon(stroke.points, stroke.bbox, prepared) || index.hitTestPoint(150, 145, 3).length) {
      throw new Error('Empty space inside the stroke bounds was selected');
    }
  }
  expect(performance.now() - start).toBeLessThan(100);
  expect(samplesRead).toBe(0);
});

it('finds a lasso and tap on a segment bridging two point blocks', () => {
  const stroke = arrangeStroke(Array.from({ length: 8000 }, (_, index) => point(index < 32 ? 10 : 40, 25)));
  const lasso = Array.from({ length: 512 }, (_, index) => {
    const angle = index * Math.PI / 256;
    return { x: 25 + Math.cos(angle) * 4, y: 25 + Math.sin(angle) * 4 };
  });
  expect(areaSelectionIds(lasso, computePointsBBox(lasso), [stroke], emptySelection)).toEqual([stroke.id]);
  expect(new StrokeSpatialIndex([stroke]).hitTestPoint(25, 25, 1)).toEqual([stroke]);
});

it('preserves compact pressure, tilt, timestamps and double-precision coordinates on drag release', () => {
  const points = Array.from({ length: 8000 }, (_, index) => ({
    ...point(index / 4, index / 8), timestamp: 2_500_000_000 + index * 8, tiltX: 2,
  }));
  const stroke = arrangeStroke(compactStrokePoints(points));
  const shift = translate(.123456789, 1 / 3);
  const moved = transformSelectionStroke(stroke, shift);
  expect(isCompactStrokePoints(moved.points)).toBe(true);
  expect(materializeStrokePoints(moved.points)).toEqual(points.map((sample) => ({
    ...sample, x: sample.x + shift.e, y: sample.y + shift.f,
  })));
});

function rasterHarness() {
  const canvas = document.createElement('canvas');
  const ctx = {
    canvas, resetTransform: vi.fn(), clearRect: vi.fn(), setTransform: vi.fn(), drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  const raster = new SelectionTranslationRaster();
  const stroke = arrangeStroke(Array.from({ length: 8000 }, (_, index) => point(20 + index % 100, 25)));
  const redraw = vi.fn();
  return { canvas, ctx, raster, stroke, redraw };
}

it.each([1, 5])('reuses the selection pixels during drag at %sx zoom and repaints at new DPR', (zoom) => {
  const { canvas, ctx, raster, stroke, redraw } = rasterHarness();
  const frame = { camera: { x: 0, y: 0, zoom }, width: 1400, height: 900, dpr: 2 };
  expect(raster.paint(ctx, stroke, stroke.id, stroke.bbox, frame, redraw)).toBe('painted');
  expect(ctx.setTransform).toHaveBeenLastCalledWith(2 * zoom, 0, 0, 2 * zoom, 0, 0);
  for (let i = 1; i <= 25; i++) {
    const transform = { ...frame, matrix: translate(i / zoom, i / zoom) };
    expect(raster.paint(ctx, stroke, stroke.id, stroke.bbox, transform, redraw)).toBe('painted');
  }
  expect(canvas.style.transform).toBe('translate3d(25px, 25px, 0)');
  expect(redraw).toHaveBeenCalledTimes(1);
  expect(ctx.clearRect).toHaveBeenCalledTimes(1);
  expect(raster.paint(ctx, stroke, stroke.id, stroke.bbox, { ...frame, dpr: 1 }, redraw)).toBe('painted');
  expect(ctx.setTransform).toHaveBeenLastCalledWith(zoom, 0, 0, zoom, 0, 0);
  expect(redraw).toHaveBeenCalledTimes(2);
  expect(raster.paint(ctx, stroke, stroke.id, stroke.bbox,
    { ...frame, matrix: { ...translate(0, 0), a: 2, d: 2 } }, redraw)).toBe('unsupported');
  expect(canvas.style.transform).toBe('');
  expect(canvas.style.getPropertyValue('--selected-ink-cache-width')).toBe('');
});

it('keeps new selections on the base canvas until the exact worker raster is ready', async () => {
  const { ctx, raster, stroke, redraw } = rasterHarness();
  const frame = { camera: { x: 0, y: 0, zoom: 5 }, width: 1400, height: 900, dpr: 2 };
  const bitmap = { close: vi.fn() } as unknown as ImageBitmap;
  const ready = vi.fn();
  const worker = { request: vi.fn(() => Promise.resolve(bitmap)), ready };
  expect(raster.paint(ctx, stroke, stroke.id, stroke.bbox, frame, redraw, worker)).toBe('pending-in-base');
  expect(raster.paint(ctx, stroke, stroke.id, stroke.bbox, frame, redraw, worker)).toBe('pending-in-base');
  expect(worker.request).toHaveBeenCalledTimes(1);
  expect(ctx.drawImage).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(ready).toHaveBeenCalledTimes(1);
  expect(raster.paint(ctx, stroke, stroke.id, stroke.bbox, frame, redraw, worker)).toBe('painted');
  expect(worker.request).toHaveBeenCalledTimes(1);
  expect(ctx.drawImage).toHaveBeenLastCalledWith(bitmap, 0, 0);
  expect(bitmap.close).toHaveBeenCalledTimes(1);
  expect(redraw).not.toHaveBeenCalled();
  const updatedStroke = { ...stroke, updatedAt: 1 };
  expect(raster.paint(ctx, updatedStroke, stroke.id, stroke.bbox, frame, redraw, worker)).toBe('pending-on-overlay');
  raster.clear();
  await Promise.resolve();
  expect(ready).toHaveBeenCalledTimes(1);
  expect(bitmap.close).toHaveBeenCalledTimes(2);
});
