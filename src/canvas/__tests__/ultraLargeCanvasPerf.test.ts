import RBush from 'rbush';
import { afterEach, expect, it, vi } from 'vitest';
import { updateLayerPanelStats } from '../../components/layerPanelStats';
import { collectLeftExpressionStrokes, detectTrailingEquals, isPotentialEqualsStroke } from '../../engine/handwrittenMath';
import { newDocument } from '../../store/library';
import { createClipSpatialLink, indexSpatialLinks, reconcileSpatialLinksAfterTargetEdit } from '../../store/spatialLinks';
import { useInkStore } from '../../store/useInkStore';
import type { BrushPreset, LayerMeta, PdfClipCard, Stroke } from '../../types/ink';
import { CanvasStrokeIndex } from '../canvasStrokeIndex';
import { InkTileCache } from '../tileCache';
import { cullCanvasObjects } from '../objectCulling';

vi.mock('../strokeRenderer', async (importOriginal) => ({
  ...await importOriginal<typeof import('../strokeRenderer')>(), drawStroke() {},
}));

const layer: LayerMeta = { id: 'main', name: 'Main', visible: true, locked: false, opacity: 1 };
const layers = [layer];
const doc = { ...newDocument('board', 'Ultra-large canvas benchmark', 'ultra-perf'), layers };
const targetId = `board:${doc.id}` as const;
const authorUserId = 'benchmark-author';
const brush: BrushPreset = { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: .4 };
const sourceRect = { minX: 0, minY: 0, maxX: 100, maxY: 60 };
const clipCount = 2_000;
const sampleCount = 11;
const noop = () => {};

