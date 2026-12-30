import { canvasMemoryGovernor } from '../runtime/canvasMemoryGovernor';
import { isStrokeMetadataOnlyUpdate } from '../sync/strokeMetadataPatch';
import type { Stroke } from '../types/ink';
import {
  compactPreparedGeometry,
  estimatePreparedGeometryBytes,
  type PreparedStrokeGeometry,
} from '../workers/inkGeometry';

export interface StrokeGeometryCacheEntry {
  key: string;
  strokeId: string;
  strokeRef: Stroke;
  zoomBucket: number;
  previewLegacyWithV2: boolean;
  geometry?: PreparedStrokeGeometry;
  path?: Path2D;
  geometryBytes: number;
  pathBytes: number;
}

export interface StrokeGeometryCacheStats {
  entries: number;
  geometryEntries: number;
  pathEntries: number;
  bytes: number;
  maxBytes: number;
  pinnedCount: number;
}

const DEFAULT_MAX_VARIANTS_PER_STROKE = 2;

function defaultMaxBytes(): number {
  const deviceMemory = typeof navigator === 'undefined' ? undefined :
    (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (deviceMemory !== undefined) {
    if (deviceMemory <= 2) return 64 * 1024 * 1024;
    if (deviceMemory <= 4) return 96 * 1024 * 1024;
  }
  return 192 * 1024 * 1024;
}

function cacheKey(strokeId: string, zoomBucket: number, previewLegacyWithV2: boolean): string {
  return `${strokeId}|${zoomBucket}|${previewLegacyWithV2 ? 1 : 0}`;
}

function estimatePathBytes(stroke: Stroke, geometry?: PreparedStrokeGeometry): number {
  let vertexCount = stroke.points.length;
  if (geometry?.outlineFlat) {
    vertexCount = Math.max(vertexCount, geometry.outlineFlat.length >>> 1);
  } else if (geometry?.outline) {
    vertexCount = Math.max(vertexCount, geometry.outline.length);
  } else if (geometry?.outlineSubpathsFlat) {
    let total = 0;
    for (let i = 0; i < geometry.outlineSubpathsFlat.length; i++) {
      total += geometry.outlineSubpathsFlat[i].length >>> 1;
    }
    vertexCount = Math.max(vertexCount, total);
  } else if (geometry?.outlineSubpaths) {
    let total = 0;
    for (let i = 0; i < geometry.outlineSubpaths.length; i++) {
      total += geometry.outlineSubpaths[i].length;
    }
    vertexCount = Math.max(vertexCount, total);
  }
  // Native Path2D command + coordinate storage overhead (~24 B per segment + 256 B header).
  return 256 + vertexCount * 24;
}

function dropGeometryOutline(geometry: PreparedStrokeGeometry): void {
  geometry.outline = undefined;
  geometry.outlineFlat = undefined;
  geometry.outlineSubpaths = undefined;
  geometry.outlineSubpathsFlat = undefined;
}

/**
 * Unified byte-budgeted LRU cache for compacted `PreparedStrokeGeometry` (flat `Float32Array`
 * outlines) and `Path2D` instances, keyed by `(strokeId, zoomBucket, previewLegacyWithV2)`.
 *
 * Replaces unbounded module-level WeakMap caches across `strokeRenderer.ts`, `tileCache.ts`,
 * and `InkCanvas.tsx`.
 */
export class StrokeGeometryCache {
  private readonly entries = new Map<string, StrokeGeometryCacheEntry>();
  private entryKeyByGeometry = new WeakMap<PreparedStrokeGeometry, string>();
  private readonly keysByStroke = new Map<string, Set<string>>();
  private readonly pinnedStrokeIds = new Set<string>();
  private readonly viewports = new Set<(strokeId: string) => boolean>();
  /** Ephemeral Path2D cache for explicit custom PreparedStrokeGeometry objects (e.g. segmented strokes). */
  private readonly customGeometryPaths = new Map<PreparedStrokeGeometry, { strokeId: string; path: Path2D; bytes: number }>();
  private totalBytes = 0;
  private maxBytes: number;
  private readonly maxVariantsPerStroke: number;

  constructor(
    maxBytes = defaultMaxBytes(),
    maxVariantsPerStroke = DEFAULT_MAX_VARIANTS_PER_STROKE,
    private readonly scheduleIdleTrim?: () => void,
  ) {
    this.maxBytes = Math.max(0, maxBytes);
    this.maxVariantsPerStroke = Math.max(1, maxVariantsPerStroke);
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get idleTargetBytes(): number {
    return this.maxBytes / 4;
  }

  setMaxBytes(maxBytes: number): void {
    this.maxBytes = Math.max(0, maxBytes);
    if (this.totalBytes > this.maxBytes) {
      this.evict(this.maxBytes, Number.POSITIVE_INFINITY, true);
    }
  }

  stats(): StrokeGeometryCacheStats {
    let geometryEntries = 0;
    let pathEntries = this.customGeometryPaths.size;
    for (const entry of this.entries.values()) {
      if (entry.geometry) geometryEntries++;
      if (entry.path) pathEntries++;
    }
    return {
      entries: this.entries.size,
      geometryEntries,
      pathEntries,
      bytes: this.totalBytes,
      maxBytes: this.maxBytes,
      pinnedCount: this.pinnedStrokeIds.size,
    };
  }

  /** Pins stroke IDs currently visible in the active viewport so pressure eviction skips them. */
  setPinnedStrokes(strokeIds: Iterable<string>): void {
    this.pinnedStrokeIds.clear();
    for (const id of strokeIds) this.pinnedStrokeIds.add(id);
  }

  pinStroke(strokeId: string): void {
    this.pinnedStrokeIds.add(strokeId);
  }

  unpinStroke(strokeId: string): void {
    this.pinnedStrokeIds.delete(strokeId);
  }

  clearPins(): void {
    this.pinnedStrokeIds.clear();
  }

  registerViewport(containsStroke: (strokeId: string) => boolean): () => void {
    this.viewports.add(containsStroke);
    return () => { this.viewports.delete(containsStroke); };
  }

  isStrokePinned(strokeId: string): boolean {
    if (this.pinnedStrokeIds.has(strokeId)) return true;
    for (const containsStroke of this.viewports) {
      if (containsStroke(strokeId)) return true;
    }
    return false;
  }

  variantCountForStroke(stroke: Stroke): number {
    const keys = this.keysByStroke.get(stroke.id);
    if (!keys) return 0;
    let count = 0;
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry?.geometry && isStrokeMetadataOnlyUpdate(entry.strokeRef, stroke)) count++;
    }
    return count;
  }

  getGeometry(stroke: Stroke, zoomBucket: number, previewLegacyWithV2 = false): PreparedStrokeGeometry | undefined {
    const key = cacheKey(stroke.id, zoomBucket, previewLegacyWithV2);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!isStrokeMetadataOnlyUpdate(entry.strokeRef, stroke)) {
      this.deleteEntry(key, entry);
      return undefined;
    }
    entry.strokeRef = stroke;
    this.touch(key, entry);
    return entry.geometry;
  }

  setGeometry(
    stroke: Stroke,
    zoomBucket: number,
    geometry: PreparedStrokeGeometry,
    previewLegacyWithV2 = false,
  ): PreparedStrokeGeometry {
    const previousBytes = this.totalBytes;
    const compacted = compactPreparedGeometry(geometry);
    const key = cacheKey(stroke.id, zoomBucket, previewLegacyWithV2);
    const existing = this.entries.get(key);
    if (existing && !isStrokeMetadataOnlyUpdate(existing.strokeRef, stroke)) {
      this.deleteEntry(key, existing);
    }

    const geometryBytes = estimatePreparedGeometryBytes(compacted);
    const current = this.entries.get(key);
    if (current) {
      current.strokeRef = stroke;
      this.totalBytes -= current.geometryBytes;
      if (current.geometry !== compacted) {
        this.forgetGeometryKey(current);
        this.totalBytes -= current.pathBytes;
        current.path = undefined;
        current.pathBytes = 0;
      }
      current.geometry = compacted;
      current.geometryBytes = geometryBytes;
      this.totalBytes += geometryBytes;
      this.touch(key, current);
    } else {
      this.enforcePerStrokeVariantLimit(stroke.id);
      const entry: StrokeGeometryCacheEntry = {
        key,
        strokeId: stroke.id,
        strokeRef: stroke,
        zoomBucket,
        previewLegacyWithV2,
        geometry: compacted,
        geometryBytes,
        pathBytes: 0,
      };
      this.insertEntry(entry);
    }
    this.entryKeyByGeometry.set(compacted, key);

    this.finishGrowth(previousBytes);
    return compacted;
  }

  getPath(stroke: Stroke, zoomBucket = 1, previewLegacyWithV2 = false): Path2D | undefined {
    const key = cacheKey(stroke.id, zoomBucket, previewLegacyWithV2);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!isStrokeMetadataOnlyUpdate(entry.strokeRef, stroke)) {
      this.deleteEntry(key, entry);
      return undefined;
    }
    entry.strokeRef = stroke;
    this.touch(key, entry);
    return entry.path;
  }

  setPath(
    stroke: Stroke,
    path: Path2D,
    zoomBucket = 1,
    previewLegacyWithV2 = false,
    geometry?: PreparedStrokeGeometry,
    dropOutlineAfterPathCache = false,
  ): void {
    const previousBytes = this.totalBytes;
    const key = cacheKey(stroke.id, zoomBucket, previewLegacyWithV2);
    const existing = this.entries.get(key);
    if (existing && !isStrokeMetadataOnlyUpdate(existing.strokeRef, stroke)) {
      this.deleteEntry(key, existing);
    }

    const pathBytes = estimatePathBytes(stroke, geometry ?? existing?.geometry);
    const current = this.entries.get(key);
    if (current) {
      current.strokeRef = stroke;
      this.totalBytes -= current.pathBytes;
      current.path = path;
      current.pathBytes = pathBytes;
      this.totalBytes += pathBytes;
      if (dropOutlineAfterPathCache && current.geometry) {
        dropGeometryOutline(current.geometry);
        const nextGeomBytes = estimatePreparedGeometryBytes(current.geometry);
        this.totalBytes -= current.geometryBytes - nextGeomBytes;
        current.geometryBytes = nextGeomBytes;
      }
      this.touch(key, current);
    } else {
      this.enforcePerStrokeVariantLimit(stroke.id);
      const entry: StrokeGeometryCacheEntry = {
        key,
        strokeId: stroke.id,
        strokeRef: stroke,
        zoomBucket,
        previewLegacyWithV2,
        path,
        geometryBytes: 0,
        pathBytes,
      };
      this.insertEntry(entry);
    }

    this.finishGrowth(previousBytes);
  }

  getPathForGeometry(stroke: Stroke, geometry: PreparedStrokeGeometry): Path2D | undefined {
    const entry = this.entryForGeometry(stroke, geometry);
    if (!entry) return this.getCustomGeometryPath(geometry);
    entry.strokeRef = stroke;
    this.touch(entry.key, entry);
    return entry.path;
  }

  setPathForGeometry(
    stroke: Stroke, geometry: PreparedStrokeGeometry, path: Path2D, dropOutlineAfterPathCache = false,
  ): void {
    const entry = this.entryForGeometry(stroke, geometry);
    if (entry) {
      this.setPath(stroke, path, entry.zoomBucket, entry.previewLegacyWithV2, geometry, dropOutlineAfterPathCache);
    } else {
      this.setCustomGeometryPath(stroke, geometry, path);
      if (dropOutlineAfterPathCache) dropGeometryOutline(geometry);
    }
  }

  getCustomGeometryPath(geometry: PreparedStrokeGeometry): Path2D | undefined {
    const existing = this.customGeometryPaths.get(geometry);
    if (!existing) return undefined;
    this.customGeometryPaths.delete(geometry);
    this.customGeometryPaths.set(geometry, existing);
    return existing.path;
  }

  setCustomGeometryPath(stroke: Stroke, geometry: PreparedStrokeGeometry, path: Path2D): void {
    const previousBytes = this.totalBytes;
    const existing = this.customGeometryPaths.get(geometry);
    const bytes = estimatePathBytes(stroke, geometry);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.customGeometryPaths.delete(geometry);
    }
    this.customGeometryPaths.set(geometry, { strokeId: stroke.id, path, bytes });
    this.totalBytes += bytes;
    this.finishGrowth(previousBytes);
  }

  deleteCustomGeometryPath(geometry: PreparedStrokeGeometry): void {
    const entry = this.customGeometryPaths.get(geometry);
    if (!entry) return;
    this.customGeometryPaths.delete(geometry);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  deleteStroke(strokeId: string): void {
    const keys = this.keysByStroke.get(strokeId);
    if (!keys) return;
    for (const key of [...keys]) {
      const entry = this.entries.get(key);
      if (entry) this.deleteEntry(key, entry);
    }
  }

  deleteStrokes(strokes: readonly Stroke[]): void {
    const customStrokeIds = this.customGeometryPaths.size > 0 ? new Set<string>() : undefined;
    for (const { id } of strokes) {
      if ((!customStrokeIds && !this.keysByStroke.has(id)) || this.isStrokePinned(id)) continue;
      this.deleteStroke(id);
      customStrokeIds?.add(id);
    }
    if (!customStrokeIds?.size) return;
    for (const [geometry, item] of this.customGeometryPaths) {
      if (customStrokeIds.has(item.strokeId)) this.deleteCustomGeometryPath(geometry);
    }
  }

  clear(): void {
    this.entries.clear();
    this.entryKeyByGeometry = new WeakMap();
    this.keysByStroke.clear();
    this.customGeometryPaths.clear();
    this.totalBytes = 0;
  }

  /**
   * Evicts least-recently-used unpinned entries until retained bytes <= `targetBytes`
   * or `deadlineMs` is reached. Returns estimated bytes freed.
   */
  evictToBytes(targetBytes: number, deadlineMs = Number.POSITIVE_INFINITY): number {
    return this.evictOffViewportToBytes(targetBytes, deadlineMs);
  }

  evictOffViewportToBytes(targetBytes: number, deadlineMs: number): number {
    return this.evict(targetBytes, deadlineMs, true);
  }

  private finishGrowth(previousBytes: number): void {
    if (this.totalBytes > this.maxBytes) {
      this.evict(this.maxBytes, Number.POSITIVE_INFINITY, true);
    }
    if (this.totalBytes > previousBytes && this.totalBytes > this.idleTargetBytes) {
      this.scheduleIdleTrim?.();
    }
  }

  private evict(targetBytes: number, deadlineMs: number, protectViewports: boolean): number {
    const goal = Math.max(0, targetBytes);
    if (this.totalBytes <= goal) return 0;
    const before = this.totalBytes;

    // 1. Evict ephemeral geometry paths first.
    let checked = 0;
    for (const [geom, item] of this.customGeometryPaths) {
      if (this.totalBytes <= goal || ((checked++ & 63) === 0 && performance.now() >= deadlineMs)) break;
      if (protectViewports && this.isStrokePinned(item.strokeId)) continue;
      this.customGeometryPaths.delete(geom);
      this.totalBytes = Math.max(0, this.totalBytes - item.bytes);
    }

    // 2. Evict unpinned LRU stroke geometry/Path2D entries.
    checked = 0;
    for (const [key, entry] of this.entries) {
      if (this.totalBytes <= goal || ((checked++ & 63) === 0 && performance.now() >= deadlineMs)) break;
      if (protectViewports ? this.isStrokePinned(entry.strokeId) : this.pinnedStrokeIds.has(entry.strokeId)) continue;
      this.deleteEntry(key, entry);
    }

    return Math.max(0, before - this.totalBytes);
  }

  private enforcePerStrokeVariantLimit(strokeId: string): void {
    const keys = this.keysByStroke.get(strokeId);
    if (!keys || keys.size < this.maxVariantsPerStroke) return;
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) this.deleteEntry(key, entry);
      if ((this.keysByStroke.get(strokeId)?.size ?? 0) < this.maxVariantsPerStroke) break;
    }
  }

  private insertEntry(entry: StrokeGeometryCacheEntry): void {
    this.entries.set(entry.key, entry);
    let keys = this.keysByStroke.get(entry.strokeId);
    if (!keys) {
      keys = new Set();
      this.keysByStroke.set(entry.strokeId, keys);
    }
    keys.add(entry.key);
    this.totalBytes += entry.geometryBytes + entry.pathBytes;
  }

  private entryForGeometry(stroke: Stroke, geometry: PreparedStrokeGeometry): StrokeGeometryCacheEntry | undefined {
    // The explicit geometry identifies its zoom bucket and preview variant.
    const key = this.entryKeyByGeometry.get(geometry);
    const entry = key === undefined ? undefined : this.entries.get(key);
    if (entry?.geometry === geometry && entry.strokeId === stroke.id &&
      isStrokeMetadataOnlyUpdate(entry.strokeRef, stroke)) return entry;
    return undefined;
  }

  private forgetGeometryKey(entry: StrokeGeometryCacheEntry): void {
    if (entry.geometry && this.entryKeyByGeometry.get(entry.geometry) === entry.key) {
      this.entryKeyByGeometry.delete(entry.geometry);
    }
  }

  private touch(key: string, entry: StrokeGeometryCacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    const keys = this.keysByStroke.get(entry.strokeId);
    if (keys) {
      keys.delete(key);
      keys.add(key);
    }
  }

  private deleteEntry(key: string, entry: StrokeGeometryCacheEntry): void {
    this.entries.delete(key);
    this.forgetGeometryKey(entry);
    this.totalBytes = Math.max(0, this.totalBytes - (entry.geometryBytes + entry.pathBytes));
    const keys = this.keysByStroke.get(entry.strokeId);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) this.keysByStroke.delete(entry.strokeId);
    }
  }
}

export const strokeGeometryCache = new StrokeGeometryCache(
  undefined,
  undefined,
  typeof window !== 'undefined' ? () => canvasMemoryGovernor.scheduleIdleTrim() : undefined,
);

canvasMemoryGovernor.register({
  id: 'stroke-geometry-cache',
  tier: 1,
  getBytes: () => strokeGeometryCache.bytes,
  idleTrim: {
    get targetBytes() { return strokeGeometryCache.idleTargetBytes; },
    evictToBytes: (targetBytes, deadlineMs) => strokeGeometryCache.evictOffViewportToBytes(targetBytes, deadlineMs),
  },
  evict: (targetReductionBytes, _pressure, deadlineMs) => {
    const current = strokeGeometryCache.bytes;
    if (current <= 0) return 0;
    return strokeGeometryCache.evictToBytes(current - targetReductionBytes, deadlineMs);
  },
});
