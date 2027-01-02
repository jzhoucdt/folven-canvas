// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pressure from '../../engine/pressure';
import * as dynamics from '../../engine/v2/dynamicsProfile';
import * as nib from '../../engine/v2/ellipticalNibOutline';
import type { BrushKind, Stroke, StrokePoint } from '../../types/ink';
import { compactPreparedGeometry, prepareStrokeGeometry } from '../../workers/inkGeometry';
import { strokeBounds } from '../geometry';
import { LiveInkLayer } from '../liveInk';
import { drawStroke } from '../strokeRenderer';

const nativeCanvasModule = '@napi-rs/canvas';
const nativeCanvas = await import(/* @vite-ignore */ nativeCanvasModule).catch(() => undefined) as {
  Canvas: new (width: number, height: number) => HTMLCanvasElement & {
    getContext(id: '2d'): CanvasRenderingContext2D;
    width: number;
    height: number;
  };
  Path2D: typeof Path2D;
} | undefined;

function makePoints(count: number, options?: { tilt?: (i: number) => number; pressure?: (i: number) => number }): StrokePoint[] {
  return Array.from({ length: count }, (_, i) => {
    const t = i / 20;
    const x = 40 + i * 2.2 + Math.sin(t) * 8;
    const y = 180 + Math.sin(t * 1.3) * 45 + Math.cos(t * 0.4) * 18;
    const p = options?.pressure ? options.pressure(i) : 0.45 + 0.3 * Math.sin(i / 11);
    const tilt = options?.tilt ? options.tilt(i) : 0;
    return { x, y, pressure: p, tiltX: tilt, tiltY: 0, timestamp: i * 8 };
  });
}

function makePredicted(points: readonly StrokePoint[], count = 3): StrokePoint[] {
  if (points.length < 2) return [];
  const prev = points[points.length - 2];
  const last = points[points.length - 1];
  const dx = last.x - prev.x;
  const dy = last.y - prev.y;
  return Array.from({ length: count }, (_, i) => ({
    x: last.x + dx * (i + 1),
    y: last.y + dy * (i + 1),
    pressure: last.pressure,
    tiltX: last.tiltX,
    tiltY: last.tiltY,
    timestamp: last.timestamp + (i + 1) * 8,
  }));
}

function makeStroke(
  points: StrokePoint[],
  kind: BrushKind = 'fountain',
  overrides?: Partial<Stroke['brush']>,
  strokeOverrides?: Partial<Stroke>,
): Stroke {
  const brush = {
    id: kind,
    name: kind,
    kind,
    color: kind === 'highlighter' ? '#ffe025' : '#1a2333',
    size: kind === 'highlighter' ? 18 : 4,
    opacity: kind === 'highlighter' ? 0.57 : 1,
    smoothing: 0.4,
    ...overrides,
  };
  const engineVersion = strokeOverrides?.engineVersion ?? 1;
  const stroke: Stroke = {
    id: `stroke-${kind}`,
    targetId: 'board:live-ink-test',
    layerId: 'main',
    brush,
    points,
    engineVersion,
    bbox: strokeBounds({ brush, points, engineVersion }),
    pointerType: 'pen',
    pressureGamma: 1,
    cluster_id: null,
    dirty: true,
    createdAt: 1,
    updatedAt: 1,
    ...strokeOverrides,
  };
  return stroke;
}

function makeNativeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = new nativeCanvas!.Canvas(width, height);
  Object.defineProperty(canvas, 'style', { value: { mixBlendMode: '' }, writable: true });
  return canvas;
}

function paintReference(
  canvas: HTMLCanvasElement,
  stroke: Stroke,
  camera: { x: number; y: number; zoom: number },
  dpr: number,
  darkPaper: boolean,
  opacity: number,
  isFinal: boolean,
): void {
  const ctx = canvas.getContext('2d')!;
  ctx.resetTransform();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(camera.zoom * dpr, 0, 0, camera.zoom * dpr, camera.x * dpr, camera.y * dpr);
  const zoom = camera.zoom >= 0.75 ? 1 : camera.zoom;
  drawStroke(ctx, stroke, darkPaper, false, prepareStrokeGeometry(stroke, zoom, { isFinal }), opacity);
}

