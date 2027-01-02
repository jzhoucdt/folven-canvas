import RBush from 'rbush';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrokeSpatialIndex } from '../../engine/spatialIndex';
import { canvasMemoryGovernor } from '../../runtime/canvasMemoryGovernor';
import type { Stroke } from '../../types/ink';
import { prepareStrokeGeometry } from '../../workers/inkGeometry';
import * as rasterClient from '../../workers/inkRasterClient';
import { strokeBounds } from '../geometry';
import { strokeGeometryCache } from '../strokeGeometryCache';
import { drawStroke } from '../strokeRenderer';
import { InkTileCache, overlayDamage, registerTileCache, setTileCacheVisibility, tilePyramidLevel, tileWorldSizeForLevel } from '../tileCache';

vi.mock('../strokeRenderer', async (importOriginal) => ({
  ...await importOriginal<typeof import('../strokeRenderer')>(),
  drawStroke: vi.fn(),
}));

class TestOffscreenCanvas {
  readonly context = { setTransform: vi.fn(), resetTransform: vi.fn(), clearRect: vi.fn(), drawImage: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), save: vi.fn(), restore: vi.fn(),
    strokeStyle: '', lineWidth: 1, globalAlpha: 1, lineCap: 'round', lineJoin: 'round' };

  constructor(readonly width: number, readonly height: number) {}

  getContext() { return this.context; }
}

type PixelAlpha = (x: number, y: number) => number;

// Evaluate the source-over alpha of selected pixels without a native canvas dependency.
class AlphaCanvas {
  sample: PixelAlpha = () => 0;
  readonly context = new AlphaContext(this);

  constructor(public width: number, public height: number) {}

  getContext() { return this.context; }
}

class AlphaContext {
  private transform = [1, 1, 0, 0];
  private contains: (x: number, y: number) => boolean = () => true;
  private path: ((x: number, y: number) => boolean)[] = [];
  private stack: { transform: number[]; contains: AlphaContext['contains'] }[] = [];

  constructor(readonly canvas: AlphaCanvas) {}

  setTransform(a: number, _b: number, _c: number, d: number, e: number, f: number) {
    this.transform = [a, d, e, f];
  }

  resetTransform() { this.setTransform(1, 0, 0, 1, 0, 0); }
  save() { this.stack.push({ transform: this.transform, contains: this.contains }); }
  restore() { Object.assign(this, this.stack.pop()); }
  beginPath() { this.path = []; }

  rect(x: number, y: number, width: number, height: number) {
    this.path.push(this.rectangle(x, y, width, height));
  }

  clip() {
    const previous = this.contains;
    const path = this.path.slice();
    this.contains = (x, y) => previous(x, y) && path.some((part) => part(x, y));
  }

  clearRect(x: number, y: number, width: number, height: number) {
    this.paint(x, y, width, height, () => 0, true);
  }

  fillRect(x: number, y: number, width: number, height: number, alpha: number) {
    this.paint(x, y, width, height, () => alpha);
  }

  drawImage(source: AlphaCanvas, ...args: number[]) {
    const [sx, sy, sw, sh, dx, dy, dw, dh] = args.length === 8 ? args
      : [0, 0, source.width, source.height, args[0], args[1], args[2] ?? source.width, args[3] ?? source.height];
    const sample = source.sample;
    const [scaleX, scaleY, offsetX, offsetY] = this.transform;
    this.paint(dx, dy, dw, dh, (x, y) => sample(
      sx + ((x - offsetX) / scaleX - dx) * sw / dw,
      sy + ((y - offsetY) / scaleY - dy) * sh / dh,
    ));
  }

  private rectangle(x: number, y: number, width: number, height: number) {
    const [scaleX, scaleY, offsetX, offsetY] = this.transform;
    const left = x * scaleX + offsetX;
    const top = y * scaleY + offsetY;
    return (px: number, py: number) => px >= left && px < left + width * scaleX &&
      py >= top && py < top + height * scaleY;
  }

  private paint(x: number, y: number, width: number, height: number, source: PixelAlpha, clear = false) {
    const previous = this.canvas.sample;
    const clip = this.contains;
    const contains = this.rectangle(x, y, width, height);
    this.canvas.sample = (px, py) => {
      if (!contains(px, py) || !clip(px, py)) return previous(px, py);
      if (clear) return 0;
      const alpha = source(px, py);
      return alpha + previous(px, py) * (1 - alpha);
    };
  }
}

function makeStroke(length = 2): Stroke {
  const stroke: Stroke = {
    id: 'ink', targetId: 'board:test', layerId: 'main',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: .4 },
    points: Array.from({ length }, (_, i) => ({
      x: 500 + i / (length - 1) * 30, y: 30, pressure: .6, tiltX: 0, tiltY: 0, timestamp: i,
    })),
    pointerType: 'pen',
    bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
  return { ...stroke, bbox: strokeBounds(stroke) };
}

function makeStrokeAt(id: string, x: number, y: number): Stroke {
  const base = makeStroke();
  const points = base.points.map((point) => ({ ...point, x: point.x - 500 + x, y }));
  return { ...base, id, points, bbox: strokeBounds({ ...base, points }) };
}

function makeContext() {
  return {
    canvas: { width: 800, height: 600 },
    clearRect: vi.fn(), resetTransform: vi.fn(), save: vi.fn(), restore: vi.fn(),
    beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), setTransform: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
    drawImage: vi.fn<(canvas: TestOffscreenCanvas, sx: number, sy: number, sw: number, sh: number,
      dx: number, dy: number, dw: number, dh: number) => void>(),
  };
}

function setContent(cache: InkTileCache, strokes: Stroke[]) {
  cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map((stroke, i) => [stroke.id, i])),
    layers: new Set(['main']), hidden: new Set(), darkPaper: false });
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('reuses tile bitmaps for same-position transcription updates and rerasterizes visual edits', () => {
  vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
  const cache = new InkTileCache();
  const context = makeContext() as unknown as CanvasRenderingContext2D;
  const camera = { x: 0, y: 0, zoom: 1 };
  const first = makeStrokeAt('first', 100, 100);
  const second = makeStrokeAt('second', 180, 100);
  const base = { order: new Map([['first', 0], ['second', 1]]), layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
  const initial = [first, second];
  cache.setContent({ ...base, strokes: initial, index: new StrokeSpatialIndex(initial) });
  cache.paint(context, camera, 1, 1, vi.fn());
  const revision = cache['contentRevision'];
  const tiles = [...cache['tiles'].values()];
  expect(tiles.some(({ bitmap }) => bitmap)).toBe(true);

  const updated: Stroke = { ...first, cluster_id: 'ocr:first', updatedAt: 42, transcription: {
    clusterId: 'ocr:first', text: 'first', source: 'local-ocr', updatedAt: 42, bbox: first.bbox,
  } };
  const metadataOnly = [updated, second];
  const index = new StrokeSpatialIndex(metadataOnly);
  let allowReorder = false;
  const strokes = new Proxy(metadataOnly, { get(target, key, receiver) {
    if (!allowReorder && (key === 'map' || key === 'flatMap')) throw new Error('Unexpected full ordering rebuild');
    return Reflect.get(target, key, receiver);
  } });
  expect(cache.setContent({ ...base, strokes, index }, { removed: [first], inserted: [updated] })).toEqual([]);
  expect(cache['content']?.index.get(first.id)).toBe(updated);
  expect(cache['orderedStrokes'][0]).toBe(updated);
  expect(cache['contentRevision']).toBe(revision);
  expect([...cache['tiles'].values()].every((tile, position) => tile === tiles[position])).toBe(true);
  vi.mocked(drawStroke).mockClear();
  cache.paint(context, camera, 1, 1, vi.fn());
  expect(drawStroke).not.toHaveBeenCalled();

  const visual = { ...updated, brush: { ...updated.brush, color: '#d30f00' } };
  const next = [visual, second];
  allowReorder = true;
  const dirty = cache.setContent({ ...base, strokes: next, index: new StrokeSpatialIndex(next) },
    { removed: [updated], inserted: [visual] });
  expect(dirty).not.toEqual([]);
  expect(cache['contentRevision']).toBeGreaterThan(revision);
  cache.paint(context, camera, 1, 1, vi.fn());
  expect(drawStroke).toHaveBeenCalled();
  cache.clear();
});

it('damages only changed v2 rings between an identical prefix and suffix', () => {
  const stroke = makeStroke();
  const first = [[0, 0], [1, 0], [0, 1]];
  const middle = [[10, 10], [11, 10], [10, 11]];
  const last = [[30, 30], [31, 30], [30, 31]];
  const frame = (outlineSubpaths: number[][][]) => ({ stroke, bounds: stroke.bbox,
    snappedShape: stroke.snappedShape, rulerSnap: stroke.rulerSnap, geometry: { outline: first, outlineSubpaths } });
  const before = frame([first, middle, last]);
  expect(overlayDamage(before, frame(structuredClone([first, middle, last])))).toBeUndefined();
  expect(overlayDamage(before, frame([first, [[12, 12], [13, 12], [12, 13]], last])))
    .toEqual({ minX: 10, minY: 10, maxX: 13, maxY: 13 });
  expect(overlayDamage(before, frame([first, last]))).toEqual({ minX: 10, minY: 10, maxX: 11, maxY: 11 });
});

describe('power-of-two tile pyramid', () => {
  it.each([.1, .25, .5, 1, 2, 4, 5])('keeps tile pixels screen-adaptive at scale %sx', (screenScale) => {
    const level = tilePyramidLevel(screenScale);
    const worldSize = tileWorldSizeForLevel(level);
    const tilePixels = screenScale * worldSize;

    expect(worldSize).toBe(512 / 2 ** level);
    expect(tilePixels).toBeGreaterThanOrEqual(362);
    expect(tilePixels).toBeLessThanOrEqual(724);
  });

  it.each([.1, .25, .5, 1, 2, 3, 4, 5])('keeps a 1920×1080 2x-DPR viewport rasterizable at %sx', (zoom) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const context = makeContext();
    context.canvas.width = 1920;
    context.canvas.height = 1080;
    setContent(cache, [makeStroke()]);
    cache.paint(context as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom }, 2, zoom, vi.fn());

    expect(cache.renderStats().visibleTiles).toBeLessThanOrEqual(36);
    if (zoom >= 2) expect(cache.renderStats().canRasterize).toBe(true);
    cache.clear();
  });

  it.each([[2560, 1440, .94], [3840, 2160, 1]])('keeps a %s×%s viewport rasterizable at 150%% DPR', (width, height, zoom) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const dpr = 1.5;
    ctx.canvas.width = width * dpr;
    ctx.canvas.height = height * dpr;
    setContent(cache, [makeStrokeAt('hidpi', 100, 100)]);

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -15, y: -15, zoom }, dpr, zoom, vi.fn());

    expect(cache.renderStats().canRasterize).toBe(true);
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.drawImage.mock.calls[0][0].context.setTransform.mock.calls[0]?.[0]).toBe(zoom * dpr);
    cache.clear();
  });
});

