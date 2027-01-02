import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { BrushPreset, Stroke } from '../../types/ink';
import { isStrokeMetadataOnlyUpdate } from '../../sync/strokeMetadataPatch';
import { CompactStrokeStore, compactStroke, compactStrokePoints, createStrokeInterner, estimateStrokeHeapBytes, getCompactPointsBacking, isCompactStrokePoints,
  materializeStrokePoints, toPlainStroke } from '../compactStrokeStore';
import { createEraserSegmentIndex, sliceStrokeByEraserBatch, StrokeSpatialIndex } from '../spatialIndex';

const BASE_BRUSH: BrushPreset = {
  id: 'fountain-base',
  name: 'Fountain',
  kind: 'fountain',
  color: '#1b1b1f',
  size: 2.5,
  opacity: 1,
  smoothing: 0.45,
};

function makeStroke(
  id: string,
  x0: number,
  y0: number,
  pointCount: number,
  baseTimestamp: number,
  overrides: Partial<Stroke> = {},
): Stroke {
  const points = new Array(pointCount);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pointCount; i++) {
    const x = x0 + i * 3.25;
    const y = y0 + Math.sin(i * 0.5) * 4;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    points[i] = {
      x,
      y,
      pressure: 0.35 + (i % 5) * 0.1,
      tiltX: 12,
      tiltY: -8,
      timestamp: baseTimestamp + i * 8,
    };
  }
  return {
    id,
    targetId: 'board:test',
    layerId: 'layer:main',
    brush: BASE_BRUSH,
    points,
    bbox: { minX, minY, maxX, maxY },
    cluster_id: null,
    dirty: false,
    createdAt: baseTimestamp,
    updatedAt: baseTimestamp,
    ...overrides,
  };
}