function stroke(id: string, x: number, y: number, stepX = 0, stepY = 8): Stroke {
  const point = (i: number) => ({ x: x + i * stepX, y: y + i * stepY, pressure: .6, tiltX: 0, tiltY: 0, timestamp: i });
  return {
    id, targetId, layerId: layer.id, authorUserId, brush,
    points: [point(0), point(1), point(2), point(3)],
    bbox: {
      minX: Math.min(x, x + 3 * stepX) - 1, minY: Math.min(y, y + 3 * stepY) - 1,
      maxX: Math.max(x, x + 3 * stepX) + 1, maxY: Math.max(y, y + 3 * stepY) + 1,
    },
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
}

function fixture(strokeCount: number) {
  const start = performance.now();
  const expression = [
    stroke('one', 12, 12, 0, 8),
    stroke('plus-horizontal', 24, 24, 4, 0),
    stroke('plus-vertical', 30, 18, 0, 4),
    stroke('second-one', 46, 12, 0, 8),
  ];
  const upperBar = stroke('equals-top', 58, 19, 6, 0);
  const lowerBar = stroke('equals-bottom', 58, 27, 6, 0);
  // Keep the expression and a populated visible tile identical at both canvas sizes.
  const localInk = Array.from({ length: 64 }, (_, i) => stroke(`local-${i}`, 10 + i, 100, 1, 0));
  const distantCount = strokeCount - localInk.length - expression.length - 2;
  // Share immutable geometry within each distant cluster to keep fixture setup cheap.
  const strokesPerLocation = 32;
  const locations = Array.from({ length: Math.ceil(distantCount / strokesPerLocation) }, (_, i) =>
    stroke('', 1_000 + (i % 500) * 32, 1_000 + Math.floor(i / 500) * 32));
  const strokes = new Array<Stroke>(strokeCount);
  const localStart = Math.floor(distantCount / 2);
  const local = [...localInk, ...expression, upperBar];
  for (let i = 0; i < local.length; i++) strokes[localStart + i] = local[i];
  for (let i = 0; i < distantCount; i++) {
    const location = locations[Math.floor(i / strokesPerLocation)];
    const position = i < localStart ? i : i + local.length;
    strokes[position] = { ...location, id: `distant-${i}`, layerId: 'other-ink' };
  }
  // The matcher must skip unrelated ink committed between the two equals bars.
  strokes[strokeCount - 1] = lowerBar;
  const clips = Array.from({ length: clipCount }, (_, i): PdfClipCard => ({
    id: `clip-${i}`, targetId, sourceDocId: 'benchmark-pdf', sourcePage: 1, sourceRect,
    imageDataUrl: '', x: i * 120, y: 1_000, width: 100, height: 60, createdAt: 1,
  }));
  const links = clips.map((clip) => createClipSpatialLink(doc.id, clip, doc.id));
  return { strokes, clips, links, expression, lowerBar, localInk, buildMs: performance.now() - start };
}

function timer() {
  const samples: number[] = [];
  return {
    measure<T>(operation: () => T): T {
      const start = performance.now();
      const result = operation();
      samples.push(performance.now() - start);
      return result;
    },
    median() {
      return [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
    },
  };
}

function monitorReads<T extends object, K extends keyof T>(item: T, key: K, read: () => void): void {
  const value = item[key];
  Object.defineProperty(item, key, {
    configurable: true, enumerable: true, get() { read(); return value; },
  });
}

function canvasContext(canvas: { width: number; height: number }) {
  return {
    canvas, resetTransform: noop, clearRect: noop, setTransform: noop, save: noop,
    restore: noop, beginPath: noop, rect: noop, clip: noop, drawImage: noop, moveTo: noop, lineTo: noop, stroke: noop,
  } as unknown as CanvasRenderingContext2D;
}

class BenchOffscreenCanvas {
  constructor(public width: number, public height: number) {}
  getContext() { return canvasContext(this); }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

it.each([5_000, 200_000])('bounds hot-path work at %i strokes and 2,000 linked clips', async (strokeCount) => {
  const { strokes, clips, links, expression, lowerBar, localInk, buildMs } = fixture(strokeCount);
  let linkReads = 0;
  const observedLinks = new Proxy(links, {
    get(list, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) linkReads++;
      return Reflect.get(list, key, receiver);
    },
  });
  indexSpatialLinks(observedLinks);
  const clipsByTarget = { [targetId]: clips };
  const strokesByTarget = { [targetId]: strokes };
  let targetStrokeReads = 0;
  monitorReads(strokesByTarget, targetId, () => { targetStrokeReads++; });
  const collections = { clipsByTarget, strokesByTarget };
  const clipPosition = clipCount >> 1;
  const clip = clips[clipPosition];
  const moved = { ...clip, x: clip.x + 200 };
  const clipsWithEdit = clips.slice();
  clipsWithEdit[clipPosition] = moved;
  const editedCollections = { ...collections, clipsByTarget: { [targetId]: clipsWithEdit } };
  const newStrokeIds = new Set(['new-ink']);
  const editedClipIds = new Set([clip.id]);
  const reconcileAppend = timer();
  const reconcileClip = timer();
  linkReads = 0;
  for (let i = 0; i < sampleCount; i++) {
    const result = reconcileAppend.measure(() => reconcileSpatialLinksAfterTargetEdit(observedLinks, targetId, collections, newStrokeIds));
    expect(result.nextLinks).toBe(observedLinks);
    expect(result.updated).toHaveLength(0);
    expect(result.deletedIds).toHaveLength(0);
  }
  expect(linkReads).toBe(0);
  for (let i = 0; i < sampleCount; i++) {
    const result = reconcileClip.measure(() => reconcileSpatialLinksAfterTargetEdit(links, targetId, editedCollections, editedClipIds));
    expect(result.updated).toMatchObject([{ id: links[clipPosition].id, to: { bbox: { minX: moved.x, maxX: moved.x + moved.width } } }]);
    expect(result.deletedIds).toHaveLength(0);
    expect(result.nextLinks[0]).toBe(links[0]);
  }
  expect(targetStrokeReads).toBe(0);

  const indexed = new CanvasStrokeIndex();
  indexed.setSource(strokes);
  let distantReads = 0;
  for (const i of [0, strokeCount >> 2, Math.floor(strokeCount / 2) + 100, strokeCount - 2]) {
    for (const key of ['id', 'points', 'layerId'] as const) {
      monitorReads(strokes[i], key, () => { distantReads++; });
    }
  }
  const search = vi.fn((bounds: Parameters<CanvasStrokeIndex['queryHandwritten']>[0]) => indexed.queryHandwritten(bounds));
  const query = {
    search, order: (item: Stroke) => indexed.order.get(item.id)!, maxHeight: indexed.maxHandwrittenHeight,
    preceding: (item: Stroke, position: number) => indexed.precedingHandwritten(item, position),
  };
  const vertical = stroke('vertical', 90, 12);
  let verticalPointReads = 0;
  monitorReads(vertical, 'points', () => { verticalPointReads++; });
  const mathReject = timer();
  const mathEquals = timer();
  for (let i = 0; i < sampleCount; i++) expect(mathReject.measure(() => isPotentialEqualsStroke(vertical))).toBe(false);
  expect(verticalPointReads).toBe(0);
  expect(search).not.toHaveBeenCalled();
  for (let i = 0; i < sampleCount; i++) {
    const collected = mathEquals.measure(() => {
      const equals = detectTrailingEquals(strokes, lowerBar.id, query);
      return equals && collectLeftExpressionStrokes(strokes, equals, query);
    });
    expect(collected?.map(({ id }) => id)).toEqual(expression.map(({ id }) => id));
  }
  expect(search).toHaveBeenCalled();
  expect(distantReads).toBe(0);

  useInkStore.setState({
    ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id,
    strokesByTarget: { [targetId]: strokes }, clipsByTarget, spatialLinks: observedLinks,
  }, true);
  const { addStroke, undo, redo } = useInkStore.getState();
  // An external array replacement needs one identity-index warmup. Measure steady-state writes.
  expect(addStroke(stroke('warmup', 98, 50, 2, 0), layer.id)).toBe(true);
  const warmStrokes = useInkStore.getState().strokesByTarget[targetId];
  indexed.setSource(warmStrokes);
  let existingTileReads = 0;
  monitorReads(localInk[0], 'brush', () => { existingTileReads++; });
  vi.stubGlobal('OffscreenCanvas', BenchOffscreenCanvas);
  vi.stubGlobal('Worker', undefined);
  const tileCache = new InkTileCache();
  const content = { index: indexed.index, order: indexed.order, layers: new Set([layer.id]), hidden: new Set<string>(), darkPaper: false };
  const context = canvasContext({ width: 160, height: 160 });
  const camera = { x: 0, y: 0, zoom: 1 };
  const paint = () => tileCache.paint(context, camera, 1, 1, noop);
  tileCache.setContent({ ...content, strokes: warmStrokes });
  // Allow the cold geometry batch to finish with workers disabled.
  paint();
  await new Promise<void>((ready) => setTimeout(ready, 0));
  paint();
  const initialHits = tileCache.renderStats().indexHit;
  expect(initialHits).toBe(71);
  const bulkLoad = vi.spyOn(RBush.prototype, 'load');
  const viewportQuery = vi.spyOn(indexed.index, 'queryViewport');
  let stats = updateLayerPanelStats(undefined, [warmStrokes], layers, null);
  const initialCount = stats.lists[0].authors.get(authorUserId)?.count;
  expect(initialCount).toBe(strokeCount + 1);
  distantReads = 0;
  existingTileReads = 0;
  linkReads = 0;
  const storeAppend = timer();
  const indexAndTiles = timer();
  const layerStats = timer();
  const clipCull = timer();
  const zoomPaint = timer();
  const clipBounds = { minX: 0, minY: 900, maxX: 1_200, maxY: 1_200 };
  const forcedClip = new Set([clips.at(-1)!.id]);
  for (let i = 0; i < sampleCount; i++) {
    const visible = clipCull.measure(() => cullCanvasObjects(clips, clipBounds, forcedClip));
    expect(visible.length).toBeLessThanOrEqual(12);
    expect(visible.some(({ id }) => id === clips.at(-1)!.id)).toBe(true);
  }
  let latestId = '';
  for (let i = 0; i < sampleCount; i++) {
    latestId = `append-${i}`;
    const incoming = stroke(latestId, 20 + i, 64, 3, 0);
    expect(storeAppend.measure(() => addStroke(incoming, layer.id))).toBe(true);
    const next = useInkStore.getState().strokesByTarget[targetId];
    expect(next.at(-1)?.id).toBe(incoming.id);
    indexAndTiles.measure(() => {
      indexed.setSource(next);
      tileCache.setContent({ ...content, strokes: next });
      paint();
    });
    expect(indexed.index.get(incoming.id)).toBe(next.at(-1));
    expect(tileCache.renderStats().indexHit).toBe(initialHits + i + 1);
    expect(tileCache.renderStats().drawStrokeCalls).toBeLessThanOrEqual(16);
    stats = layerStats.measure(() => updateLayerPanelStats(stats, [next], layers, null));
    expect(stats.lists[0].occupied.has(layer.id)).toBe(true);
    expect(stats.lists[0].authors.get(authorUserId)?.count).toBe(strokeCount + i + 2);
  }
  expect(distantReads).toBe(0);
  expect(existingTileReads).toBeLessThan(64);
  expect(linkReads).toBe(0);
  expect(bulkLoad).not.toHaveBeenCalled();
  expect(viewportQuery).not.toHaveBeenCalled();
  const finalStrokes = useInkStore.getState().strokesByTarget[targetId];
  expect(finalStrokes).toHaveLength(strokeCount + 1 + sampleCount);
  const finalStroke = finalStrokes.at(-1)!;
  undo(targetId);
  expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(finalStrokes.length - 1);
  expect(useInkStore.getState().strokesByTarget[targetId].at(-1)?.id).not.toBe(latestId);
  redo(targetId);
  expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(finalStrokes.length);
  const restoredStroke = useInkStore.getState().strokesByTarget[targetId].at(-1)!;
  expect(restoredStroke).toEqual({ ...finalStroke, updatedAt: expect.any(Number) });
  expect(restoredStroke.updatedAt).toBeGreaterThan(finalStroke.updatedAt);
  expect(useInkStore.getState().spatialLinks).toBe(observedLinks);
  expect(useInkStore.getState().clipsByTarget[targetId]).toBe(clips);
  for (const zoom of [.1, .25, 1, 4]) {
    for (let i = 0; i < sampleCount; i++) {
      zoomPaint.measure(() => tileCache.paint(context, { x: 0, y: 0, zoom }, 1, zoom, noop));
    }
  }
  existingTileReads = 0;
  tileCache.clear();

  const timings = [
    { path: 'reconcile append', ms: reconcileAppend.median(), limit: 2 },
    { path: 'reconcile clip edit', ms: reconcileClip.median(), limit: 10 },
    { path: 'math reject', ms: mathReject.median(), limit: 1 },
    { path: 'math equals + collect', ms: mathEquals.median(), limit: 15 },
    { path: 'index + tiles + viewport', ms: indexAndTiles.median(), limit: 10 },
    { path: '4-scale tile paint', ms: zoomPaint.median(), limit: 10 },
    { path: '2,000 clip culling', ms: clipCull.median(), limit: 2 },
    { path: 'store addStroke', ms: storeAppend.median(), limit: 20 },
    { path: 'layer stats', ms: layerStats.median(), limit: 2 },
  ];
  console.log(`[PERF_BENCH] ${strokeCount} strokes + ${clipCount} clips | fixture ${buildMs.toFixed(1)} ms | medians (ms) | ${
    timings.map(({ path, ms }) => `${path} ${ms.toFixed(3)}`).join(' | ')}`);
  for (const { path, ms, limit } of timings) expect(ms, path).toBeLessThan(limit);
}, 15_000);
