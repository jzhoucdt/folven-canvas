import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrushPreset, Stroke } from '../../types/ink';
import { prepareStrokeGeometry, type PreparedStrokeGeometry } from '../../workers/inkGeometry';
import { StrokeGeometryCache, strokeGeometryCache } from '../strokeGeometryCache';
import { InkTileCache } from '../tileCache';

const BRUSH: BrushPreset = {
  id: 'fountain-test',
  name: 'Fountain',
  kind: 'fountain',
  color: '#1b1b1f',
  size: 4,
  opacity: 1,
  smoothing: 0.5,
};

function makeStroke(id: string, offsetX: number): Stroke {
  const points = Array.from({ length: 16 }, (_, i) => ({
    x: offsetX + i * 5,
    y: 20 + Math.sin(i * 0.4) * 10,
    pressure: 0.4 + (i % 4) * 0.12,
    tiltX: 0,
    tiltY: 0,
    timestamp: 1_735_392_000_000 + i * 16,
  }));
  return {
    id,
    targetId: 'board:geom-test',
    layerId: 'layer:0',
    brush: BRUSH,
    points,
    bbox: { minX: offsetX, minY: 10, maxX: offsetX + 75, maxY: 30 },
    cluster_id: null,
    dirty: false,
    createdAt: 1_735_392_000_000,
    updatedAt: 1_735_392_000_000,
    engineVersion: 2,
  };
}

describe('StrokeGeometryCache', () => {
  afterEach(() => {
    strokeGeometryCache.clear();
    vi.restoreAllMocks();
  });

  it('compacts cached outlines into flat Float32Array buffers', () => {
    const cache = new StrokeGeometryCache(1024 * 1024);
    const stroke = makeStroke('flat-1', 0);
    const prepared = prepareStrokeGeometry(stroke, 1);
    const stored = cache.setGeometry(stroke, 1, prepared);

    expect(stored.outlineFlat).toBeInstanceOf(Float32Array);
    expect(stored.outlineFlat!.length).toBeGreaterThan(0);
    expect(stored.outlineFlat!.length % 2).toBe(0);
    expect(stored.outline).toBeUndefined();
    expect(cache.stats().bytes).toBeGreaterThan(0);
    expect(cache.getGeometry(stroke, 1)).toBe(stored);
  });

  it('evicts least-recently-used unpinned entries while keeping pinned viewport strokes', () => {
    const cache = new StrokeGeometryCache(4 * 1024 * 1024);
    const s1 = makeStroke('s1', 0);
    const s2 = makeStroke('s2', 100);
    const s3 = makeStroke('s3', 200);

    cache.setGeometry(s1, 1, prepareStrokeGeometry(s1, 1));
    cache.setGeometry(s2, 1, prepareStrokeGeometry(s2, 1));
    cache.setGeometry(s3, 1, prepareStrokeGeometry(s3, 1));

    // Pin s1 (oldest) so eviction must skip it and evict s2 before s3.
    cache.pinStroke(s1.id);
    const before = cache.stats().bytes;
    const freed = cache.evictToBytes(Math.floor(before / 2));

    expect(freed).toBeGreaterThan(0);
    expect(cache.getGeometry(s1, 1)).toBeDefined();
    expect(cache.getGeometry(s2, 1)).toBeUndefined();
    cache.unpinStroke(s1.id);

    // After unpinning, evictToBytes(0) clears everything.
    cache.evictToBytes(0);
    expect(cache.stats().bytes).toBe(0);
    expect(cache.getGeometry(s1, 1)).toBeUndefined();
  });

  it('releases cached prepared geometry and Path2D on InkTileCache.clear()', () => {
    const tileCache = new InkTileCache();
    const s1 = makeStroke('tile-clear-1', 0);
    const internal = tileCache as unknown as {
      setGeometry(stroke: Stroke, zoom: number, geometry: PreparedStrokeGeometry): PreparedStrokeGeometry;
    };
    const g1 = internal.setGeometry(s1, 2, prepareStrokeGeometry(s1, 2));
    expect(g1).toBeDefined();
    expect(strokeGeometryCache.getGeometry(s1, 1)).toBe(g1);

    tileCache.clear();
    expect(strokeGeometryCache.getGeometry(s1, 1)).toBeUndefined();
  });

  it('retains geometry and paths across OCR metadata updates and rejects a visual change', () => {
    const cache = new StrokeGeometryCache();
    const stroke = makeStroke('ocr-metadata', 0);
    const geometry = cache.setGeometry(stroke, 1, prepareStrokeGeometry(stroke, 1));
    const path = {} as Path2D;
    cache.setPath(stroke, path);
    const annotated = { ...stroke, cluster_id: 'ocr:cluster', updatedAt: stroke.updatedAt + 1 };

    expect(cache.getGeometry(annotated, 1)).toBe(geometry);
    expect(cache.getPath(annotated)).toBe(path);
    expect(cache.getPath({ ...annotated, brush: { ...annotated.brush, size: 8 } })).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});