function diffPixels(a: HTMLCanvasElement, b: HTMLCanvasElement): { diffCount: number; maxDiff: number } {
  const dataA = a.getContext('2d')!.getImageData(0, 0, a.width, a.height).data;
  const dataB = b.getContext('2d')!.getImageData(0, 0, b.width, b.height).data;
  let diffCount = 0;
  let maxDiff = 0;
  for (let i = 0; i < dataA.length; i += 4) {
    const d = Math.max(
      Math.abs(dataA[i] - dataB[i]),
      Math.abs(dataA[i + 1] - dataB[i + 1]),
      Math.abs(dataA[i + 2] - dataB[i + 2]),
      Math.abs(dataA[i + 3] - dataB[i + 3]),
    );
    if (d > 0) {
      diffCount++;
      if (d > maxDiff) maxDiff = d;
    }
  }
  return { diffCount, maxDiff };
}

function maxAlpha(canvas: HTMLCanvasElement): number {
  const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  let peak = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > peak) peak = data[i];
  }
  return peak;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LiveInkLayer incremental smoothing and prefix baking', () => {
  it.skipIf(!nativeCanvas)('reuses incremental real-point smoothing even when prediction is active on every frame', () => {
    vi.stubGlobal('OffscreenCanvas', nativeCanvas!.Canvas);
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const canvas = makeNativeCanvas(1400, 400);
    const layer = new LiveInkLayer();
    const allPoints = makePoints(120);
    const camera = { x: 0, y: 0, zoom: 1 };

    const appendSpy = vi.spyOn(pressure, 'appendSmoothedPoints');
    const smoothSpy = vi.spyOn(pressure, 'smoothPoints');

    for (let n = 4; n <= 120; n++) {
      const real = makeStroke(allPoints.slice(0, n), 'fountain');
      const predicted = makePredicted(real.points, 3);
      layer.paint(canvas, real, predicted, camera, 1, false, 1, false);
    }

    // appendSmoothedPoints must be invoked on incremental frames even with active prediction.
    expect(appendSpy.mock.calls.length).toBeGreaterThan(80);
    // smoothPoints must NEVER be called with the full growing stroke (>= 80 points) during live frames.
    const fullSmoothCalls = smoothSpy.mock.calls.filter(([pts]) => pts.length >= 80);
    expect(fullSmoothCalls).toHaveLength(0);

    layer.clear(canvas);
  });

  it.skipIf(!nativeCanvas)('bakes settled prefix on long strokes and bounds buildStrokeOutline to the active tail window', () => {
    vi.stubGlobal('OffscreenCanvas', nativeCanvas!.Canvas);
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const canvas = makeNativeCanvas(1600, 400);
    const layer = new LiveInkLayer();
    const allPoints = makePoints(300);
    const camera = { x: 0, y: 0, zoom: 1 };

    const outlineSpy = vi.spyOn(pressure, 'buildStrokeOutline');

    for (let n = 4; n <= 300; n++) {
      const real = makeStroke(allPoints.slice(0, n), 'fountain');
      const predicted = makePredicted(real.points, 3);
      if (n === 180) outlineSpy.mockClear();
      layer.paint(canvas, real, predicted, camera, 1, false, 1, false);
    }

    // After the stroke is long (points 180..300), every buildStrokeOutline call must operate on a bounded window.
    expect(outlineSpy.mock.calls.length).toBeGreaterThan(100);
    const maxWindowSize = Math.max(...outlineSpy.mock.calls.map(([pts]) => pts.length));
    expect(maxWindowSize).toBeLessThan(120);

    layer.clear(canvas);
  });

  it.skipIf(!nativeCanvas).each([
    'fountain',
    'gel',
    'ballpoint',
    'pencil',
    'highlighter',
    'engineering',
    'neon',
  ] as const)('matches exact full-stroke output on finalization for %s brush', (kind) => {
    vi.stubGlobal('OffscreenCanvas', nativeCanvas!.Canvas);
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const canvas = makeNativeCanvas(1200, 400);
    const ref = makeNativeCanvas(1200, 400);
    const layer = new LiveInkLayer();
    const allPoints = makePoints(180);
    const camera = { x: 0, y: 0, zoom: 1 };

    for (let n = 4; n <= 180; n += 2) {
      const real = makeStroke(allPoints.slice(0, n), kind);
      layer.paint(canvas, real, makePredicted(real.points, 2), camera, 1, false, 0.9, false);
    }
    const finalStroke = makeStroke(allPoints, kind);
    layer.paint(canvas, finalStroke, [], camera, 1, false, 0.9, true);
    paintReference(ref, finalStroke, camera, 1, false, 0.9, true);

    expect(diffPixels(canvas, ref)).toEqual({ diffCount: 0, maxDiff: 0 });
    layer.clear(canvas);
  });

  it.skipIf(!nativeCanvas)('prevents double-alpha darkening at the prefix-to-tail seam for translucent highlighter and opacity < 1', () => {
    vi.stubGlobal('OffscreenCanvas', nativeCanvas!.Canvas);
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const camera = { x: 0, y: 0, zoom: 1 };

    // 1. Highlighter (brush.opacity = 0.57, layerOpacity = 0.85 -> effective = 0.4845 -> alpha ~ 124)
    {
      const canvas = makeNativeCanvas(1200, 400);
      const layer = new LiveInkLayer();
      const allPoints = makePoints(220);
      for (let n = 4; n <= 220; n += 2) {
        const real = makeStroke(allPoints.slice(0, n), 'highlighter', { opacity: 0.57 });
        layer.paint(canvas, real, makePredicted(real.points, 2), camera, 1, false, 0.85, false);
      }
      const expectedAlpha = Math.round(0.57 * 0.85 * 255);
      const peak = maxAlpha(canvas);
      expect(peak).toBeGreaterThan(expectedAlpha - 3);
      expect(peak).toBeLessThanOrEqual(expectedAlpha + 1);
      layer.clear(canvas);
    }

    // 2. Translucent gel (brush.opacity = 0.5, layerOpacity = 0.8 -> effective = 0.4 -> alpha ~ 102)
    {
      const canvas = makeNativeCanvas(1200, 400);
      const layer = new LiveInkLayer();
      const allPoints = makePoints(220);
      for (let n = 4; n <= 220; n += 2) {
        const real = makeStroke(allPoints.slice(0, n), 'gel', { opacity: 0.5 });
        layer.paint(canvas, real, makePredicted(real.points, 2), camera, 1, false, 0.8, false);
      }
      const expectedAlpha = Math.round(0.5 * 0.8 * 255);
      const peak = maxAlpha(canvas);
      expect(peak).toBeGreaterThan(expectedAlpha - 3);
      expect(peak).toBeLessThanOrEqual(expectedAlpha + 1);
      layer.clear(canvas);
    }
  });

  it.skipIf(!nativeCanvas)('invalidates prefix cache cleanly on view/mode changes and leaves zero stale pixels after clear', () => {
    vi.stubGlobal('OffscreenCanvas', nativeCanvas!.Canvas);
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const canvas = makeNativeCanvas(1200, 400);
    const ref = makeNativeCanvas(1200, 400);
    const layer = new LiveInkLayer();
    const allPoints = makePoints(200);
    let camera = { x: 0, y: 0, zoom: 1 };

    for (let n = 4; n <= 160; n += 4) {
      layer.paint(canvas, makeStroke(allPoints.slice(0, n), 'fountain'), [], camera, 1, false, 1, false);
    }

    // Change pan, zoom, DPR, opacity, darkPaper, and snappedShape 鈥?each must repaint cleanly.
    const scenarios = [
      { camera: { x: 25, y: -15, zoom: 1 }, dpr: 1, darkPaper: false, opacity: 1, snapped: false },
      { camera: { x: 25, y: -15, zoom: 1.25 }, dpr: 1, darkPaper: false, opacity: 1, snapped: false },
      { camera: { x: 25, y: -15, zoom: 1.25 }, dpr: 1.5, darkPaper: false, opacity: 1, snapped: false },
      { camera: { x: 25, y: -15, zoom: 1.25 }, dpr: 1.5, darkPaper: true, opacity: 0.7, snapped: false },
      { camera: { x: 25, y: -15, zoom: 1.25 }, dpr: 1.5, darkPaper: true, opacity: 0.7, snapped: true },
    ];

    let n = 164;
    for (const s of scenarios) {
      n += 4;
      const stroke = makeStroke(
        allPoints.slice(0, n),
        'fountain',
        undefined,
        s.snapped
          ? { snappedShape: { kind: 'line', points: [{ x: 40, y: 180 }, { x: 380, y: 180 }] } }
          : undefined,
      );
      layer.paint(canvas, stroke, [], s.camera, s.dpr, s.darkPaper, s.opacity, true);
      paintReference(ref, stroke, s.camera, s.dpr, s.darkPaper, s.opacity, true);
      expect(diffPixels(canvas, ref)).toEqual({ diffCount: 0, maxDiff: 0 });
    }

    // Clear must erase every painted pixel and release internal buffers.
    layer.clear(canvas);
    expect(maxAlpha(canvas)).toBe(0);
  });

  it.skipIf(!nativeCanvas)('preserves V2 edge coverage on repeated baked frames and repaints cleanly when the view changes', () => {
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const canvas = makeNativeCanvas(530, 320);
    const reference = makeNativeCanvas(canvas.width, canvas.height);
    const layer = new LiveInkLayer();
    const points = makePoints(123).map((point, index) => {
      const angle = index * Math.PI / 45;
      return { ...point, x: 100 + 50 * Math.sin(2 * angle), y: 105 + 60 * Math.sin(angle) };
    });
    const strokeAt = (count: number) => makeStroke(points.slice(0, count), 'fountain', undefined, { engineVersion: 2 });
    const frames = [{ x: 0, y: 0, zoom: 1 }, { x: 205, y: 75, zoom: 1 }, { x: 275, y: 85, zoom: .35 }];

    for (let count = 3; count <= points.length; count += 3) {
      const real = strokeAt(count);
      layer.paint(canvas, real, [], frames[0], 1, false, 1, false);
    }
    expect(layer.getV2BakedCapsuleCount()).toBeGreaterThan(0);

    const real = strokeAt(points.length);
    const context = canvas.getContext('2d')!;
    const before = context.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let frame = 0; frame < 3; frame++) layer.paint(canvas, real, makePredicted(points, frame), frames[0], 1, false, 1, false);
    expect(context.getImageData(0, 0, canvas.width, canvas.height).data).toEqual(before);

    for (const camera of frames.slice(1)) {
      layer.paint(canvas, real, [], camera, 1, false, 1, false);
      paintReference(reference, real, camera, 1, false, 1, false);
      expect(diffPixels(canvas, reference)).toEqual({ diffCount: 0, maxDiff: 0 });
    }
    layer.paint(canvas, real, [], frames[2], 1, false, 1, true);
    expect(diffPixels(canvas, reference)).toEqual({ diffCount: 0, maxDiff: 0 });
    layer.clear(canvas);
    expect(maxAlpha(canvas)).toBe(0);
  });

  it.skipIf(!nativeCanvas).each([
    { smoothing: .4, opacity: 1 },
    { smoothing: .4, opacity: .5 },
    { smoothing: .9, opacity: 1 },
  ])('limits V2 dynamics to the active tail at smoothing $smoothing and opacity $opacity', ({ smoothing, opacity }) => {
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const canvas = makeNativeCanvas(1000, 350);
    const ref = makeNativeCanvas(canvas.width, canvas.height);
    const layer = new LiveInkLayer();
    const points = makePoints(300);
    const camera = { x: 0, y: 0, zoom: 1 };
    const build = vi.spyOn(dynamics, 'buildDynamicsProfile');
    const strokeAt = (count: number) => makeStroke(points.slice(0, count), 'fountain',
      { smoothing, opacity }, { engineVersion: 2 });

    for (let count = 4; count <= points.length; count++) {
      layer.paint(canvas, strokeAt(count), [], camera, 1, false, 1, false);
      if (count === 100) build.mockClear();
    }

    expect(layer.getV2BakedCapsuleCount()).toBeGreaterThan(250);
    expect(build).toHaveBeenCalledTimes(200);
    expect(Math.max(...build.mock.calls.map(([samples]) => samples.length))).toBeLessThan(24);
    const moved = { ...camera, x: 12, y: 6 };
    const real = strokeAt(points.length);
    layer.paint(canvas, real, [], moved, 1, false, 1, false);
    paintReference(ref, real, moved, 1, false, 1, false);
    expect(diffPixels(canvas, ref)).toEqual({ diffCount: 0, maxDiff: 0 });
    layer.clear(canvas);
  });

  it.skipIf(!nativeCanvas)('reuses dense frozen paths with exact overlapping translucent coverage', () => {
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const addPath = vi.spyOn(nativeCanvas!.Path2D.prototype, 'addPath');
    const canvas = makeNativeCanvas(180, 160);
    const reference = makeNativeCanvas(canvas.width, canvas.height);
    const layer = new LiveInkLayer();
    const camera = { x: .3, y: .2, zoom: 1.2 };
    const points = makePoints(420).map((point, index) => ({
      ...point, x: 60 + 12 * Math.cos(index / 10), y: 62 + 10 * Math.sin(index / 10),
    }));
    const stroke = makeStroke(points.slice(0, 4), 'fountain', { smoothing: .9, opacity: .6 }, { engineVersion: 2 });
    for (let count = 4; count < points.length; count += 4) {
      stroke.points.push(...points.slice(count, count + 4));
      layer.paint(canvas, stroke, [], camera, 1, false, 1, false);
    }
    expect(addPath).toHaveBeenCalled();
    paintReference(reference, stroke, camera, 1, false, 1, false);
    expect(diffPixels(canvas, reference)).toEqual({ diffCount: 0, maxDiff: 0 });
    layer.paint(canvas, stroke, [], camera, 1, false, 1, true);
    expect(diffPixels(canvas, reference)).toEqual({ diffCount: 0, maxDiff: 0 });
    layer.clear(canvas);
  });

  it('keeps 8,000-point V2 fountain frames bounded and hands off exact geometry at lift', () => {
    let vertices = 0;
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() { vertices++; }
      closePath() {}
      addPath() {}
    });
    const noop = () => undefined;
    const ctx = { beginPath: noop, clearRect: noop, clip: noop, fill: noop, rect: noop,
      resetTransform: noop, restore: noop, save: noop, setTransform: noop };
    const canvas = { width: 1200, height: 600, style: {}, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const layer = new LiveInkLayer();
    const camera = { x: 0, y: 0, zoom: 1 };
    const points = makePoints(8040).map((point, index) => {
      const row = Math.floor(index / 400);
      const column = index % 400;
      return { ...point, x: 25 + (row % 2 ? 399 - column : column) * 2.2, y: 30 + row * 22 + Math.sin(index / 20) * 6 };
    });
    const stroke = makeStroke(points.slice(0, 1), 'fountain', { smoothing: .9, opacity: .6 }, { engineVersion: 2 });
    const paint = (final: boolean) => layer.paint(canvas, stroke, [], camera, 1, false, 1, final);
    for (let i = 1; i < 8000; i += 8) {
      stroke.points.push(...points.slice(i, Math.min(8000, i + 8)));
      paint(false);
    }

    const outlines = vi.spyOn(nib, 'buildEllipticalNibOutline');
    let peakVertices = 0;
    const times: number[] = [];
    for (const point of points.slice(8000, -1)) {
      stroke.points.push(point);
      vertices = 0;
      const start = performance.now();
      paint(false);
      times.push(performance.now() - start);
      peakVertices = Math.max(peakVertices, vertices);
    }
    expect(layer.getV2BakedCapsuleCount()).toBeGreaterThan(8000);
    expect(outlines).toHaveBeenCalled();
    expect(Math.max(...outlines.mock.calls.map(([samples]) => samples.length))).toBeLessThan(80);
    expect(peakVertices).toBeLessThan(2000);
    expect(median(times)).toBeLessThan(12);

    // Include a point delivered between the last animation frame and pointer-up.
    stroke.points.push(points.at(-1)!);
    const cached = layer.finalGeometry(stroke, camera.zoom);
    expect(cached).toBeDefined();
    expect(Math.max(...outlines.mock.calls.map(([samples]) => samples.length))).toBeLessThan(80);
    const reference = compactPreparedGeometry(prepareStrokeGeometry(stroke, camera.zoom, { isFinal: true }));
    const rings = cached?.outlineSubpathsFlat ?? [];
    expect(rings.length).toBe(reference.outlineSubpathsFlat?.length);
    for (let i = 0; i < rings.length; i++) expect(rings[i]).toEqual(reference.outlineSubpathsFlat?.[i]);
    paint(true);
    layer.clear(canvas);
  });

  it.skipIf(!nativeCanvas)('keeps full-stroke fallback for short strokes, smoothing > 0.75, ruler mode, and tilt width drift', () => {
    let offscreenCount = 0;
    const NativeCanvas = nativeCanvas!.Canvas;
    class CountingCanvas extends NativeCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        offscreenCount++;
      }
    }
    vi.stubGlobal('OffscreenCanvas', CountingCanvas);
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const camera = { x: 0, y: 0, zoom: 1 };

    // 1. Short stroke (< threshold): should not allocate offscreen prefix canvas.
    {
      offscreenCount = 0;
      const canvas = makeNativeCanvas(800, 400);
      const layer = new LiveInkLayer();
      const pts = makePoints(30);
      for (let n = 4; n <= 30; n++) {
        layer.paint(canvas, makeStroke(pts.slice(0, n), 'fountain'), [], camera, 1, false, 1, false);
      }
      expect(offscreenCount).toBe(0);
      layer.clear(canvas);
    }

    // 2. High smoothing (> 0.75) and ruler mode: should not allocate offscreen prefix canvas.
    for (const smoothing of [0.85, 1]) {
      offscreenCount = 0;
      const canvas = makeNativeCanvas(1200, 400);
      const layer = new LiveInkLayer();
      const pts = makePoints(200);
      for (let n = 4; n <= 200; n += 10) {
        layer.paint(canvas, makeStroke(pts.slice(0, n), 'fountain', { smoothing }), [], camera, 1, false, 1, false);
      }
      expect(offscreenCount).toBe(0);
      layer.clear(canvas);
    }

    // 3. Tilt-sensitive stroke with shifting tilt width: invalidates baked prefix when mean tilt width drifts.
    {
      offscreenCount = 0;
      const canvas = makeNativeCanvas(1200, 400);
      const layer = new LiveInkLayer();
      const pts = makePoints(220, { tilt: (i) => (i < 130 ? 0 : 75) });
      for (let n = 4; n <= 220; n += 4) {
        layer.paint(canvas, makeStroke(pts.slice(0, n), 'pencil'), [], camera, 1, false, 1, false);
      }
      // Prefix was baked initially and then re-allocated / invalidated after tilt shifted past tolerance.
      expect(offscreenCount).toBeGreaterThanOrEqual(2);
      layer.clear(canvas);
    }
  });

  it.skipIf(!nativeCanvas)('achieves flat O(1) tail latency on a 600-point fountain stroke with active prediction', () => {
    vi.stubGlobal('OffscreenCanvas', nativeCanvas!.Canvas);
    vi.stubGlobal('Path2D', nativeCanvas!.Path2D);
    const canvas = makeNativeCanvas(1800, 600);
    const layer = new LiveInkLayer();
    const allPoints = makePoints(600);
    const camera = { x: 0, y: 0, zoom: 1 };

    // Warmup JIT
    const warmupCanvas = makeNativeCanvas(1800, 600);
    const warmupLayer = new LiveInkLayer();
    for (let n = 4; n <= 120; n += 4) {
      const s = makeStroke(allPoints.slice(0, n), 'fountain');
      warmupLayer.paint(warmupCanvas, s, makePredicted(s.points, 3), camera, 1, false, 1, false);
    }
    warmupLayer.clear(warmupCanvas);

    // Measure optimized LiveInkLayer across 597 frames (points 4..600)
    const frameTimes: number[] = [];
    for (let n = 4; n <= 600; n++) {
      const real = makeStroke(allPoints.slice(0, n), 'fountain');
      const predicted = makePredicted(real.points, 3);
      const start = performance.now();
      layer.paint(canvas, real, predicted, camera, 1, false, 1, false);
      frameTimes.push(performance.now() - start);
    }
    layer.clear(canvas);

    const earlyMedian = median(frameTimes.slice(0, 50));
    const tailMedian = median(frameTimes.slice(-50));
    const totalMs = frameTimes.reduce((sum, t) => sum + t, 0);

    console.log(
      `BENCH_LIVE_INK (600-point fountain w/ prediction): earlyMedian=${earlyMedian.toFixed(3)}ms, ` +
      `tailMedian=${tailMedian.toFixed(3)}ms, total=${totalMs.toFixed(1)}ms`,
    );

    // Tail median should stay flat O(1) (within ~2x of early median even under CI noise, and well below 2ms).
    expect(tailMedian).toBeLessThan(Math.max(earlyMedian * 2.0, 1.5));
  });
});
