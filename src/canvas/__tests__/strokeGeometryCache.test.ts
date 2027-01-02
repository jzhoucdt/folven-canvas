import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyHostMemoryTier, getHostMemoryTier, resolveHostMemoryTier } from '../../runtime/hostMemoryTier';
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
    vi.unstubAllGlobals();
  });

  it.each([[undefined, 192], [8, 192], [4, 48], [2, 48]])(
    'uses a %s GiB device memory hint to choose a %s MiB cache budget',
    (deviceMemory, maxMiB) => {
      const previousTier = getHostMemoryTier();
      try {
        applyHostMemoryTier(resolveHostMemoryTier(undefined, deviceMemory));
        expect(new StrokeGeometryCache().stats().maxBytes).toBe(maxMiB * 1024 * 1024);
        expect(new StrokeGeometryCache().idleTargetBytes).toBe(maxMiB / 4 * 1024 * 1024);
        expect(new StrokeGeometryCache(512).stats().maxBytes).toBe(512);
      } finally {
        applyHostMemoryTier(previousTier);
      }
    },
  );

  it('compacts cached V1 outlines into flat Float32Array buffers', () => {
    const cache = new StrokeGeometryCache(1024 * 1024);
    const stroke: Stroke = { ...makeStroke('flat-1', 0), engineVersion: 1 };
    const prepared = prepareStrokeGeometry(stroke, 1);
    const stored = cache.setGeometry(stroke, 1, prepared);

    expect(stored.outlineFlat).toBeInstanceOf(Float32Array);
    expect(stored.outlineFlat!.length).toBeGreaterThan(0);
    expect(stored.outlineFlat!.length % 2).toBe(0);
    expect(stored.outline).toBeUndefined();
    expect(cache.stats().bytes).toBeGreaterThan(0);
    expect(cache.getGeometry(stroke, 1)).toBe(stored);
  });

  it('compacts V2 rings without losing world-space vertex precision', () => {
    const cache = new StrokeGeometryCache(1024 * 1024);
    const stroke = makeStroke('flat-2', 100_000);
    const prepared = prepareStrokeGeometry(stroke, .35);
    const stored = cache.setGeometry(stroke, .35, prepared);

    const flatRings = stored.outlineSubpathsFlat ?? [];
    expect(flatRings.length).toBeGreaterThan(1);
    expect(flatRings.every((ring) => ring instanceof Float64Array)).toBe(true);
    expect(flatRings.map((ring) => Array.from(ring))).toEqual(prepared.outlineSubpaths?.map((ring) => ring.flat()));
    expect(stored.outlineSubpaths).toBeUndefined();
    expect(cache.getGeometry(stroke, .35)).toBe(stored);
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

  it('protects viewport geometry and paths during insertion beyond the byte budget', () => {
    const cache = new StrokeGeometryCache(0);
    const visible = makeStroke('visible', 0);
    const offscreen = makeStroke('offscreen', 100);
    const unregister = cache.registerViewport((id) => id === visible.id);
    const geometry = cache.setGeometry(visible, 1, prepareStrokeGeometry(visible, 1));
    expect(cache.getGeometry(visible, 1)).toBe(geometry);

    const primary = {} as Path2D;
    cache.setPath(visible, primary);
    expect(cache.getPath(visible)).toBe(primary);

    const segment = prepareStrokeGeometry(visible, 1);
    const custom = {} as Path2D;
    cache.setCustomGeometryPath(visible, segment, custom);
    expect(cache.getCustomGeometryPath(segment)).toBe(custom);

    cache.setGeometry(offscreen, 1, prepareStrokeGeometry(offscreen, 1));
    cache.setPath(offscreen, {} as Path2D);
    expect(cache.getGeometry(offscreen, 1)).toBeUndefined();
    expect(cache.getPath(offscreen)).toBeUndefined();
    expect(cache.getGeometry(visible, 1)).toBe(geometry);
    expect(cache.getPath(visible)).toBe(primary);
    expect(cache.getCustomGeometryPath(segment)).toBe(custom);

    unregister();
    cache.evictToBytes(0);
    expect(cache.stats().bytes).toBe(0);
  });

  it('honors the idle deadline and retains viewport and explicitly pinned paths', () => {
    const cache = new StrokeGeometryCache();
    const visible = makeStroke('idle-visible', 0);
    const pinned = makeStroke('idle-pinned', 100);
    const offscreen = makeStroke('idle-offscreen', 200);
    cache.registerViewport((id) => id === visible.id);
    cache.pinStroke(pinned.id);
    const visiblePath = {} as Path2D;
    const pinnedGeometry = prepareStrokeGeometry(pinned, 1);
    const pinnedPath = {} as Path2D;
    const offscreenGeometry = prepareStrokeGeometry(offscreen, 1);
    cache.setPath(visible, visiblePath);
    cache.setCustomGeometryPath(pinned, pinnedGeometry, pinnedPath);
    cache.setPath(offscreen, {} as Path2D);
    cache.setCustomGeometryPath(offscreen, offscreenGeometry, {} as Path2D);

    expect(cache.evictOffViewportToBytes(0, performance.now())).toBe(0);
    expect(cache.evictOffViewportToBytes(0, Number.POSITIVE_INFINITY)).toBeGreaterThan(0);
    expect(cache.getPath(visible)).toBe(visiblePath);
    expect(cache.getCustomGeometryPath(pinnedGeometry)).toBe(pinnedPath);
    expect(cache.getPath(offscreen)).toBeUndefined();
    expect(cache.getCustomGeometryPath(offscreenGeometry)).toBeUndefined();
  });

  it('releases both cached variants and custom paths for evicted workspace strokes', () => {
    const cache = new StrokeGeometryCache();
    const leaving = makeStroke('leaving', 0);
    const visible = makeStroke('staying', 100);
    cache.registerViewport((id) => id === visible.id);
    const leavingGeometry = prepareStrokeGeometry(leaving, 1);
    const visibleGeometry = prepareStrokeGeometry(visible, 1);
    cache.setPath(leaving, {} as Path2D);
    cache.setCustomGeometryPath(leaving, leavingGeometry, {} as Path2D);
    cache.setCustomGeometryPath(visible, visibleGeometry, {} as Path2D);

    cache.deleteStrokes([leaving, visible]);

    expect(cache.getPath(leaving)).toBeUndefined();
    expect(cache.getCustomGeometryPath(leavingGeometry)).toBeUndefined();
    expect(cache.getCustomGeometryPath(visibleGeometry)).toBeDefined();
    expect(cache.stats().pathEntries).toBe(1);
  });

  it('keeps a geometry path on its primary variant and evicts ephemeral paths first', () => {
    const cache = new StrokeGeometryCache();
    const stroke = makeStroke('variant-path', 0);
    const geometry = cache.setGeometry(stroke, .5, prepareStrokeGeometry(stroke, .5), true);
    const primary = {} as Path2D;
    cache.setPathForGeometry(stroke, geometry, primary);
    const primaryStats = cache.stats();

    expect(cache.getPath(stroke, .5, true)).toBe(primary);
    expect(cache.getPathForGeometry(stroke, geometry)).toBe(primary);
    expect(cache.getPath(stroke, .5)).toBeUndefined();
    expect(cache.getCustomGeometryPath(geometry)).toBeUndefined();
    expect(primaryStats).toMatchObject({ entries: 1, geometryEntries: 1, pathEntries: 1 });
    cache.setPath(stroke, primary, .5, true);
    expect(cache.stats()).toEqual(primaryStats);

    const segment = prepareStrokeGeometry(stroke, 1);
    cache.setPathForGeometry(stroke, segment, {} as Path2D);
    cache.evictToBytes(primaryStats.bytes);
    expect(cache.getPathForGeometry(stroke, segment)).toBeUndefined();
    expect(cache.getPathForGeometry(stroke, geometry)).toBe(primary);
    expect(cache.stats()).toEqual(primaryStats);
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
