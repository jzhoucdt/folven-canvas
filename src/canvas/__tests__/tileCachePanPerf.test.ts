import RBush from 'rbush';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrokeSpatialIndex } from '../../engine/spatialIndex';
import type { Stroke } from '../../types/ink';
import { strokeBounds } from '../geometry';
import { getCachedStrokeGeometry } from '../strokeRenderer';
import { InkTileCache } from '../tileCache';

class MockPath2D {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  ellipse() {}
  closePath() {}
}

class MockCanvas {
  readonly context = {
    canvas: this,
    resetTransform() {},
    clearRect() {},
    setTransform() {},
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fill() {},
    stroke() {},
    fillRect() {},
    moveTo() {},
    lineTo() {},
    setLineDash() {},
    drawImage: vi.fn(),
    fillStyle: '',
    strokeStyle: '',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    shadowColor: '',
    shadowBlur: 0,
  };

  constructor(public width: number, public height: number) {}

  getContext() {
    return this.context as unknown as CanvasRenderingContext2D;
  }
}

function makeDenseStrokes(count: number): Stroke[] {
  const cols = 100;
  const brush = { id: 'gel', name: 'Gel', kind: 'gel' as const, color: '#202124', size: 2.5, opacity: 1, smoothing: .4 };
  return Array.from({ length: count }, (_, i) => {
    const ox = (i % cols) * 20 + 8;
    const oy = Math.floor(i / cols) * 24 + 8;
    const points = Array.from({ length: 6 }, (_, p) => ({
      x: ox + p * 2.5,
      y: oy + Math.sin(p) * 2,
      pressure: .6,
      tiltX: 0,
      tiltY: 0,
      timestamp: p * 8,
    }));
    return {
      id: `dense-${i}`,
      targetId: 'board:pan-perf',
      layerId: 'main',
      brush,
      points,
      pointerType: 'pen',
      bbox: strokeBounds({ brush, points }),
      cluster_id: null,
      dirty: true,
      createdAt: 1,
      updatedAt: 1,
    };
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('tile cache pan thrashing and zoom-1 geometry cache sharing', () => {
  it('caches tile bitmaps during cold synchronous zoom-1 pans without a worker and avoids thrashing across 20 warmed pan steps', () => {
    vi.stubGlobal('OffscreenCanvas', MockCanvas);
    vi.stubGlobal('Path2D', MockPath2D);
    vi.stubGlobal('Worker', undefined);

    const strokes = makeDenseStrokes(5_000);
    const index = new StrokeSpatialIndex(strokes);
    const order = new Map(strokes.map((stroke, i) => [stroke.id, i]));
    const cache = new InkTileCache();
    cache.setContent({
      strokes,
      index,
      order,
      layers: new Set(['main']),
      hidden: new Set(),
      darkPaper: false,
    });

    const surface = new MockCanvas(1200, 800);
    const ctx = surface.getContext();
    const rbushLoad = vi.spyOn(RBush.prototype, 'load');
    const querySpy = vi.spyOn(index, 'queryViewport');

    try {
      // Cold synchronous pans at zoom 1 without awaiting async geometry batches.
      // Frame 1 falls back to direct drawStroke() which populates the shared zoom-1 prepared geometry cache.
      cache.paint(ctx, { x: 0, y: 0, zoom: 1 }, 1, 1, () => {});
      expect(getCachedStrokeGeometry(strokes[0])).toBeDefined();

      // Frame 2 rasterizes interior tiles from the shared zoom-1 cache and warms edge tiles via paintMissingTiles.
      cache.paint(ctx, { x: -4.25, y: -3.5, zoom: 1 }, 1, 1, () => {});
      expect(cache.stats().bytes).toBeGreaterThan(0);

      // Frame 3 rasterizes the remaining visible edge tiles.
      cache.paint(ctx, { x: -8.5, y: -7.0, zoom: 1 }, 1, 1, () => {});
      const warmedBitmaps = new Set(surface.context.drawImage.mock.calls.map(([canvas]) => canvas));
      expect(warmedBitmaps.size).toBeGreaterThanOrEqual(4);

      // 20 warmed pan steps staying within the same visible tile keys (cols 0..2, rows 0..1 -> x in [-300, -10], y in [-200, -10]).
      rbushLoad.mockClear();
      querySpy.mockClear();
      let totalDraws = 0;
      let bitmapInvalidations = 0;
      const panSamples: number[] = [];

      for (let step = 1; step <= 20; step++) {
        surface.context.drawImage.mockClear();
        const start = performance.now();
        cache.paint(ctx, { x: -10 - step * 12.35, y: -10 - step * 8.15, zoom: 1 }, 1, 1, () => {});
        panSamples.push(performance.now() - start);
        totalDraws += cache.renderStats().drawStrokeCalls;
        for (const [bitmap] of surface.context.drawImage.mock.calls) {
          if (!warmedBitmaps.has(bitmap)) bitmapInvalidations++;
        }
      }

      const sorted = [...panSamples].sort((a, b) => a - b);
      const medianMs = sorted[Math.floor(sorted.length / 2)] ?? 0;
      console.log(
        `[PERF_BENCH] 5,000-stroke 20-step warmed pan | median=${medianMs.toFixed(3)}ms | queries=${querySpy.mock.calls.length} | rbushLoads=${rbushLoad.mock.calls.length} | draws=${totalDraws} | bitmapInvalidations=${bitmapInvalidations} | cachedBytes=${cache.stats().bytes}`,
      );

      expect(rbushLoad).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
      expect(totalDraws).toBe(0);
      expect(bitmapInvalidations).toBe(0);
    } finally {
      cache.clear();
    }
  });
});