describe('static ink tiles', () => {
  it.each([2.5, 3])('keeps full native 2x DPR when zoomed to %sx', (zoom) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const context = makeContext();
    setContent(cache, [makeStroke()]);
    cache.paint(context as unknown as CanvasRenderingContext2D, { x: -500 * zoom, y: 0, zoom }, 2, zoom, vi.fn());
    const transforms = context.drawImage.mock.calls.map(([bitmap]) => bitmap.context.setTransform.mock.calls[0]);
    if (!transforms.length) transforms.push(...context.setTransform.mock.calls);
    expect(transforms.length).toBeGreaterThan(0);
    for (const transform of transforms) expect(transform.slice(0, 4)).toEqual([zoom * 2, 0, 0, zoom * 2]);
    cache.clear();
  });

  it('multiplies only new stroke alpha by the layer opacity and restores fully opaque tiles', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const strokes = [makeStroke(), { ...makeStroke(), id: 'incoming' }];
    const content = { strokes, index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map((s, i) => [s.id, i])),
      layerOpacity: new Map([['main', .6]]), layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
    const fade = { ids: new Set(['incoming']), startedAt: 100, bounds: [strokes[1].bbox] };
    const paint = () => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 },
      1, 1, vi.fn(), [], undefined, undefined, fade.bounds);
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      cache.setContent({ ...content, fade });
      paint();
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['ink']);
      vi.mocked(drawStroke).mockClear();
      now.mockReturnValue(300);
      paint();
      const opacity = (id: string) => vi.mocked(drawStroke).mock.calls.find(([, stroke]) => stroke.id === id)?.[5];
      expect(opacity('ink')).toBe(.6);
      expect(opacity('incoming')).toBeCloseTo(.525);
      expect(ctx.drawImage).not.toHaveBeenCalled();
      vi.mocked(drawStroke).mockClear();
      cache.setContent(content);
      paint();
      expect(opacity('incoming')).toBe(.6);
      expect(ctx.drawImage).toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('uses resolved layer order and opacity and invalidates cached bitmaps after a layer edit', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: 0, y: 0, zoom: 1 };
    const gel = { ...makeStroke(), id: 'gel', layerId: 'main' };
    const marker = { ...gel, id: 'marker', layerId: 'annotation', brush: { ...gel.brush, kind: 'highlighter' as const } };
    const last = { ...gel, id: 'last' };
    const strokes = [gel, marker, last];
    const content = { strokes, index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map((stroke, i) => [stroke.id, i])),
      layers: new Set(['tool:gel', 'tool:highlighter']), hidden: new Set<string>(), darkPaper: false,
      resolveLayer: (stroke: Stroke) => `tool:${stroke.brush.kind}` };
    const alpha = new Map([['tool:highlighter', .4], ['tool:gel', 1]]);
    const layerOrder = new Map([['tool:highlighter', 0], ['tool:gel', 1]]);
    const paint = (overlay?: Stroke[]) => cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, 1, 1, vi.fn(), overlay);
    const drawn = () => vi.mocked(drawStroke).mock.calls.slice(0, 3).map(([, stroke, , , , opacity]) => [stroke.id, opacity]);

    cache.setContent({ ...content, layerOrder, layerOpacity: alpha });
    paint();
    expect(drawn()).toEqual([['marker', .4], ['gel', 1], ['last', 1]]);

    vi.mocked(drawStroke).mockClear();
    cache.setContent({ ...content, layerOrder: new Map([['tool:gel', 0], ['tool:highlighter', 1]]),
      layerOpacity: new Map([['tool:gel', 1], ['tool:highlighter', .7]]) });
    paint();
    expect(drawn()).toEqual([['gel', 1], ['last', 1], ['marker', .7]]);

    vi.mocked(drawStroke).mockClear();
    ctx.drawImage.mockClear();
    paint([{ ...marker, id: 'live' }]);
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke, , , , opacity]) => [stroke.id, opacity]))
      .toEqual([['live', .7]]);
    expect(ctx.drawImage).toHaveBeenCalled();
    expect(ctx.drawImage.mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(drawStroke).mock.invocationCallOrder[0]);
  });

  it('uses the live fractional transform across tiled bitmaps without resampling', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: .21, y: .41, zoom: 1.07 };
    const dpr = 1.25;
    setContent(cache, [makeStroke()]);

    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, vi.fn());

    const blits = ctx.drawImage.mock.calls;
    expect(blits).toHaveLength(2);
    expect(blits[0][5] + blits[0][7]).toBe(blits[1][5]);
    for (const [bitmap, sx, sy, sw, sh, x, y, width, height] of blits) {
      const [a, b, c, d, e, f] = bitmap.context.setTransform.mock.calls[0];
      expect([a, b, c, d]).toEqual([camera.zoom * dpr, 0, 0, camera.zoom * dpr]);
      expect([sw, sh]).toEqual([width, height]);
      expect(e + x - sx).toBeCloseTo(camera.x * dpr, 12);
      expect(f + y - sy).toBeCloseTo(camera.y * dpr, 12);
    }

    const firstBitmap = blits[0][0];
    vi.mocked(drawStroke).mockClear();
    const panned = { ...camera, x: camera.x + .04 };
    cache.paint(ctx as unknown as CanvasRenderingContext2D, panned, dpr, camera.zoom, vi.fn());

    expect(ctx.drawImage.mock.calls[2][0]).toBe(firstBitmap);
    expect(firstBitmap.context.clearRect).not.toHaveBeenCalled();
    expect(drawStroke).not.toHaveBeenCalled();
    expect(firstBitmap.context.setTransform.mock.lastCall?.[4] + blits[2][5] - blits[2][1]).toBeCloseTo(panned.x * dpr, 12);
  });

  it('invalidates both tile bounds of a moved stroke and keeps an unrelated bitmap', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 1400;
    const camera = { x: 0, y: 0, zoom: 1 };
    const ink = makeStroke();
    const shifted = (id: string, offset: number) => {
      const points = ink.points.map((point) => ({ ...point, x: point.x + offset }));
      return { ...ink, id, points, bbox: strokeBounds({ ...ink, points }) };
    };
    const fixed = shifted('fixed', 650);
    const layers = new Set(['main']);
    const hidden = new Set<string>();
    const order = new Map([[ink.id, 0], [fixed.id, 1]]);
    const resolveLayer = vi.fn((stroke: Stroke) => stroke.layerId);
    const paint = (strokes: Stroke[]) => {
      resolveLayer.mockClear();
      cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order, layers, hidden, darkPaper: false, resolveLayer });
      expect(resolveLayer).not.toHaveBeenCalledWith(fixed);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, 1, 1, vi.fn());
    };

    paint([shifted(ink.id, -400), fixed]);
    expect(ctx.drawImage.mock.calls.map((call) => call[5])).toEqual([0, 1024]);
    ctx.drawImage.mockClear();
    ctx.clearRect.mockClear();
    vi.mocked(drawStroke).mockClear();

    paint([shifted(ink.id, 130), fixed]);
    expect(ctx.clearRect.mock.calls.map(([x]) => x).sort((a, b) => a - b)).toEqual([96, 626]);
    expect(ctx.drawImage.mock.calls.map((call) => call[5])).toEqual([626]);
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual([ink.id]);
  });

  it('rebuilds only the dirty tile for an erase delta on the same committed array', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: 0, y: 0, zoom: 1 };
    const ink = makeStroke();
    const fixedPoints = ink.points.map((point) => ({ ...point, x: point.x + 100 }));
    const fixed = { ...ink, points: fixedPoints, bbox: strokeBounds({ ...ink, points: fixedPoints }) };
    const points = ink.points.map((point) => ({ ...point, x: point.x - 350 }));
    const original = { ...ink, id: 'original', points, bbox: strokeBounds({ ...ink, points }) };
    const fragmentPoints = [{ ...points[0] }, { ...points[1], x: points[1].x - 10 }];
    const fragment = { ...original, id: 'fragment', points: fragmentPoints,
      bbox: strokeBounds({ ...original, points: fragmentPoints }) };
    const strokes = [original, fixed];
    const index = new StrokeSpatialIndex(strokes);
    const order = new Map([[original.id, 0], [fixed.id, 1]]);
    const content = { strokes, index, order, layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
    const paint = (dirty?: readonly Stroke['bbox'][]) => cache.paint(ctx as unknown as CanvasRenderingContext2D,
      camera, 1, 1, vi.fn(), [], undefined, undefined, dirty);
    cache.setContent(content);
    paint();
    const queries = vi.spyOn(index, 'queryViewport');
    vi.mocked(drawStroke).mockClear();
    ctx.drawImage.mockClear();
    ctx.clearRect.mockClear();

    index.remove(original.id);
    index.insert(fragment);
    order.set(fragment.id, 0);
    paint(cache.setContent(content, { removed: [original], inserted: [fragment] }));

    expect(queries).toHaveBeenCalledOnce();
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual([fragment.id]);
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.drawImage.mock.lastCall![5]).toBeLessThan(512);
    expect(ctx.clearRect.mock.calls.every(([, , width]) => width < 100)).toBe(true);
  });

  it('draws newly committed ink directly while tile geometry is pending', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: .25, y: .5, zoom: 1 };
    const dpr = 1.25;
    const stroke = makeStroke(1801);
    const ready = vi.fn();
    setContent(cache, []);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, ready);

    setContent(cache, [stroke]);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, ready);

    expect(ready).not.toHaveBeenCalled();
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(ctx.setTransform).toHaveBeenCalledWith(dpr, 0, 0, dpr, camera.x * dpr, camera.y * dpr);
    expect(drawStroke).toHaveBeenCalledWith(ctx, stroke, false, true, undefined);
    expect(drawStroke).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());

    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, ready);
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
  });

  it('draws the same V2 fountain tap geometry live and after release', () => {
    const cache = new InkTileCache();
    const ctx = makeContext();
    const baseline = makeStroke();
    const contact: Stroke = { ...baseline, brush: { ...baseline.brush, kind: 'fountain', size: 4 },
      points: baseline.points.map((point, i) => ({ ...point, x: 15 + i, pressure: .05 })) };
    const released = { ...contact, id: 'released' };
    setContent(cache, []);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1,
      vi.fn(), [released, contact], undefined, contact);

    const finals = prepareStrokeGeometry(released, 1);
    const live = prepareStrokeGeometry(contact, 1, { isFinal: false });
    expect(live).toEqual(finals);
    expect(drawStroke).toHaveBeenCalledWith(ctx, released, false, false, finals);
    expect(drawStroke).toHaveBeenCalledWith(ctx, contact, false, false, live);
  });

  it('rasterizes neon glow into the adjacent tile using a blur-sized gutter', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const baseline = makeStroke();
    const brush = { ...baseline.brush, kind: 'neon' as const, size: 13 };
    const points = baseline.points.map((point) => ({ ...point, x: point.x - 50 }));
    const stroke = { ...baseline, brush, points, bbox: strokeBounds({ ...baseline, brush, points }) };
    setContent(cache, [stroke]);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(stroke.points.every(({ x }) => x < 512)).toBe(true);
    expect(stroke.bbox.maxX).toBeGreaterThan(512);
    expect(ctx.drawImage.mock.calls).toHaveLength(2);
    for (const [, gutter] of ctx.drawImage.mock.calls) expect(gutter).toBeGreaterThan(brush.size * 3.9);
    expect(drawStroke).toHaveBeenCalledTimes(2);
  });

  it('counts visible tile candidates once and excludes hidden, transparent and off-tile strokes', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 200;
    const base = makeStroke();
    const points = base.points.map((point) => ({ ...point, x: point.x - 400 }));
    const shown = { ...base, points, bbox: strokeBounds({ ...base, points }) };
    const offTilePoints = base.points.map((point) => ({ ...point, x: point.x + 100 }));
    const outside = { ...base, id: 'outside', points: offTilePoints, bbox: strokeBounds({ ...base, points: offTilePoints }) };
    const strokes = [shown, { ...shown, id: 'hidden' }, { ...shown, id: 'other', layerId: 'other' },
      { ...shown, id: 'transparent', layerId: 'transparent' }, outside];
    cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order: new Map(),
      layers: new Set(['main', 'transparent']), layerOpacity: new Map([['transparent', 0]]),
      hidden: new Set(['hidden']), darkPaper: false });
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(cache.renderStats()).toMatchObject({ indexScanned: 4, indexHit: 1, indexHitRate: .25, drawStrokeCalls: 1,
      raster: { thread: 'main', degraded: true, reasons: ['worker-unavailable'] } });
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual([shown.id]);
  });

  it('queries visible tiles directly without viewport RBush allocations across tail appends, replacements, and pans', () => {
    const cache = new InkTileCache();
    const ctx = makeContext() as unknown as CanvasRenderingContext2D;
    const camera = { x: 0, y: 0, zoom: 1 };
    const base = makeStroke();
    const strokes = Array.from({ length: 5075 }, (_, i) => ({ ...base, id: `ink-${i}` }));
    const index = new StrokeSpatialIndex(strokes);
    const query = vi.spyOn(index, 'queryViewport');
    const order = new Map(strokes.map(({ id }, i) => [id, i]));
    const layers = new Set(['main']);
    const hidden = new Set<string>();
    const content = { strokes, index, order, layers, hidden, darkPaper: false };
    const paint = () => cache.paint(ctx, camera, 1, -1, vi.fn());
    const load = vi.spyOn(RBush.prototype, 'load');
    const insert = vi.spyOn(RBush.prototype, 'insert');
    try {
      cache.setContent(content);
      paint();
      expect(query).toHaveBeenCalledTimes(4);
      expect(load).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      // base straddles tile (0,0) and tile (1,0), so both tiles scan and hit all 5075 strokes.
      expect(cache.renderStats()).toMatchObject({ indexScanned: 10150, indexHit: 10150 });

      const placedAt = (id: string, y: number) => {
        const points = base.points.map((point) => ({ ...point, x: point.x - 350, y }));
        return { ...base, id, points, bbox: strokeBounds({ ...base, points }) };
      };
      const visible = placedAt('visible', 300);
      const outside = placedAt('outside', 900);
      const appended = [visible, outside];
      appended.forEach((stroke, i) => { index.insert(stroke); order.set(stroke.id, strokes.length + i); });
      const next = [...strokes, ...appended];

      query.mockClear();
      load.mockClear();
      insert.mockClear();
      vi.mocked(drawStroke).mockClear();
      cache.setContent({ ...content, strokes: next }, { inserted: appended, removed: [] });
      paint();
      // Tile (0,0) is updated in-place via appendTileStrokes; unsettled partial fallback queries only the small dirty rect.
      expect(query).toHaveBeenCalledOnce();
      expect(load).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      expect(cache.renderStats()).toMatchObject({ indexScanned: 10152, indexHit: 10152 });
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['visible']);

      const replacement = placedAt(visible.id, 950);
      index.insert(replacement);
      query.mockClear();
      load.mockClear();
      cache.setContent({ ...content, strokes: [...strokes, replacement, outside] }, { inserted: [replacement], removed: [visible] });
      paint();
      expect(query).toHaveBeenCalledTimes(3);
      expect(load).not.toHaveBeenCalled();
      expect(cache.renderStats()).toMatchObject({ indexScanned: 10152, indexHit: 10152 });

      query.mockClear();
      load.mockClear();
      camera.y = -600;
      paint();
      expect(query).toHaveBeenCalledTimes(2);
      expect(load).not.toHaveBeenCalled();
      expect(cache.renderStats()).toMatchObject({ indexScanned: 2, indexHit: 2 });
    } finally {
      load.mockRestore();
      insert.mockRestore();
      cache.clear();
    }
  });

  it('uses synchronous main-thread tile rasterization when the worker is unavailable', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', undefined);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const stroke = makeStroke();
    setContent(cache, [stroke]);

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(drawStroke).toHaveBeenCalledWith(expect.any(Object), stroke, false, true, expect.objectContaining({ outlineMode: 'polyline', outlineSubpathsFlat: expect.arrayContaining([expect.any(Float64Array)]) }));
    expect(cache.renderStats()).toMatchObject({ raster: { thread: 'main', degraded: true, reasons: ['worker-unavailable'] } });
    expect(cache.renderStats().drawStrokeCalls).toBeGreaterThan(0);
    expect(ctx.drawImage).toHaveBeenCalled();
  });

  it('preserves a matching mutable tile bitmap and rasterizes only a pure tail append', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', undefined);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 400;
    const original = makeStroke();
    const originalPoints = original.points.map((point) => ({ ...point, x: point.x - 400 }));
    const first = { ...original, id: 'first', points: originalPoints, bbox: strokeBounds({ ...original, points: originalPoints }) };
    const initial = [first];
    const layers = new Set(['main']);
    const hidden = new Set<string>();
    const apply = (strokes: Stroke[], inserted: Stroke[] = []) => cache.setContent({ strokes,
      index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map((stroke, index) => [stroke.id, index])),
      layers, hidden, darkPaper: false }, { removed: [], inserted });
    apply(initial);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    const bitmap = ctx.drawImage.mock.calls[0][0] as TestOffscreenCanvas;
    expect(bitmap.width).toBeGreaterThan(0);

    const nextPoints = original.points.map((point) => ({ ...point, x: point.x - 350 }));
    const appended = { ...original, id: 'appended', points: nextPoints, bbox: strokeBounds({ ...original, points: nextPoints }) };
    const strokes = [...initial, appended];
    apply(strokes, [appended]);
    vi.mocked(drawStroke).mockClear();
    ctx.drawImage.mockClear();

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['appended']);
    expect(ctx.drawImage.mock.calls.some(([drawn]) => drawn === bitmap)).toBe(true);
    expect(bitmap.width).toBeGreaterThan(0);
  });

  it('retains the worker tile pixels and draws only the appended stroke', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const workerBitmap = { width: 576, height: 576, close: vi.fn() } as unknown as ImageBitmap;
    const appendedWorkerBitmap = { width: 576, height: 576, close: vi.fn() } as unknown as ImageBitmap;
    const canRasterize = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const queueRaster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally')
      .mockResolvedValueOnce(workerBitmap).mockResolvedValue(appendedWorkerBitmap);
    try {
      const cache = new InkTileCache();
      const ctx = makeContext();
      ctx.canvas.width = 400;
      const paint = () => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      const original = makeStroke();
      const points = original.points.map((point) => ({ ...point, x: point.x - 400 }));
      const first = { ...original, points, bbox: strokeBounds({ ...original, points }) };
      const appended = { ...first, id: 'appended' };
      const index = new StrokeSpatialIndex([first]);
      const order = new Map([[first.id, 0]]);
      const content = { strokes: [first], index, order, layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
      cache.setContent(content);
      paint();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(queueRaster).toHaveBeenCalledOnce();
      vi.mocked(drawStroke).mockClear();

      ctx.drawImage.mockClear();
      index.insert(appended);
      order.set(appended.id, 1);
      cache.setContent({ ...content, strokes: [first, appended] }, { removed: [], inserted: [appended] });
      paint();

      expect(queueRaster).toHaveBeenCalledOnce();
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual([appended.id]);
      ctx.drawImage.mockClear();
      paint();
      expect(vi.mocked(drawStroke)).toHaveBeenCalledOnce();
      expect(workerBitmap.close).toHaveBeenCalledOnce();
      cache.clear();
    } finally {
      canRasterize.mockRestore();
      queueRaster.mockRestore();
    }
  });

  it('draws a lower-layer edit directly while replacing its stale worker bitmap', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const workerBitmap = { width: 576, height: 576, close: vi.fn() } as unknown as ImageBitmap;
    let finishRaster!: (bitmap: ImageBitmap) => void;
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const queueRaster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally').mockImplementation(() =>
      new Promise((resolve) => { finishRaster = resolve as (bitmap: ImageBitmap) => void; }));
    const cache = new InkTileCache();
    const ctx = makeContext();
    const gel = { ...makeStrokeAt('gel', 100, 100), layerId: 'gel' };
    const highlighter = { ...makeStrokeAt('highlighter', 100, 150), layerId: 'highlighter',
      brush: { ...gel.brush, kind: 'highlighter' as const } };
    const index = new StrokeSpatialIndex([gel]);
    const order = new Map([[gel.id, 0]]);
    const base = { index, order, layers: new Set(['gel', 'highlighter']), hidden: new Set<string>(), darkPaper: false,
      layerOrder: new Map([['highlighter', 0], ['gel', 1]]) };
    try {
      cache.setContent({ ...base, strokes: [gel] });
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      finishRaster(workerBitmap);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const tile = cache['tiles'].values().next().value!;
      expect(tile.bitmap?.canvas).toBe(workerBitmap);

      index.insert(highlighter);
      order.set(highlighter.id, 1);
      cache.setContent({ ...base, strokes: [gel, highlighter] }, { removed: [], inserted: [highlighter] });
      expect(tile.bitmap?.canvas).toBe(workerBitmap);
      expect(tile.stale).toBe(true);
      ctx.drawImage.mockClear();
      const directPass = vi.mocked(drawStroke);
      directPass.mockClear();
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

      expect(queueRaster).toHaveBeenCalledTimes(2);
      expect(ctx.drawImage.mock.calls.some(([bitmap]) =>
        bitmap as unknown as ImageBitmap === workerBitmap)).toBe(false);
      expect(directPass.mock.calls.map(([, stroke]) => stroke)).toEqual([highlighter, gel]);
      expect(tile.bitmap?.canvas).toBe(workerBitmap);
      cache.clear();
    } finally {
      worker.mockRestore();
      queueRaster.mockRestore();
    }
  });

  it.each([true, false])('exits a moved and resized selection without a blink (worker ready: %s)', async (workerReady) => {
    const makeBitmap = () => ({ width: 576, height: 576, close: vi.fn() }) as unknown as ImageBitmap;
    const originalBitmap = makeBitmap();
    const remainingBitmap = makeBitmap();
    const movedBitmap = makeBitmap();
    const finish: ((bitmap: ImageBitmap) => void)[] = [];
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const queueRaster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally')
      .mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.height = 400;
    const ready = vi.fn();
    const original = makeStrokeAt('selected', 100, 100);
    const stationary = makeStrokeAt('stationary', 180, 160);
    const points = original.points.map((point) => ({ ...point, x: (point.x - 100) * 2 + 600 }));
    const moved = { ...original, points, bbox: strokeBounds({ ...original, points }) };
    const focus = new Set([original.id]);
    const paint = (focused?: ReadonlySet<string>) => cache.paint(ctx as unknown as CanvasRenderingContext2D,
      { x: 0, y: 0, zoom: 1 }, 1, 1, ready, [], focused);

    try {
      setContent(cache, [original, stationary]);
      paint();
      finish[0](originalBitmap);
      await Promise.resolve();
      paint();
      paint(focus);
      ready.mockClear();

      setContent(cache, [moved, stationary]);
      paint(focus);

      expect(queueRaster).toHaveBeenCalledTimes(3);
      expect(queueRaster).toHaveBeenNthCalledWith(2, expect.objectContaining({ strokes: [stationary] }));
      expect(queueRaster).toHaveBeenNthCalledWith(3, expect.objectContaining({ strokes: [moved] }));
      const staleTile = cache['tiles'].get('0:0:0');
      const newTile = cache['tiles'].get('0:1:0');
      expect(staleTile).toMatchObject({ bitmap: { canvas: originalBitmap }, stale: true, rasterPending: true });
      expect(newTile).toMatchObject({ needsImmediateFallback: true, rasterPending: true });
      expect(newTile?.bitmap).toBeUndefined();

      if (workerReady) {
        finish[1](remainingBitmap);
        finish[2](movedBitmap);
        await Promise.resolve();
        expect(ready).not.toHaveBeenCalled();
        expect(cache['contentDirty']).toEqual([]);
        expect(staleTile).toMatchObject({ bitmap: { canvas: remainingBitmap }, stale: false, needsImmediateFallback: false });
        expect(newTile).toMatchObject({ bitmap: { canvas: movedBitmap }, needsImmediateFallback: false });
      }

      ctx.drawImage.mockClear();
      ctx.rect.mockClear();
      vi.mocked(drawStroke).mockClear();
      paint();

      const blitted = ctx.drawImage.mock.calls.map(([bitmap]) => bitmap);
      expect(blitted).not.toContain(originalBitmap);
      if (workerReady) {
        expect(blitted).toEqual([remainingBitmap, movedBitmap]);
        expect(drawStroke).not.toHaveBeenCalled();
      } else {
        expect(blitted).toEqual([]);
        expect(ctx.rect).toHaveBeenCalledWith(512, 0, 288, 400);
        expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke)).toEqual([moved, stationary]);
        finish[1](remainingBitmap);
        finish[2](movedBitmap);
        await Promise.resolve();
        expect(ready).toHaveBeenCalledTimes(2);
      }
    } finally {
      worker.mockRestore();
      queueRaster.mockRestore();
      cache.clear();
    }
  });

  it('does not enter synchronous tile fallback while a worker tile is pending', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const queueRaster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally')
      .mockReturnValue(new Promise(() => {}));
    const cache = new InkTileCache();
    const ctx = makeContext();
    const strokes = Array.from({ length: 80 }, (_, index) => makeStrokeAt('worker-' + index, 20, 20));
    setContent(cache, strokes);
    try {
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      expect(queueRaster).toHaveBeenCalledOnce();
      expect(drawStroke).not.toHaveBeenCalled();
      expect(ctx.drawImage).not.toHaveBeenCalled();
      expect(cache['mainThreadRaster']).toBeUndefined();
    } finally {
      worker.mockRestore();
      queueRaster.mockRestore();
      cache.clear();
    }
  });

  it('queues initial hydration after an empty frame without drawing the populated viewport synchronously', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const queueRaster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally')
      .mockReturnValue(new Promise(() => {}));
    const cache = new InkTileCache();
    const ctx = makeContext();
    const paint = () => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    try {
      setContent(cache, []);
      paint();
      setContent(cache, Array.from({ length: 600 }, (_, index) =>
        makeStrokeAt(`hydrated-${index}`, index % 2 ? 100 : 600, 50)));
      paint();
      expect(queueRaster).toHaveBeenCalledTimes(2);
      expect(drawStroke).not.toHaveBeenCalled();
      expect(cache['mainThreadRaster']).toBeUndefined();
    } finally {
      worker.mockRestore();
      queueRaster.mockRestore();
      cache.clear();
    }
  });

  it('bounds initial and subsequent main-thread raster slices when visible geometry exceeds a tiny cache budget', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', undefined);
    const previousMaxBytes = strokeGeometryCache.stats().maxBytes;
    strokeGeometryCache.setMaxBytes(256);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const strokes = Array.from({ length: 1200 }, (_, index) => makeStrokeAt('slice-' + index, 20 + index % 4, 20));
    const ready = vi.fn();
    try {
      setContent(cache, []);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 0.5 }, 1, 0.5, ready);
      setContent(cache, strokes);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 0.5 }, 1, 0.5, ready);
      expect(cache['pending']).toBe(false);
      expect(cache['mainThreadRaster']).toBeDefined();
      const afterFirstSlice = cache['mainThreadRaster']!.next;
      expect(afterFirstSlice).toBeGreaterThan(0);
      expect(afterFirstSlice).toBeLessThan(strokes.length);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 0.5 }, 1, 0.5, ready);
      expect(cache['mainThreadRaster']).toBeDefined();
      expect(cache['mainThreadRaster']!.next).toBeGreaterThan(afterFirstSlice);
      expect(cache['mainThreadRaster']!.next).toBeLessThan(strokes.length);
    } finally {
      cache.clear();
      strokeGeometryCache.setMaxBytes(previousMaxBytes);
    }
  });

  it('retains overlapping device pixels on an integer pan when placement still matches', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    setContent(cache, [makeStroke()]);
    const paint = (x: number) => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x, y: 0, zoom: 1 }, 1, 1, vi.fn());
    paint(0);
    ctx.clearRect.mockClear();
    ctx.drawImage.mockClear();
    vi.mocked(drawStroke).mockClear();

    paint(10);

    expect(ctx.drawImage.mock.calls[0]).toEqual([ctx.canvas, 0, 0, 790, 600, 10, 0, 790, 600]);
    expect(ctx.clearRect.mock.calls).toEqual([[0, 0, 10, 600]]);
    expect(cache.renderStats().repaintPixels).toBe(10 * 600);
    expect(drawStroke).not.toHaveBeenCalled();
  });

  it('retains overlapping pixels on a nearly integer pan and repaints a worker tile that just arrived', async () => {
    const makeBitmap = () => ({ width: 576, height: 576, close: vi.fn() }) as unknown as ImageBitmap;
    const left = makeBitmap();
    const right = makeBitmap();
    const finish: ((bitmap: ImageBitmap) => void)[] = [];
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const queueRaster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally')
      .mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.height = 400;
    const paint = (x: number) => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x, y: 0, zoom: 1 }, 1, 1, vi.fn());

    try {
      setContent(cache, [makeStrokeAt('left', 100, 100), makeStrokeAt('right', 600, 100)]);
      paint(0);
      finish[0](left);
      await Promise.resolve();
      paint(0);
      finish[1](right);
      await Promise.resolve();
      ctx.clearRect.mockClear();
      ctx.drawImage.mockClear();

      paint(10 + 1e-8);

      expect(ctx.drawImage.mock.calls[0]).toEqual([ctx.canvas, 0, 0, 790, 400, 10, 0, 790, 400]);
      expect(ctx.drawImage.mock.calls.map(([bitmap]) => bitmap)).toContain(right);
      expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 10, 400);
      expect(ctx.clearRect).toHaveBeenCalledTimes(2);
      expect(cache.renderStats().repaintPixels).toBeLessThan(800 * 400 / 2);
      expect(drawStroke).not.toHaveBeenCalled();
    } finally {
      worker.mockRestore();
      queueRaster.mockRestore();
      cache.clear();
    }
  });

  it('reorders overlapping strokes in the static tile when committed order changes', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const baseline = makeStroke();
    const points = baseline.points.map((point) => ({ ...point, x: point.x - 400 }));
    const lower = { ...baseline, id: 'lower', points, bbox: strokeBounds({ ...baseline, points }) };
    const upper = { ...lower, id: 'upper', brush: { ...lower.brush, color: '#c04040' } };
    const paint = (strokes: Stroke[], order: Map<string, number>) => {
      cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order, layers: new Set(['main']),
        hidden: new Set(), darkPaper: false });
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    };
    paint([lower, upper], new Map([['lower', 0], ['upper', 1]]));
    vi.mocked(drawStroke).mockClear();

    paint([upper, lower], new Map([['upper', 0], ['lower', 1]]));

    expect(vi.mocked(drawStroke).mock.calls.slice(-2).map(([, stroke]) => stroke.id)).toEqual(['upper', 'lower']);
    expect(cache.renderStats().repaintPixels).toBeGreaterThan(0);
  });

  it('skips reorder scans and array cloning when strokes reference is unchanged', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const base = makeStroke();
    const raw = Array.from({ length: 40 }, (_, i) => {
      const points = base.points.map((point) => ({ ...point, x: 40 + (i % 8) * 60 + (point.x - 500) }));
      return { ...base, id: `s-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    const accessed: (string | symbol)[] = [];
    const strokes = new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator || (typeof prop === 'string' && /^\d+$/.test(prop))) accessed.push(prop);
        return Reflect.get(target, prop, receiver);
      },
    });
    const index = new StrokeSpatialIndex(raw);
    const order = new Map(raw.map((s, i) => [s.id, i]));
    const content = { strokes, index, order, layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };

    cache.setContent(content);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    accessed.length = 0;

    // Erase preview / mask peek style update passing a fresh content object with the same strokes reference
    const dirty = cache.setContent({ ...content }, { removed: [], inserted: [raw[0]] });
    expect(dirty).toEqual([raw[0].bbox]);
    expect(accessed).toEqual([]);

    // No-op / fade removal style update with the same strokes reference
    const noopDirty = cache.setContent({ ...content });
    expect(noopDirty).toEqual([]);
    expect(accessed).toEqual([]);
  });

  it('short-circuits reorder scans on single and batch tail appends and tail removals in O(K)', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const base = makeStroke();
    const makeAt = (id: string, x: number): Stroke => {
      const points = base.points.map((point) => ({ ...point, x: x + (point.x - 500) }));
      return { ...base, id, points, bbox: strokeBounds({ ...base, points }) };
    };
    const track = (arr: Stroke[]) => {
      const reads: (string | symbol)[] = [];
      const proxy = new Proxy(arr, {
        get(target, prop, receiver) {
          if (prop === Symbol.iterator || (typeof prop === 'string' && /^\d+$/.test(prop))) reads.push(prop);
          return Reflect.get(target, prop, receiver);
        },
      });
      return { proxy, reads };
    };

    const initialRaw = Array.from({ length: 30 }, (_, i) => makeAt(`s-${i}`, 20 + i * 10));
    const initial = track(initialRaw);
    const index = new StrokeSpatialIndex(initialRaw);
    const order = new Map(initialRaw.map((s, i) => [s.id, i]));
    const baseContent = { index, order, layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
    cache.setContent({ ...baseContent, strokes: initial.proxy });
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    initial.reads.length = 0;

    // Single-stroke tail append
    const appendedOne = makeAt('s-30', 600);
    index.insert(appendedOne);
    order.set(appendedOne.id, 30);
    const afterOne = track([...initialRaw, appendedOne]);
    const dirtyOne = cache.setContent({ ...baseContent, strokes: afterOne.proxy }, { removed: [], inserted: [appendedOne] });
    expect(dirtyOne).toEqual([appendedOne.bbox]);
    expect(initial.reads).toEqual([]);
    expect(afterOne.reads).toEqual(['30']);

    // Batch tail append
    const batchA = makeAt('s-31', 620);
    const batchB = makeAt('s-32', 640);
    index.insert(batchA);
    index.insert(batchB);
    order.set(batchA.id, 31);
    order.set(batchB.id, 32);
    const afterBatch = track([...initialRaw, appendedOne, batchA, batchB]);
    afterOne.reads.length = 0;
    const dirtyBatch = cache.setContent({ ...baseContent, strokes: afterBatch.proxy }, { removed: [], inserted: [batchA, batchB] });
    expect(dirtyBatch).toEqual([batchA.bbox, batchB.bbox]);
    expect(afterOne.reads).toEqual([]);
    expect(afterBatch.reads).toEqual(['31', '32']);

    // Batch tail removal
    index.remove(batchA.id);
    index.remove(batchB.id);
    order.delete(batchA.id);
    order.delete(batchB.id);
    const afterPop = track([...initialRaw, appendedOne]);
    afterBatch.reads.length = 0;
    const dirtyPop = cache.setContent({ ...baseContent, strokes: afterPop.proxy }, { removed: [batchA, batchB], inserted: [] });
    expect(dirtyPop).toEqual([batchA.bbox, batchB.bbox]);
    expect(afterBatch.reads).toEqual(['31', '32']);
    expect(afterPop.reads).toEqual([]);
  });

  it('falls back to reorder detection for mid-array edits and unrecorded reorders with tail appends', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const baseline = makeStroke();
    const points = baseline.points.map((point) => ({ ...point, x: point.x - 400 }));
    const lower = { ...baseline, id: 'lower', points, bbox: strokeBounds({ ...baseline, points }) };
    const upper = { ...lower, id: 'upper', brush: { ...lower.brush, color: '#c04040' } };
    const extraPoints = baseline.points.map((point) => ({ ...point, x: point.x + 120 }));
    const extra = { ...baseline, id: 'extra', points: extraPoints, bbox: strokeBounds({ ...baseline, points: extraPoints }) };
    const layers = new Set(['main']);
    const hidden = new Set<string>();
    const paint = (strokes: Stroke[], strokeChanges?: { removed: readonly Stroke[]; inserted: readonly Stroke[] }) => {
      const order = new Map(strokes.map((stroke, i) => [stroke.id, i]));
      const dirty = cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order, layers,
        hidden, darkPaper: false }, strokeChanges);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      return dirty;
    };

    // Initial state: [lower, upper]
    paint([lower, upper]);
    vi.mocked(drawStroke).mockClear();

    // Unrecorded reorder + tail append: [upper, lower, extra] must still detect the reorder of lower/upper
    const reorderDirty = paint([upper, lower, extra]);
    expect(reorderDirty).toContainEqual(extra.bbox);
    expect(reorderDirty.some((box) => box === lower.bbox || box === upper.bbox)).toBe(true);
    expect(vi.mocked(drawStroke).mock.calls.filter(([, s]) => s.id === 'upper' || s.id === 'lower').map(([, s]) => s.id))
      .toEqual(['upper', 'lower']);

    // Mid-array insertion: [upper, inserted, lower, extra] must not falsely hit tail fast path
    const midPoints = baseline.points.map((point) => ({ ...point, x: point.x - 400, y: 80 }));
    const mid = { ...baseline, id: 'mid', points: midPoints, bbox: strokeBounds({ ...baseline, points: midPoints }) };
    vi.mocked(drawStroke).mockClear();
    const midDirty = paint([upper, mid, lower, extra], { removed: [], inserted: [mid] });
    expect(midDirty).toContainEqual(mid.bbox);
    expect(vi.mocked(drawStroke).mock.calls.map(([, s]) => s.id)).toEqual(['upper', 'mid', 'lower']);

    // Mid-array removal: [upper, lower, extra]
    vi.mocked(drawStroke).mockClear();
    const removeMidDirty = paint([upper, lower, extra], { removed: [mid], inserted: [] });
    expect(removeMidDirty).toContainEqual(mid.bbox);
    expect(vi.mocked(drawStroke).mock.calls.map(([, s]) => s.id)).toEqual(['upper', 'lower']);
  });


  it.each([1.25, 1.5])('reuses cached tiles with seamless integer edges across fractional pans at DPR %s', (dpr) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 1200;
    const base = makeStroke();
    const translucent = { ...base, id: 'highlighter', brush: { ...base.brush, kind: 'highlighter' as const, opacity: .4 } };
    setContent(cache, [base, translucent]);

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1.07 }, dpr, 1.07, vi.fn());
    const initialBitmaps = ctx.drawImage.mock.calls.map(([bitmap]) => bitmap);
    expect(initialBitmaps).toHaveLength(2);

    for (let step = 1; step <= 6; step++) {
      ctx.drawImage.mockClear();
      vi.mocked(drawStroke).mockClear();
      const camera = { x: step * .37, y: step * -.29, zoom: 1.07 };
      cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, vi.fn());

      expect(drawStroke).not.toHaveBeenCalled();
      expect(cache.renderStats().drawStrokeCalls).toBe(0);
      expect(ctx.drawImage.mock.calls).toHaveLength(2);
      expect(ctx.drawImage.mock.calls.map(([bitmap]) => bitmap)).toEqual(initialBitmaps);
      const [leftTile, rightTile] = ctx.drawImage.mock.calls;
      expect(Number.isInteger(leftTile[5])).toBe(true);
      expect(Number.isInteger(leftTile[7])).toBe(true);
      expect(leftTile[5] + leftTile[7]).toBe(rightTile[5]);
      for (const [bitmap, sx, sy, sw, sh, dx, dy, dw, dh] of ctx.drawImage.mock.calls) {
        const [, , , , e, f] = bitmap.context.setTransform.mock.calls[0];
        expect([sw, sh]).toEqual([dw, dh]);
        expect(e + dx - sx).toBeCloseTo(camera.x * dpr, 10);
        expect(f + dy - sy).toBeCloseTo(camera.y * dpr, 10);
      }
    }
    cache.clear();
  });

  it('blits cached tiles and clips direct fallback only to a single missing pending edge tile', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 1200;
    const baseline = makeStroke();
    const leftPoints = baseline.points.map((point) => ({ ...point, x: point.x - 400 }));
    const leftStroke = { ...baseline, id: 'left', points: leftPoints, bbox: strokeBounds({ ...baseline, points: leftPoints }) };
    const heavyRight = makeStroke(1801);
    const rightPoints = heavyRight.points.map((point) => ({ ...point, x: point.x + 150 }));
    const rightStroke = { ...heavyRight, id: 'right-pending', points: rightPoints,
      bbox: strokeBounds({ ...heavyRight, points: rightPoints }) };
    const ready = vi.fn();
    const layers = new Set(['main']);
    const hidden = new Set<string>();
    const apply = (strokes: Stroke[]) => cache.setContent({
      strokes, index: new StrokeSpatialIndex(strokes),
      order: new Map(strokes.map((stroke, i) => [stroke.id, i])), layers, hidden, darkPaper: false,
    });

    apply([leftStroke]);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, ready);
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    const cachedLeftBitmap = ctx.drawImage.mock.calls[0][0];

    ctx.drawImage.mockClear();
    ctx.rect.mockClear();
    vi.mocked(drawStroke).mockClear();

    apply([leftStroke, rightStroke]);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: .35, y: 0, zoom: 1 }, 1, 1, ready);

    // Left tile blits from cache; only the pending right tile draws directly and is clipped to its tile rect.
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.drawImage.mock.calls[0][0]).toBe(cachedLeftBitmap);
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['right-pending']);
    expect(ctx.rect).toHaveBeenCalledWith(512, 0, 512, 512);
    expect(ctx.clip).toHaveBeenCalled();

    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    ctx.drawImage.mockClear();
    vi.mocked(drawStroke).mockClear();

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: .35, y: 0, zoom: 1 }, 1, 1, ready);
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
    cache.clear();
  });

  it('scale-blits cached tiles during unsettled zoom and re-rasterizes sharp tiles once zoom settles', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const base = makeStroke();
    const points = base.points.map((point) => ({ ...point, x: point.x - 400 }));
    const stroke = { ...base, id: 'tile0', points, bbox: strokeBounds({ ...base, points }) };
    setContent(cache, [stroke]);

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    const settledBitmap = ctx.drawImage.mock.calls[0][0];

    for (const zoom of [.85, .65, .45, .3, .25]) {
      ctx.drawImage.mockClear();
      vi.mocked(drawStroke).mockClear();
      ctx.canvas.width = ctx.canvas.height = Math.floor(512 * zoom);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom }, 1, 1, vi.fn());

      expect(drawStroke).not.toHaveBeenCalled();
      expect(ctx.drawImage).toHaveBeenCalledOnce();
      const [bitmap, , , sw, sh, , , dw, dh] = ctx.drawImage.mock.calls[0];
      expect(bitmap).toBe(settledBitmap);
      expect(sw / dw).toBeCloseTo(1 / zoom, 6);
      expect(sh / dh).toBeCloseTo(1 / zoom, 6);
    }

    // Settle at zoom = 0.25 -> re-rasterizes sharp tile at 0.25 scale and blits 1:1.
    ctx.drawImage.mockClear();
    vi.mocked(drawStroke).mockClear();
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .25 }, 1, .25, vi.fn());

    expect(drawStroke).toHaveBeenCalledOnce();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    const [settledSmallBitmap, , , sw, sh, , , dw, dh] = ctx.drawImage.mock.calls[0];
    expect(settledSmallBitmap).not.toBe(settledBitmap);
    expect([sw, sh]).toEqual([dw, dh]);
    expect(settledSmallBitmap.context.setTransform.mock.calls[0].slice(0, 4)).toEqual([.25, 0, 0, .25]);
    cache.clear();
  });

  it('limits missing tile draws to an overview batch during zoom even when the raster worker is available', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const strokes = [makeStrokeAt('center', 100, 100), makeStrokeAt('margin', -100, 100)];
    setContent(cache, strokes.flatMap((stroke) =>
      Array.from({ length: 1200 }, (_, i) => ({ ...stroke, id: `${stroke.id}-${i}`, engineVersion: 1 }))));
    try {
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .4 }, 1, 1, vi.fn());

      expect(cache.renderStats().drawStrokeCalls).toBe(512);
      expect(ctx.moveTo).toHaveBeenCalledTimes(512);
      expect(ctx.stroke).toHaveBeenCalledOnce();
      expect(drawStroke).not.toHaveBeenCalled();

      let elapsed = 0;
      clock.mockImplementation(() => elapsed);
      ctx.moveTo.mockImplementation(() => { elapsed++; });
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 100, y: 0, zoom: .39 }, 1, 1, vi.fn());
      expect(cache.renderStats().drawStrokeCalls).toBe(4);
      expect(ctx.rect).toHaveBeenCalledWith(0, 0, 100, 399);
    } finally {
      worker.mockRestore();
      clock.mockRestore();
      cache.clear();
    }
  });

  it.each(['parent', 'child'])('rejects an out-of-bounds %s bitmap crop', (fallback) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const pastZoom = fallback === 'parent' ? .5 : 2;
    ctx.canvas.width = ctx.canvas.height = Math.round(256 * pastZoom);
    const stroke = makeStrokeAt('cropped', 100, 100);
    setContent(cache, [stroke]);
    try {
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: pastZoom }, 1, pastZoom, vi.fn());
      expect(ctx.drawImage).toHaveBeenCalledOnce();
      Object.assign(ctx.drawImage.mock.calls[0][0], { width: 40 });
      ctx.drawImage.mockClear();
      vi.mocked(drawStroke).mockClear();
      ctx.canvas.width = ctx.canvas.height = 256;

      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, pastZoom, vi.fn());

      expect(ctx.drawImage).not.toHaveBeenCalled();
      expect(vi.mocked(drawStroke).mock.calls.map(([, drawn]) => drawn)).toEqual([stroke]);
    } finally {
      clock.mockRestore();
      cache.clear();
    }
  });

  it.each([
    { edge: 'start', error: 1e-6, usable: true },
    { edge: 'end', error: 1e-6, usable: true },
    { edge: 'start', error: .5, usable: false },
    { edge: 'end', error: .5, usable: false },
  ])('handles a $error-pixel source overshoot at the $edge of the bitmap', ({ edge, error, usable }) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = ctx.canvas.height = 256;
    const context = ctx as unknown as CanvasRenderingContext2D;
    const zoom = .95;
    setContent(cache, [makeStrokeAt('boundary', 100, 100)]);
    try {
      cache.paint(context, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      const { bitmap } = cache['tiles'].get('0:0:0')!;
      // Move the unscaled source crop to the edge of the cached bitmap.
      bitmap!.gutter = edge === 'start' ? -error : bitmap!.canvas.width - ctx.canvas.width / zoom + error;
      ctx.drawImage.mockClear();

      cache.paint(context, { x: 0, y: 0, zoom }, 1, 1, vi.fn());

      const blit = ctx.drawImage.mock.calls.find(([source]) => (source as unknown) === bitmap!.canvas);
      if (!usable) {
        expect(blit).toBeUndefined();
        return;
      }
      expect(blit).toBeDefined();
      const [source, sx, sy, sw, sh, dx, dy, dw, dh] = blit!;
      expect([dx, dy, dw, dh]).toEqual([0, 0, 256, 256]);
      if (edge === 'start') {
        expect([sx, sy]).toEqual([0, 0]);
        expect(sw).toBeCloseTo(256 / zoom - error, 10);
        expect(sh).toBeCloseTo(256 / zoom - error, 10);
      } else {
        expect(sx).toBeCloseTo(source.width - 256 / zoom + error, 10);
        expect(sy).toBeCloseTo(source.height - 256 / zoom + error, 10);
        expect(sx + sw).toBeLessThanOrEqual(source.width);
        expect(sy + sh).toBeLessThanOrEqual(source.height);
      }
    } finally {
      cache.clear();
    }
  });

  it('draws the latest ink instead of blitting a stale parent', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const before = makeStrokeAt('original', 100, 100);
    const added = makeStrokeAt('added', 100, 150);
    const index = new StrokeSpatialIndex([before]);
    const order = new Map([[before.id, 0]]);
    const content = { strokes: [before], index, order, layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
    cache.setContent(content);
    try {
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .5 }, 1, .5, vi.fn());
      expect(ctx.drawImage).toHaveBeenCalledOnce();
      index.insert(added);
      order.set(added.id, 1);
      cache.setContent({ ...content, strokes: [before, added] }, { inserted: [added], removed: [] });
      ctx.drawImage.mockClear();
      vi.mocked(drawStroke).mockClear();

      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, .5, vi.fn());

      expect(ctx.drawImage).not.toHaveBeenCalled();
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke)).toEqual([before, added]);
    } finally {
      clock.mockRestore();
      cache.clear();
    }
  });

  it.each([true, false])('retains the nearest child bitmaps even when coverage is incomplete (%s)', (complete) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const strokes = Array.from({ length: 16 }, (_, i) =>
      makeStrokeAt(`child-${i}`, 40 + (i % 4) * 128, 40 + Math.floor(i / 4) * 128));
    const paint = (zoom: number, settled: number) =>
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom }, 1, settled, vi.fn());
    setContent(cache, strokes);
    try {
      ctx.canvas.width = ctx.canvas.height = 2048;
      paint(4, 4);
      expect(ctx.drawImage).toHaveBeenCalledTimes(16);
      ctx.drawImage.mockClear();
      ctx.canvas.width = 1024;
      ctx.canvas.height = complete ? 1024 : 512;
      paint(2, 2);
      expect(ctx.drawImage).toHaveBeenCalledTimes(complete ? 4 : 2);
      const nearest = ctx.drawImage.mock.calls.map(([bitmap]) => bitmap);
      ctx.drawImage.mockClear();
      vi.mocked(drawStroke).mockClear();
      ctx.canvas.width = ctx.canvas.height = 512;

      paint(1, 2);

      const draws = ctx.drawImage.mock.calls.map(([bitmap]) => bitmap);
      expect(draws.filter((bitmap) => nearest.includes(bitmap))).toEqual(nearest);
      if (complete) expect(drawStroke).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      cache.clear();
    }
  });

  it.each([
    { afterZoom: { x: 156, y: 117, zoom: .22 }, markerStarts: [100, 300, 750], workerTiles: 1 },
    { afterZoom: { x: -625, y: -105, zoom: 2.5 }, markerStarts: [238, 300, 390], workerTiles: 3 },
  ])('keeps exact marker alpha during a worker-backed transition to $afterZoom.zoom', async ({
    afterZoom, markerStarts, workerTiles,
  }) => {
    vi.stubGlobal('OffscreenCanvas', AlphaCanvas);
    const cache = new InkTileCache();
    const canvas = new AlphaCanvas(800, 600);
    const clearViewport = vi.spyOn(canvas.context, 'clearRect');
    const context = canvas.context as unknown as CanvasRenderingContext2D;
    const markers = markerStarts.map((x) => {
      const stroke = makeStrokeAt(`marker-${x}`, x, 100);
      const brush = { ...stroke.brush, kind: 'highlighter' as const, size: 12, opacity: .4 };
      return { ...stroke, brush, bbox: strokeBounds({ ...stroke, brush }) };
    });
    const drawMarker = (ctx: AlphaContext, stroke: Stroke, opacity = 1) => {
      const [start, end] = stroke.points;
      ctx.fillRect(start.x, start.y - stroke.brush.size / 2, end.x - start.x, stroke.brush.size,
        stroke.brush.opacity * opacity);
    };
    const draw = vi.mocked(drawStroke).mockImplementation((ctx, stroke, _dark, _cache, _geo, opacity) => {
      drawMarker(ctx as unknown as AlphaContext, stroke, opacity);
    });
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(false);
    const finishRasters: (() => void)[] = [];
    const raster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally').mockImplementation(({ tile, strokes }) => {
      const bitmap = Object.assign(new AlphaCanvas(tile.width, tile.height), { close: vi.fn() });
      bitmap.context.setTransform(tile.scale, 0, 0, tile.scale, tile.translateX, tile.translateY);
      strokes.forEach((stroke, i) => drawMarker(bitmap.context, stroke, tile.opacities?.[i]));
      return new Promise((resolve) => {
        finishRasters.push(() => resolve(bitmap as unknown as ImageBitmap));
      });
    });
    const markerAlphas = () => markers.map((stroke) => {
      const { x, y } = stroke.points[0];
      return Math.round(255 * canvas.sample((afterZoom.x + (x + 15) * afterZoom.zoom) * 2,
        (afterZoom.y + y * afterZoom.zoom) * 2));
    });
    const ready = vi.fn();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      setContent(cache, markers);
      cache.paint(context, { x: 0, y: 0, zoom: 1 }, 2, 1, ready);
      expect(markerStarts.slice(0, 2).map((x) => canvas.sample((x + 15) * 2, 200))).toEqual([.4, .4]);
      // The right marker is still on the viewport, but its source tile has been evicted.
      cache['tiles'].delete('1:1:0');
      worker.mockReturnValue(true);

      cache.paint(context, afterZoom, 2, 1, ready);
      expect(markerAlphas()).toEqual([102, 102, 102]);
      const backdrop = cache['zoomBackdrop']?.canvas;
      expect(backdrop).toBeDefined();

      clearViewport.mockClear();
      cache.paint(context, afterZoom, 2, afterZoom.zoom, ready);
      expect(clearViewport).not.toHaveBeenCalled();
      const deferred = [...cache['frame']!.deferred];
      expect(deferred).toHaveLength(workerTiles);
      expect(deferred.filter((tile) => tile.rasterPending)).toHaveLength(1);
      expect(markerAlphas()).toEqual([102, 102, 102]);
      expect(cache['zoomBackdrop']?.canvas).toBe(backdrop);
      expect(ready).not.toHaveBeenCalled();

      for (let completed = 1; completed <= workerTiles; completed++) {
        expect(raster).toHaveBeenCalledTimes(completed);
        expect(finishRasters).toHaveLength(1);
        finishRasters.shift()!();
        await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(completed));
        cache.paint(context, afterZoom, 2, afterZoom.zoom, ready);
        expect(markerAlphas()).toEqual([102, 102, 102]);
      }
      expect(cache['frame']?.deferred.size).toBe(0);
      expect(cache['zoomBackdrop']).toBeUndefined();
      expect(backdrop!.width * backdrop!.height).toBe(0);
    } finally {
      cache.clear();
      clock.mockRestore();
      raster.mockRestore();
      worker.mockRestore();
      clearViewport.mockRestore();
      draw.mockReset();
    }
  });

  it.each([
    { start: 1, end: 1 + 1e-10, reused: true },
    { start: .75, end: .75 - 1e-10, reused: false },
  ])('handles a subpixel zoom change from $start to $end (cached raster reused: $reused)', ({ start, end, reused }) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const context = ctx as unknown as CanvasRenderingContext2D;
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(false);
    const raster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally').mockImplementation(() => new Promise(() => {}));
    try {
      setContent(cache, [makeStrokeAt('ink', 100, 100)]);
      cache.paint(context, { x: 0, y: 0, zoom: start }, 2, start, vi.fn());
      const bitmap = ctx.drawImage.mock.lastCall![0];
      ctx.drawImage.mockClear();
      vi.mocked(drawStroke).mockClear();
      worker.mockReturnValue(true);

      cache.paint(context, { x: 0, y: 0, zoom: end }, 2, end, vi.fn());

      if (reused) {
        expect(raster).not.toHaveBeenCalled();
        expect(ctx.drawImage.mock.calls.map(([source]) => source)).toEqual([bitmap]);
        expect(drawStroke).not.toHaveBeenCalled();
      } else {
        expect(raster).toHaveBeenCalledOnce();
      }
    } finally {
      cache.clear();
      worker.mockRestore();
      raster.mockRestore();
    }
  });

  it.each(['clear', 'content edit', 'focus'])('releases the zoom backdrop on %s', (exit) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext() as unknown as CanvasRenderingContext2D;
    const camera = { x: 0, y: 0, zoom: 1 };
    const zooming = { ...camera, zoom: .5 };
    setContent(cache, [makeStrokeAt('ink', 100, 100)]);
    try {
      cache.paint(ctx, camera, 1, 1, vi.fn());
      expect(cache['zoomBackdrop']).toBeUndefined();
      cache['tiles'].delete('0:0:0');
      cache.paint(ctx, zooming, 1, 1, vi.fn());
      const backdrop = cache['zoomBackdrop']?.canvas;
      expect(backdrop?.width).toBe(800);

      if (exit === 'clear') cache.clear();
      else if (exit === 'content edit') setContent(cache, [makeStrokeAt('different', 150, 100)]);
      else cache.paint(ctx, zooming, 1, 1, vi.fn(), [], new Set(['ink']));

      expect(cache['zoomBackdrop']).toBeUndefined();
      expect([backdrop?.width, backdrop?.height]).toEqual([0, 0]);
    } finally {
      cache.clear();
    }
  });

  it('releases the zoom backdrop 2.5 seconds after the last zoom frame', () => {
    vi.useFakeTimers();
    const fullscreenCanvases: TestOffscreenCanvas[] = [];
    vi.stubGlobal('OffscreenCanvas', class extends TestOffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (width === 800 && height === 600) fullscreenCanvases.push(this);
      }
    });
    const cache = new InkTileCache();
    const ctx = makeContext() as unknown as CanvasRenderingContext2D;
    const paint = (zoom: number) => cache.paint(ctx, { x: 0, y: 0, zoom }, 1, 1, vi.fn());
    setContent(cache, [makeStrokeAt('ink', 100, 100)]);
    try {
      paint(1);
      paint(.5);
      const [backdrop] = fullscreenCanvases;
      expect(backdrop?.width).toBe(800);
      vi.advanceTimersByTime(2000);
      paint(.45);
      expect(fullscreenCanvases).toHaveLength(1);
      vi.advanceTimersByTime(2499);
      expect(backdrop?.width).toBe(800);
      vi.advanceTimersByTime(1);
      expect([backdrop?.width, backdrop?.height]).toEqual([0, 0]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cache.clear();
      vi.useRealTimers();
    }
  });

  it('draws settled ink at exact resolution when viewport size prevents rasterization', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const stroke = makeStrokeAt('sharp', 100, 100);
    setContent(cache, [stroke]);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .5 }, 1, .5, vi.fn());
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    ctx.drawImage.mockClear();
    ctx.setTransform.mockClear();
    vi.mocked(drawStroke).mockClear();
    ctx.canvas.width = ctx.canvas.height = 8192;

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(cache.renderStats().canRasterize).toBe(false);
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(ctx.setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
    expect(vi.mocked(drawStroke).mock.calls.map(([, drawn]) => drawn)).toEqual([stroke]);
    cache.clear();
  });

  it('buckets geometry LOD below 0.75, caches fallback geometry, and avoids monotonic queryPadding clears', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const base = makeStroke(10);
    const points = base.points.map((point) => ({ ...point, x: point.x - 400 }));
    const stroke = { ...base, id: 'lod-stroke', points, bbox: strokeBounds({ ...base, points }) };
    setContent(cache, [stroke]);

    // Both paints expose ink in the same LOD bucket. The second reveals the stroke's right end.
    ctx.canvas.width = 78;
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .68 }, 1, 1, vi.fn());
    const firstGeometry = vi.mocked(drawStroke).mock.calls[0]?.[4];
    expect(firstGeometry).toBeDefined();

    vi.mocked(drawStroke).mockClear();
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .55 }, 1, 1, vi.fn());
    const secondGeometry = vi.mocked(drawStroke).mock.calls[0]?.[4];
    expect(secondGeometry).toBe(firstGeometry);

    // Rasterize at zoom = 1, zoom out to 0.25 and back to 1 without clearing valid tiles or inflating padding permanently.
    ctx.canvas.width = 800;
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    const fullZoomBitmap = ctx.drawImage.mock.lastCall![0];

    ctx.drawImage.mockClear();
    vi.mocked(drawStroke).mockClear();
    ctx.canvas.width = ctx.canvas.height = 128;
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .25 }, 1, 1, vi.fn());
    expect(drawStroke).not.toHaveBeenCalled();
    expect(ctx.drawImage.mock.calls[0][0]).toBe(fullZoomBitmap);

    ctx.drawImage.mockClear();
    vi.mocked(drawStroke).mockClear();
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    expect(drawStroke).not.toHaveBeenCalled();
    expect(ctx.drawImage.mock.calls[0][0]).toBe(fullZoomBitmap);
    cache.clear();
  });

  it('reuses cached tiles on 1000-stroke fractional pan and unsettled zoom-out with zero redundant stroke draws', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 1000;
    ctx.canvas.height = 750;
    const base = makeStroke(6);
    const strokes = Array.from({ length: 1000 }, (_, i) => {
      const ox = (i % 40) * 18;
      const oy = Math.floor(i / 40) * 24;
      const points = base.points.map((point) => ({ ...point, x: ox + (point.x - 500) * .3, y: oy + (point.y - 30) }));
      return { ...base, id: `s-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    setContent(cache, strokes);

    // Warm up at zoom = 1, DPR = 1.25 (drain async geometry batches until all visible tiles rasterize).
    const ready = vi.fn();
    for (let attempt = 0; attempt < 10; attempt++) {
      ready.mockClear();
      ctx.drawImage.mockClear();
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1.25, 1, ready);
      if (ctx.drawImage.mock.calls.length >= 4) break;
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    }
    expect(ctx.drawImage).toHaveBeenCalledTimes(4);

    // Fractional pan within cached tiles -> 0 stroke draws.
    vi.mocked(drawStroke).mockClear();
    for (let i = 1; i <= 10; i++) {
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -i * 1.35, y: -i * .85, zoom: 1 }, 1.25, 1, vi.fn());
      expect(cache.renderStats().drawStrokeCalls).toBe(0);
    }
    expect(drawStroke).not.toHaveBeenCalled();

    // The zoomed viewport stays within the four warmed tiles' combined coverage.
    for (const zoom of [.9, .75, .65, .5, .35, .25]) {
      ctx.canvas.width = ctx.canvas.height = Math.floor(1024 * zoom * 1.25);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom }, 1.25, 1, vi.fn());
      expect(cache.renderStats().drawStrokeCalls).toBe(0);
    }
    expect(drawStroke).not.toHaveBeenCalled();
    cache.clear();
  });

  it('preserves cached tiles when layerOpacity changes only for layers outside the band', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: 0, y: 0, zoom: 1 };
    const gel = { ...makeStroke(), id: 'gel', layerId: 'tool:gel' };
    const strokes = [gel];
    const index = new StrokeSpatialIndex(strokes);
    const order = new Map([[gel.id, 0]]);
    const layerOrder = new Map([['tool:highlighter', 0], ['tool:gel', 1]]);
    const base = { strokes, index, order, layers: new Set(['tool:gel']), layerOrder, hidden: new Set<string>(), darkPaper: false };
    cache.setContent({ ...base, layerOpacity: new Map([['tool:highlighter', 1], ['tool:gel', 0.8]]) });
    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, 1, 1, vi.fn());
    const initialEntries = cache.stats().entries;
    expect(initialEntries).toBeGreaterThan(0);
    vi.mocked(drawStroke).mockClear();
    cache.setContent({ ...base, layers: new Set(['tool:gel']), layerOpacity: new Map([['tool:highlighter', 0.25], ['tool:gel', 0.8]]) });
    expect(cache.stats().entries).toBe(initialEntries);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, 1, 1, vi.fn());
    expect(drawStroke).not.toHaveBeenCalled();
    cache.setContent({ ...base, layers: new Set(['tool:gel']), layerOpacity: new Map([['tool:highlighter', 0.25], ['tool:gel', 0.5]]) });
    expect(cache.stats().entries).toBe(0);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, 1, 1, vi.fn());
    expect(drawStroke).toHaveBeenCalled();
    expect(vi.mocked(drawStroke).mock.calls.every(([, stroke, , , , opacity]) => stroke.id === 'gel' && opacity === 0.5)).toBe(true);
    cache.clear();
  });

  it('trims offscreen and older active tiles on idle while pinning current viewport bitmaps', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const active = new InkTileCache();
    const offscreen = new InkTileCache();
    const unregisterActive = registerTileCache(active, vi.fn());
    const unregisterOffscreen = registerTileCache(offscreen, vi.fn());
    const ctx = makeContext();
    ctx.canvas.width = ctx.canvas.height = 2048;
    const paint = (cache: InkTileCache, x: number) => cache.paint(
      ctx as unknown as CanvasRenderingContext2D, { x, y: 0, zoom: 1 }, 1, 1, vi.fn(),
    );
    const viewportOrigins = [0, 4096, 8192];
    setContent(active, viewportOrigins.flatMap((origin) => Array.from({ length: 16 }, (_, i) =>
      makeStrokeAt(`ink-${origin}-${i}`, origin + (i % 4) * 512 + 100, Math.floor(i / 4) * 512 + 100))));
    setContent(offscreen, [makeStrokeAt('offscreen', 100, 100)]);
    try {
      paint(offscreen, 0);
      const offscreenBytes = offscreen.stats().bytes;
      expect(offscreenBytes).toBeGreaterThan(0);
      setTileCacheVisibility(offscreen, true);
      for (const origin of viewportOrigins) {
        ctx.drawImage.mockClear();
        paint(active, -origin);
      }

      const activeBytes = active.stats().bytes;
      const visible = ctx.drawImage.mock.calls.map(([bitmap]) => bitmap);
      expect(visible).toHaveLength(16);
      expect(visible.every((bitmap) => bitmap.width > 0)).toBe(true);
      expect(activeBytes / 4).toBeGreaterThan(12_000_000);
      expect(canvasMemoryGovernor.snapshot().subsystems).toMatchObject({
        'ink-tile-caches-active': { bytes: activeBytes * 2 },
        'ink-tile-caches-offscreen': { bytes: offscreenBytes * 2 },
      });

      vi.advanceTimersByTime(14_999);
      expect(active.stats().bytes).toBe(activeBytes);
      expect(offscreen.stats().bytes).toBe(offscreenBytes);
      vi.advanceTimersByTime(1);
      expect(offscreen.stats().bytes).toBe(0);
      expect(active.stats().bytes / 4).toBeLessThanOrEqual(12_000_000);
      expect(visible.every((bitmap) => bitmap.width > 0)).toBe(true);
      ctx.drawImage.mockClear();
      active.invalidateSurface();
      paint(active, -viewportOrigins[2]);
      expect(ctx.drawImage.mock.calls.map(([bitmap]) => bitmap)).toEqual(visible);
    } finally {
      unregisterActive();
      unregisterOffscreen();
      canvasMemoryGovernor.trimIdleOffViewport();
      vi.useRealTimers();
    }
  });

  it('keeps cache allocations below the global budget for the adaptive tile fixture', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const coords = [
      ...Array.from({ length: 8 }, (_, i) => [130, 140 + i * 55, 600, 140 + i * 55] as const),
      ...Array.from({ length: 8 }, (_, i) => [140 + i * 55, 130, 140 + i * 55, 600] as const),
    ];
    const strokes: Stroke[] = coords.map(([x, y, endX, endY], i) => {
      const base = makeStroke();
      const points = [
        { ...base.points[0], x, y },
        { ...base.points[1], x: endX, y: endY },
      ];
      return { ...base, id: `s-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    const fillCache = (cache: InkTileCache) => {
      const ctx = makeContext();
      ctx.canvas.width = 512 * 5;
      ctx.canvas.height = 512 * 5;
      setContent(cache, strokes);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
    };

    const visibleCaches = Array.from({ length: 4 }, () => new InkTileCache());
    const offscreenCaches = [new InkTileCache(), new InkTileCache()];
    const cleanups: (() => void)[] = [];
    try {
      for (const cache of visibleCaches) {
        cleanups.push(registerTileCache(cache, vi.fn(), false));
        fillCache(cache);
      }
      const expectedFullBytes = visibleCaches[0].stats().bytes;
      expect(expectedFullBytes).toBeGreaterThan(0);
      expect(expectedFullBytes / 4).toBeLessThanOrEqual(32_000_000);

      for (const cache of offscreenCaches) {
        cleanups.push(registerTileCache(cache, vi.fn(), true));
        fillCache(cache);
      }
      expect(offscreenCaches[0].stats().bytes).toBeLessThan(expectedFullBytes);
      expect(offscreenCaches[1].stats().bytes).toBe(expectedFullBytes);
      for (const cache of visibleCaches) {
        expect(cache.stats().bytes).toBe(expectedFullBytes);
      }
      const totalBytes = [...visibleCaches, ...offscreenCaches].reduce((sum, cache) => sum + cache.stats().bytes, 0);
      expect(totalBytes / 4).toBeLessThanOrEqual(64_000_000);
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('retains visible adaptive tiles while total allocations fit the global budget', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const coords = [
      ...Array.from({ length: 8 }, (_, i) => [130, 140 + i * 55, 600, 140 + i * 55] as const),
      ...Array.from({ length: 8 }, (_, i) => [140 + i * 55, 130, 140 + i * 55, 600] as const),
    ];
    const strokes: Stroke[] = coords.map(([x, y, endX, endY], i) => {
      const base = makeStroke();
      const points = [
        { ...base.points[0], x, y },
        { ...base.points[1], x: endX, y: endY },
      ];
      return { ...base, id: `lru-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    const fillCache = (cache: InkTileCache) => {
      const ctx = makeContext();
      ctx.canvas.width = 512 * 5;
      ctx.canvas.height = 512 * 5;
      setContent(cache, strokes);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
      return ctx;
    };

    let clock = 100;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const caches = Array.from({ length: 5 }, () => new InkTileCache());
    const cleanups: (() => void)[] = [];
    try {
      const contexts = caches.slice(0, 4).map((cache) => {
        clock += 100;
        cleanups.push(registerTileCache(cache, vi.fn(), false));
        return fillCache(cache);
      });
      const fullBytes = caches[0].stats().bytes;
      expect(fullBytes).toBeGreaterThan(0);
      expect(fullBytes / 4).toBeLessThanOrEqual(32_000_000);

      // Re-use the earliest-mounted cache (caches[0]) so caches[1] becomes the LRU visible cache.
      clock += 100;
      caches[0].paint(contexts[0] as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());

      // A fifth visible cache still fits the shared pixel budget.
      clock += 100;
      cleanups.push(registerTileCache(caches[4], vi.fn(), false));
      fillCache(caches[4]);

      for (const cache of caches) {
        expect(cache.stats().bytes).toBe(fullBytes);
      }
    } finally {
      now.mockRestore();
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('keeps recent offscreen and visible tile caches while under the global budget', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const coords = [
      ...Array.from({ length: 8 }, (_, i) => [130, 140 + i * 55, 600, 140 + i * 55] as const),
      ...Array.from({ length: 8 }, (_, i) => [140 + i * 55, 130, 140 + i * 55, 600] as const),
    ];
    const strokes: Stroke[] = coords.map(([x, y, endX, endY], i) => {
      const base = makeStroke();
      const points = [
        { ...base.points[0], x, y },
        { ...base.points[1], x: endX, y: endY },
      ];
      return { ...base, id: `off-lru-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    const fillCache = (cache: InkTileCache) => {
      const ctx = makeContext();
      ctx.canvas.width = 512 * 5;
      ctx.canvas.height = 512 * 5;
      setContent(cache, strokes);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
      return ctx;
    };

    let clock = 100;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const visible = Array.from({ length: 3 }, () => new InkTileCache());
    const offscreenOlder = new InkTileCache();
    const offscreenNewer = new InkTileCache();
    const cleanups: (() => void)[] = [];
    try {
      for (const cache of visible.slice(0, 2)) {
        clock += 100;
        cleanups.push(registerTileCache(cache, vi.fn(), false));
        fillCache(cache);
      }
      const fullBytes = visible[0].stats().bytes;

      clock += 100;
      cleanups.push(registerTileCache(offscreenNewer, vi.fn(), false));
      const newerCtx = fillCache(offscreenNewer);

      clock += 100;
      cleanups.push(registerTileCache(offscreenOlder, vi.fn(), false));
      fillCache(offscreenOlder);

      // Refresh offscreenNewer so offscreenOlder is the LRU offscreen cache, then move both offscreen.
      clock += 100;
      offscreenNewer.paint(newerCtx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
      setTileCacheVisibility(offscreenNewer, true);
      setTileCacheVisibility(offscreenOlder, true);

      // Five caches fit within the shared pixel budget.
      clock += 100;
      cleanups.push(registerTileCache(visible[2], vi.fn(), false));
      fillCache(visible[2]);

      expect(offscreenOlder.stats().bytes).toBe(fullBytes);
      expect(offscreenNewer.stats().bytes).toBe(fullBytes);
      for (const cache of visible) expect(cache.stats().bytes).toBe(fullBytes);
    } finally {
      now.mockRestore();
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('populates full tile bounds without viewport clipping and preserves edge tiles across 20 pan steps', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 300;
    ctx.canvas.height = 300;
    const inside = makeStrokeAt('inside', 60, 60);
    const edgeOffViewport = makeStrokeAt('edge-off-viewport', 420, 60);
    const strokes = [inside, edgeOffViewport];
    const index = new StrokeSpatialIndex(strokes);
    const query = vi.spyOn(index, 'queryViewport');
    const load = vi.spyOn(RBush.prototype, 'load');
    cache.setContent({
      strokes, index, order: new Map(strokes.map((stroke, i) => [stroke.id, i])),
      layers: new Set(['main']), hidden: new Set(), darkPaper: false,
    });
    try {
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      // Full-tile query must include edgeOffViewport even though it lies outside the 300px viewport.
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['inside', 'edge-off-viewport']);
      expect(ctx.drawImage).toHaveBeenCalledOnce();
      const warmedBitmap = ctx.drawImage.mock.calls[0][0];

      query.mockClear();
      load.mockClear();
      vi.mocked(drawStroke).mockClear();

      // Pan 20 steps across tile (0,0) exposing x = 300..500 without entering a new tile key.
      for (let step = 1; step <= 20; step++) {
        ctx.drawImage.mockClear();
        cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -step * 10.25, y: 0, zoom: 1 }, 1, 1, vi.fn());
        expect(ctx.drawImage).toHaveBeenCalledOnce();
        expect(ctx.drawImage.mock.calls[0][0]).toBe(warmedBitmap);
        expect(cache.renderStats().drawStrokeCalls).toBe(0);
      }
      expect(query).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      expect(drawStroke).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
      cache.clear();
    }
  });

  it('refreshes tile strokes when padding expands on zoom-out and avoids re-querying on zoom-in', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 300;
    ctx.canvas.height = 300;
    const center = makeStrokeAt('center', 100, 100);
    const base = makeStroke();
    const padPoints = [{ ...base.points[0], x: -32, y: 100 }, { ...base.points[1], x: -4, y: 100 }];
    const rawPadBBox = strokeBounds({ ...base, points: padPoints });
    const shiftX = -1.5 - rawPadBBox.maxX;
    const shiftedPadPoints = padPoints.map((point) => ({ ...point, x: point.x + shiftX }));
    const inExpandedPadding = { ...base, id: 'pad-edge', points: shiftedPadPoints, bbox: strokeBounds({ ...base, points: shiftedPadPoints }) };
    const strokes = [center, inExpandedPadding];
    const index = new StrokeSpatialIndex(strokes);
    const query = vi.spyOn(index, 'queryViewport');
    cache.setContent({
      strokes, index, order: new Map(strokes.map((stroke, i) => [stroke.id, i])),
      layers: new Set(['main']), hidden: new Set(), darkPaper: false,
    });
    try {
      // screenScale = 1 -> level 0, padding = 1 (tileBounds minX = -1). pad-edge maxX = -1.5 < -1.
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['center']);

      // Zoom out within level 0 to screenScale = 0.75 -> padding = 2 (tileBounds minX = -2). pad-edge maxX = -1.5 >= -2.
      query.mockClear();
      vi.mocked(drawStroke).mockClear();
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: .75 }, 1, .75, vi.fn());
      expect(query).toHaveBeenCalledOnce();
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['center', 'pad-edge']);

      // Zoom back in to screenScale = 1 -> padding = 1 < tile.padding (2), so no re-query is needed.
      query.mockClear();
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
      expect(query).not.toHaveBeenCalled();
    } finally {
      cache.clear();
    }
  });

  it('draws pen-lift edits immediately with zero blank frame even when the tile bitmap is evicted or worker-pending', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const worker = vi.spyOn(rasterClient, 'canRasterizeInWorker').mockReturnValue(true);
    const finish: Array<(bitmap: ImageBitmap | undefined) => void> = [];
    const queueRaster = vi.spyOn(rasterClient, 'rasterizeInkTileIncrementally')
      .mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
    const cache = new InkTileCache();
    const ctx = makeContext();
    const first = makeStrokeAt('pen-1', 40, 40);
    const second = makeStrokeAt('pen-2', 60, 60);
    const ready = vi.fn();
    const paint = () => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, ready);
    try {
      setContent(cache, []);
      paint();
      vi.mocked(drawStroke).mockClear();
      setContent(cache, [first]);
      paint();
      expect(queueRaster).toHaveBeenCalledTimes(1);
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke)).toEqual([first]);
      const tile = cache['tiles'].get('0:0:0')!;
      expect(tile.bitmap).toBeUndefined();
      expect(tile.needsImmediateFallback).toBe(true);

      vi.mocked(drawStroke).mockClear();
      setContent(cache, [first, second]);
      paint();
      const updatedTile = cache['tiles'].get('0:0:0')!;
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke)).toEqual([second]);
      expect(updatedTile.needsImmediateFallback).toBe(true);

      const staleBitmap = { width: 576, height: 576, close: vi.fn() } as unknown as ImageBitmap;
      const freshBitmap = { width: 576, height: 576, close: vi.fn() } as unknown as ImageBitmap;
      finish[0](staleBitmap);
      await Promise.resolve();
      expect(staleBitmap.close).toHaveBeenCalledOnce();
      expect(updatedTile.bitmap).toBeUndefined();

      paint();
      expect(queueRaster).toHaveBeenCalledTimes(2);
      finish[1](freshBitmap);
      await Promise.resolve();
      expect(updatedTile.bitmap?.canvas).toBe(freshBitmap);
      expect(updatedTile.needsImmediateFallback).toBe(false);

      // Simulate bitmap evicted while tile entry remains in cache, then a 3rd stroke arrives on pen-lift
      updatedTile.bitmap = undefined;
      const third = makeStrokeAt('pen-3', 80, 80);
      vi.mocked(drawStroke).mockClear();
      setContent(cache, [first, second, third]);
      paint();
      const afterEvictTile = cache['tiles'].get('0:0:0')!;
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke)).toEqual([first, second, third]);
      expect(afterEvictTile.needsImmediateFallback).toBe(true);
      const thirdBitmap = { width: 576, height: 576, close: vi.fn() } as unknown as ImageBitmap;
      finish[2](thirdBitmap);
      await Promise.resolve();
      expect(afterEvictTile.bitmap?.canvas).toBe(thirdBitmap);
      expect(afterEvictTile.needsImmediateFallback).toBe(false);

      ctx.drawImage.mockClear();
      vi.mocked(drawStroke).mockClear();
      paint();
      expect(ctx.drawImage).toHaveBeenCalledWith(thirdBitmap, 32, 32, 512, 512, 0, 0, 512, 512);
      expect(drawStroke).not.toHaveBeenCalled();
    } finally {
      worker.mockRestore();
      queueRaster.mockRestore();
      cache.clear();
    }
  });
});