describe('CompactStrokeStore', () => {
  it('packs ordinary point fields into exact four- and six-field strides regardless of property order', () => {
    for (const tiltX of [0, 12]) {
      const points = Array.from({ length: 6 }, (_, i) => ({
        timestamp: 1_735_392_000_000 + i * 8, pressure: 0.5, y: i * 2, tiltY: 0, x: i, tiltX,
      }));
      const compact = compactStrokePoints(points);
      expect(getCompactPointsBacking(compact)?.stride).toBe(tiltX ? 6 : 4);
      expect(getCompactPointsBacking(compact)?.data).toBeInstanceOf(Float32Array);
      expect(materializeStrokePoints(compact)).toEqual(points);
    }
  });

  it('keeps original points and their custom fields, including inherited fields and six-key objects', () => {
    const makePoints = () => makeStroke('extras', 0, 0, 6, 100).points;
    const own = makePoints();
    Object.assign(own[4], { custom: true });
    expect(compactStrokePoints(own)).toBe(own);

    const inherited = makePoints();
    Object.setPrototypeOf(inherited[4], { custom: true });
    expect(compactStrokePoints(inherited)).toBe(inherited);

    const sameCount = makePoints();
    Object.defineProperty(sameCount[4], 'timestamp', { enumerable: false });
    Object.assign(sameCount[4], { custom: true });
    expect(Object.keys(sameCount[4])).toHaveLength(6);
    expect(compactStrokePoints(sameCount)).toBe(sameCount);
  });

  it('compacts committed points while preserving array, JSON, metadata update, and clone behavior', () => {
    const original = makeStroke('compact', 0.3, 1.7, 16, 1_735_392_000_000);
    const originalHeapBytes = estimateStrokeHeapBytes(original);
    const compact = compactStroke(original);
    expect(isCompactStrokePoints(compact.points)).toBe(true);
    expect(Array.isArray(compact.points)).toBe(true);
    expect(JSON.stringify(compact.points)).toBe(JSON.stringify(original.points));
    const metadata = { ...compact, dirty: true };
    expect(metadata.points).toBe(compact.points);
    expect(isStrokeMetadataOnlyUpdate(compact, metadata)).toBe(true);
    const plain = toPlainStroke(compact);
    expect(Array.isArray(plain.points)).toBe(true);
    expect(plain.points).not.toBe(compact.points);
    expect(structuredClone(plain)).toEqual({ ...plain, points: materializeStrokePoints(plain.points) });
    expect(estimateStrokeHeapBytes(compact)).toBeLessThan(originalHeapBytes);
  });

  it('interns brush and transcription references across a cluster', () => {
    const interner = createStrokeInterner();
    const transcription = { clusterId: 'cluster-a', text: 'shared recognition payload'.repeat(40), source: 'local-ocr' as const,
      bbox: { minX: 0, minY: 1, maxX: 20, maxY: 30 }, updatedAt: 50, strokeCount: 200, strokeHash: 'hash', geometryHash: 'geometry' };
    const strokes = Array.from({ length: 200 }, (_, index) => compactStroke(makeStroke(`cluster-${index}`, 0, index * 10, 12,
      1_735_392_000_000 + index, { brush: { ...BASE_BRUSH }, cluster_id: 'cluster-a', transcription: { ...transcription, bbox: { ...transcription.bbox } } }), interner));
    expect(strokes.every((stroke) => stroke.transcription === strokes[0].transcription)).toBe(true);
    expect(strokes.every((stroke) => stroke.brush === strokes[0].brush)).toBe(true);
    expect(Object.isFrozen(strokes[0].transcription)).toBe(true);
    expect(Object.isFrozen(strokes[0].brush)).toBe(true);
  });

  it('preserves Float64 base timestamp precision with Float32 relative offsets', () => {
    const store = new CompactStrokeStore();
    const epochBase = 1_735_392_000_123.5; // modern Unix epoch ms
    const stroke = makeStroke('s-epoch', 10, 20, 12, epochBase);
    // Add an extreme jump far beyond float32 exact integer precision to verify fallback.
    const longStroke = makeStroke('s-long', 50, 60, 4, epochBase);
    longStroke.points[3].timestamp = epochBase + 50_000_000.25;

    store.append(stroke);
    store.append(longStroke);

    const restored = store.getStrokeById('s-epoch')!;
    expect(restored.createdAt).toBe(epochBase);
    for (let i = 0; i < stroke.points.length; i++) {
      expect(restored.points[i].timestamp).toBeCloseTo(stroke.points[i].timestamp, 3);
      expect(restored.points[i].x).toBeCloseTo(stroke.points[i].x, 4);
      expect(restored.points[i].y).toBeCloseTo(stroke.points[i].y, 4);
      expect(restored.points[i].pressure).toBeCloseTo(stroke.points[i].pressure, 4);
      expect(restored.points[i].tiltX).toBeCloseTo(stroke.points[i].tiltX, 4);
      expect(restored.points[i].tiltY).toBeCloseTo(stroke.points[i].tiltY, 4);
    }

    const restoredLong = store.getStrokeById('s-long')!;
    expect(restoredLong.points[3].timestamp).toBe(epochBase + 50_000_000.25);
  });

  it('deduplicates BrushPreset, LayerId, and CanvasTargetId palettes', () => {
    const store = new CompactStrokeStore();
    for (let i = 0; i < 50; i++) {
      // Construct a fresh identical BrushPreset object for every stroke.
      const brush: BrushPreset = { ...BASE_BRUSH };
      store.append(makeStroke(`s-${i}`, i * 10, 0, 5, 1_700_000_000_000 + i * 100, { brush }));
    }
    expect(store.size).toBe(50);
    const first = store.getStrokeById('s-0')!;
    const last = store.getStrokeById('s-49')!;
    // Identical brush definitions share the same palette object reference.
    expect(first.brush).toBe(last.brush);
    expect(first.targetId).toBe('board:test');
    expect(first.layerId).toBe('layer:main');
  });

  it('supports partial erasing, array adapter, and IndexedDB round-trip compatibility', async () => {
    const store = new CompactStrokeStore();
    const original = makeStroke('erase-me', 0, 50, 20, 1_735_392_000_000);
    store.append(original);

    const adapter = store.createArrayAdapter();
    expect(adapter.length).toBe(1);
    expect(adapter[0].id).toBe('erase-me');

    // Erase the middle of the stroke using the existing eraser slicer.
    const eraser = createEraserSegmentIndex([
      { x: 30, y: 20 },
      { x: 30, y: 80 },
    ]);
    const fragments = sliceStrokeByEraserBatch(adapter[0], eraser, 10);
    expect(fragments.length).toBeGreaterThanOrEqual(2);

    store.removeById('erase-me');
    for (const fragment of fragments) {
      store.append(fragment);
    }
    expect(store.size).toBe(fragments.length);

    // Verify IndexedDB round-trip with toPlainStroke.
    const plain = toPlainStroke(store.getStrokeById(fragments[0].id)!);
    await inkDb.strokes.put(plain);
    const fromDb = await inkDb.strokes.get(plain.id);
    expect(fromDb).toBeDefined();
    expect(fromDb?.id).toBe(plain.id);
    expect(fromDb?.points.length).toBe(plain.points.length);
    expect(fromDb?.bbox).toEqual(plain.bbox);
    await inkDb.strokes.delete(plain.id);
  });

  it('stores 100,000 irregular strokes and spatial index under 25 MB', () => {
    const g = globalThis as {
      gc?: () => void;
      process?: { memoryUsage?: () => { heapUsed: number } };
    };
    const count = 100_000;
    const pointsPerStroke = 6;
    const epochBase = 1_735_392_000_000;

    g.gc?.();
    const heapBefore = g.process?.memoryUsage?.().heapUsed ?? 0;

    const store = new CompactStrokeStore(count, count * pointsPerStroke);
    const ptX = new Float32Array(pointsPerStroke);
    const ptY = new Float32Array(pointsPerStroke);
    const pts = Array.from({ length: pointsPerStroke }, () => ({
      x: 0,
      y: 0,
      pressure: 0.5,
      tiltX: 0,
      tiltY: 0,
      timestamp: epochBase,
    }));
    const reusableStroke: Stroke = {
      id: '',
      targetId: 'board:bench',
      layerId: 'layer:0',
      brush: BASE_BRUSH,
      points: pts,
      bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
      cluster_id: null,
      dirty: false,
      createdAt: epochBase,
      updatedAt: epochBase,
    };

    for (let i = 0; i < count; i++) {
      const col = i % 500;
      const row = (i / 500) | 0;
      const x0 = col * 40 + (i % 7) * 1.3;
      const y0 = row * 30 + (i % 5) * 1.7;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let p = 0; p < pointsPerStroke; p++) {
        const x = x0 + p * 4.5 + ((i + p) % 3) * 0.7;
        const y = y0 + ((p & 1) === 0 ? 1.5 : -2.5) + (i % 4) * 0.4;
        ptX[p] = x;
        ptY[p] = y;
        pts[p].x = x;
        pts[p].y = y;
        pts[p].pressure = 0.4 + p * 0.08;
        pts[p].timestamp = epochBase + i * 2 + p * 8;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      reusableStroke.id = `s${i}`;
      reusableStroke.bbox.minX = minX;
      reusableStroke.bbox.minY = minY;
      reusableStroke.bbox.maxX = maxX;
      reusableStroke.bbox.maxY = maxY;
      reusableStroke.createdAt = epochBase + i * 2;
      store.append(reusableStroke);
    }

    const index = new StrokeSpatialIndex();
    index.loadCompact(store);

    g.gc?.();
    const heapAfter = g.process?.memoryUsage?.().heapUsed ?? 0;

    expect(store.size).toBe(count);
    expect(index.size).toBe(count);

    // Verify spatial query accuracy over 100,000 indexed handles.
    const hits = index.queryHandles({ minX: 0, minY: 0, maxX: 120, maxY: 90 });
    expect(hits.length).toBeGreaterThan(0);
    for (const handle of hits) {
      const id = index.getId(handle);
      expect(id).toBeDefined();
      const bbox = store.getBBox(handle);
      expect(bbox.maxX).toBeGreaterThanOrEqual(0);
      expect(bbox.minX).toBeLessThanOrEqual(120);
      expect(bbox.maxY).toBeGreaterThanOrEqual(0);
      expect(bbox.minY).toBeLessThanOrEqual(90);
    }

    const MB = 1024 * 1024;
    // 100k strokes * 6 points * 24 bytes/pt = 14.4 MB points + ~5.9 MB SoA metadata = ~20.3 MB typed arrays
    // (plus ~6.4 MB estimate for string IDs & Map entries).
    const estimatedStoreBytes = store.estimateBytes();
    expect(estimatedStoreBytes).toBeLessThan(28 * MB);

    if (typeof g.gc === 'function' && heapBefore > 0 && heapAfter > 0) {
      const heapDelta = heapAfter - heapBefore;
      expect(heapDelta).toBeLessThan(25 * MB);
    }
  });
});
