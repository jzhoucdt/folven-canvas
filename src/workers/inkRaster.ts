import { canBatchOverviewStroke, createOverviewStrokeBatch, drawStroke } from '../canvas/strokeRenderer';
import { strokeGeometryCache } from '../canvas/strokeGeometryCache';
import { StrokeSegmentCache } from '../canvas/strokeSegmentCache';
import { compactPackedStrokePoints, createBrushInterner, createCompactStrokePoints, getCompactPointsBacking,
  toPlainStroke, type CompactPointsBacking } from '../engine/compactStrokeStore';
import { shouldUseInkEngineV2 } from '../engine/v2';
import type { BBox, Stroke } from '../types/ink';
import { compactPreparedGeometry, estimatePreparedGeometryBytes, geometryZoomBucket, longCapsuleRingCount, prepareStrokeGeometry,
  strokeGeometryZoomBucket, type PreparedStrokeGeometry } from './inkGeometry';

interface TileTransform {
  width: number;
  height: number;
  scale: number;
  translateX: number;
  translateY: number;
  darkPaper: boolean;
  zoom?: number;
  previewLegacyWithV2?: boolean;
}

export interface InkRasterRequest extends TileTransform {
  strokes: readonly { stroke: Stroke; geometry?: PreparedStrokeGeometry; opacity?: number }[];
}

export interface InkRasterTile extends TileTransform {
  zoom: number;
  bounds: BBox;
  opacities?: readonly number[];
}

export interface InkRasterTileRequest {
  tile: InkRasterTile;
  strokes: readonly Stroke[];
  revision?: number;
}

type RasterStrokeFields = Pick<Stroke, 'id' | 'targetId' | 'layerId' | 'brush' | 'bbox' | 'engineVersion' |
  'pointerType' | 'pressureGamma' | 'snappedShape' | 'rulerSnap' | 'shape'>;

export interface InkRasterLegacyRequest extends TileTransform {
  strokes: readonly { stroke: RasterStrokeFields & Pick<Stroke, 'points'>; geometry?: PreparedStrokeGeometry; opacity?: number }[];
}

interface CompactRasterFormat {
  stride: CompactPointsBacking['stride'];
  baseTimestamp: number;
  float64?: boolean;
}

type RasterStrokeHeader = RasterStrokeFields & { pointCount: number; compactFormat?: CompactRasterFormat };

export interface StrokeDelta {
  strokes: RasterStrokeHeader[];
  points: Float64Array<ArrayBuffer>;
  compactPoints?: Float32Array<ArrayBuffer>;
  compactPoints64?: Float64Array<ArrayBuffer>;
  extended?: Map<number, Stroke['points'][number]>;
}

export type InkRasterMessage =
  | { id: number; request: InkRasterLegacyRequest }
  | { kind: 'delete'; id: number; strokeIds: string[] }
  | { kind: 'budgets'; id: number; tier: import('../runtime/hostMemoryTier').HostMemoryTier; strokeEntries: number; geometryEntries: number }
  | { kind: 'render'; id: number; tile: InkRasterTile; strokeIds: string[]; delta?: StrokeDelta };
export interface RasterCacheBytes {
  strokeBytes: number;
  geometryBytes: number;
}

export type InkRasterResponse = { id: number; cacheBytes?: RasterCacheBytes } & (
  | { kind: 'bitmap'; bitmap: ImageBitmap }
  | { kind: 'missing'; strokeIds: string[] }
  | { kind: 'cache' }
  | { kind: 'error' });

const pointStride = 6;
export const maxCachedRasterStrokes = 24_576;
export const maxCachedRasterGeometry = 2048;

export function trimRasterCache<Value>(
  cache: Map<string, Value>,
  protectedIds: ReadonlySet<string> = new Set(),
  maxEntries = maxCachedRasterStrokes,
): void {
  const limit = Math.max(maxEntries, protectedIds.size);
  if (cache.size <= limit) return;
  for (const id of cache.keys()) {
    if (protectedIds.has(id)) continue;
    cache.delete(id);
    if (cache.size <= limit) break;
  }
}

function isExtendedPoint(point: Stroke['points'][number]): boolean {
  if (typeof point.x !== 'number' || typeof point.y !== 'number' || typeof point.pressure !== 'number' ||
    typeof point.tiltX !== 'number' || typeof point.tiltY !== 'number' || typeof point.timestamp !== 'number') {
    return true;
  }
  let count = 0;
  for (const key in point) {
    if (key !== 'x' && key !== 'y' && key !== 'pressure' && key !== 'tiltX' && key !== 'tiltY' && key !== 'timestamp') {
      return true;
    }
    count++;
  }
  return count !== pointStride;
}

function rasterStrokeFields(stroke: Stroke): RasterStrokeFields {
  const { id, targetId, layerId, brush, bbox, engineVersion, pointerType, pressureGamma, snappedShape, rulerSnap, shape } = stroke;
  return { id, targetId, layerId, brush, bbox, engineVersion, pointerType, pressureGamma, snappedShape, rulerSnap, shape };
}

function restoreRasterStroke(fields: RasterStrokeFields, points: Stroke['points']): Stroke {
  return { ...fields, points, cluster_id: null, dirty: false, createdAt: 0, updatedAt: 0 };
}

export function packLegacyRasterRequest(request: InkRasterRequest): InkRasterLegacyRequest {
  return { ...request, strokes: request.strokes.map(({ stroke, geometry, opacity }) => ({
    stroke: { ...rasterStrokeFields(stroke), points: toPlainStroke(stroke).points }, geometry, opacity,
  })) };
}

export function materializeLegacyRasterRequest(request: InkRasterLegacyRequest): InkRasterRequest {
  return { ...request, strokes: request.strokes.map(({ stroke, geometry, opacity }) => ({
    stroke: restoreRasterStroke(stroke, stroke.points), geometry, opacity,
  })) };
}

function estimateRasterPointBytes(points: Stroke['points'], backing = getCompactPointsBacking(points)): number {
  if (!backing) return 32 + points.length * 64;
  return 192 + backing.data.byteLength;
}

export function estimateRasterStrokeBytes(stroke: Stroke): number {
  const snappedBytes = stroke.snappedShape ? 96 + stroke.snappedShape.points.length * 40 : 0;
  return 280 + snappedBytes + (stroke.shape ? 128 : 0) + (stroke.rulerSnap ? 104 : 0) + estimateRasterPointBytes(stroke.points);
}

function estimateRasterGeometryBytes(entry: CachedStroke): number {
  return estimatePreparedGeometryBytes(entry.geometry) + 256 + entry.stroke.points.length * 24;
}

export function packRasterStrokes(changes: readonly Stroke[]): StrokeDelta {
  const backings = new Array<CompactPointsBacking | undefined>(changes.length);
  let plainValues = 0;
  let compact32Values = 0;
  let compact64Values = 0;
  for (let index = 0; index < changes.length; index++) {
    const { points } = changes[index];
    const backing = getCompactPointsBacking(points);
    backings[index] = backing;
    if (!backing) {
      plainValues += points.length * pointStride;
      continue;
    }
    if (backing.data instanceof Float64Array) compact64Values += backing.data.length;
    else compact32Values += backing.data.length;
  }
  const buffer = new Float64Array(plainValues);
  const compactPoints = compact32Values ? new Float32Array(compact32Values) : undefined;
  const compactPoints64 = compact64Values ? new Float64Array(compact64Values) : undefined;
  let extended: StrokeDelta['extended'];
  let offset = 0;
  let compact32Offset = 0;
  let compact64Offset = 0;
  const strokes = new Array<RasterStrokeHeader>(changes.length);
  for (let index = 0; index < changes.length; index++) {
    const stroke = changes[index];
    const { points } = stroke;
    const backing = backings[index];
    const header: RasterStrokeHeader = { ...rasterStrokeFields(stroke), pointCount: points.length };
    strokes[index] = header;
    if (backing) {
      if (backing.data instanceof Float64Array && compactPoints64) {
        compactPoints64.set(backing.data, compact64Offset);
        compact64Offset += backing.data.length;
        header.compactFormat = { stride: backing.stride, baseTimestamp: backing.baseTimestamp, float64: true };
        continue;
      }
      if (backing.data instanceof Float32Array && compactPoints) {
        compactPoints.set(backing.data, compact32Offset);
        compact32Offset += backing.data.length;
        header.compactFormat = { stride: backing.stride, baseTimestamp: backing.baseTimestamp };
        continue;
      }
    }
    for (let pointIndex = 0; pointIndex < points.length; pointIndex++) {
      const point = points[pointIndex];
      if (isExtendedPoint(point)) {
        if (!extended) extended = new Map();
        extended.set(offset, point);
      }
      buffer[offset] = point.x;
      buffer[offset + 1] = point.y;
      buffer[offset + 2] = point.pressure;
      buffer[offset + 3] = point.tiltX;
      buffer[offset + 4] = point.tiltY;
      buffer[offset + 5] = point.timestamp;
      offset += pointStride;
    }
  }
  return { strokes, points: buffer, compactPoints, compactPoints64, extended };
}

interface CachedStroke {
  stroke: Stroke;
  zoom?: number;
  engineV2?: boolean;
  geometry?: PreparedStrokeGeometry;
  geometryBytes?: number;
}

export class InkRasterCache {
  private readonly strokes = new Map<string, CachedStroke>();
  private readonly segments = new StrokeSegmentCache();
  private readonly geometryOrder = new Set<string>();
  private readonly internBrush = createBrushInterner();
  private strokeBytes = 0;
  private geometryBytes = 0;
  private maxStrokeEntries = maxCachedRasterStrokes;
  private maxGeometryEntries = maxCachedRasterGeometry;

  setBudgets(strokeEntries: number, geometryEntries: number): void {
    this.maxStrokeEntries = strokeEntries;
    this.maxGeometryEntries = geometryEntries;
    this.trim(strokeEntries, geometryEntries);
  }

  getBytes(): RasterCacheBytes {
    return { strokeBytes: this.strokeBytes, geometryBytes: this.geometryBytes };
  }

  evictToBytes(targetBytes: number, deadlineMs: number, protectedIds: ReadonlySet<string> = new Set()): number {
    const before = this.strokeBytes + this.geometryBytes;
    const goal = Math.max(0, targetBytes);
    for (const [id, entry] of this.strokes) {
      if (this.strokeBytes + this.geometryBytes <= goal || performance.now() >= deadlineMs) break;
      if (protectedIds.has(id)) continue;
      this.deleteGeometry(entry);
      this.strokeBytes = Math.max(0, this.strokeBytes - estimateRasterStrokeBytes(entry.stroke));
      this.strokes.delete(id);
      this.geometryOrder.delete(id);
    }
    return Math.max(0, before - this.strokeBytes - this.geometryBytes);
  }

  private deleteGeometry(entry: CachedStroke): void {
    if (!entry.geometry) return;
    this.geometryBytes = Math.max(0, this.geometryBytes - (entry.geometryBytes ?? estimateRasterGeometryBytes(entry)));
    entry.geometryBytes = undefined;
    strokeGeometryCache.deleteCustomGeometryPath(entry.geometry);
    strokeGeometryCache.deleteStroke(entry.stroke.id);
    entry.geometry = undefined;
    entry.zoom = undefined;
    entry.engineV2 = undefined;
  }

  remove(strokeIds: string[]): void {
    for (const id of strokeIds) {
      const entry = this.strokes.get(id);
      if (entry) {
        this.deleteGeometry(entry);
        this.strokeBytes = Math.max(0, this.strokeBytes - estimateRasterStrokeBytes(entry.stroke));
        this.strokes.delete(id);
      }
      this.geometryOrder.delete(id);
    }
  }

  clear(): void {
    this.strokes.clear();
    this.segments.clear();
    this.geometryOrder.clear();
    this.strokeBytes = 0;
    this.geometryBytes = 0;
  }

  trim(maxEntries: number, maxGeometry = maxCachedRasterGeometry, protectedIds: ReadonlySet<string> = new Set()): void {
    const geometryLimit = Math.max(0, Math.floor(maxGeometry));
    while (this.geometryOrder.size > geometryLimit) {
      const oldestId = this.geometryOrder.values().next().value;
      if (oldestId === undefined) break;
      this.geometryOrder.delete(oldestId);
      const oldest = this.strokes.get(oldestId);
      if (oldest) {
        this.deleteGeometry(oldest);
      }
    }
    const entryLimit = Math.max(0, Math.floor(maxEntries));
    if (this.strokes.size > entryLimit) {
      const limit = Math.max(entryLimit, protectedIds.size);
      for (const id of this.strokes.keys()) {
        if (this.strokes.size <= limit) break;
        if (protectedIds.has(id)) continue;
        const entry = this.strokes.get(id);
        if (entry) {
          this.deleteGeometry(entry);
          this.strokeBytes = Math.max(0, this.strokeBytes - estimateRasterStrokeBytes(entry.stroke));
        }
        this.strokes.delete(id);
        this.geometryOrder.delete(id);
      }
    }
    if (entryLimit === 0 && protectedIds.size === 0) {
      this.segments.clear();
    }
  }

  private apply(delta: StrokeDelta): void {
    const { strokes, points: buffer, extended, compactPoints, compactPoints64 } = delta;
    let offset = 0;
    let compact32Offset = 0;
    let compact64Offset = 0;
    for (const { pointCount, compactFormat, ...fields } of strokes) {
      let points: Stroke['points'];
      const previous = this.strokes.get(fields.id);
      if (compactFormat?.float64 && compactPoints64 && compact64Offset + pointCount * compactFormat.stride <= compactPoints64.length) {
        const len = pointCount * compactFormat.stride;
        const data = strokes.length > 1
          ? compactPoints64.slice(compact64Offset, compact64Offset + len)
          : compactPoints64.subarray(compact64Offset, compact64Offset + len);
        compact64Offset += len;
        points = createCompactStrokePoints({ data, stride: compactFormat.stride, baseTimestamp: compactFormat.baseTimestamp });
      } else if (compactFormat && !compactFormat.float64 && compactPoints && compact32Offset + pointCount * compactFormat.stride <= compactPoints.length) {
        const len = pointCount * compactFormat.stride;
        const data = strokes.length > 1
          ? compactPoints.slice(compact32Offset, compact32Offset + len)
          : compactPoints.subarray(compact32Offset, compact32Offset + len);
        compact32Offset += len;
        points = createCompactStrokePoints({ data, stride: compactFormat.stride, baseTimestamp: compactFormat.baseTimestamp });
      } else {
        const packed = compactPackedStrokePoints(buffer, offset, pointCount, 1);
        offset += pointCount * pointStride;
        points = extended ? packed.map((point, index) => extended.get(offset - pointCount * pointStride + index * pointStride) ?? point) : packed;
      }
      const stroke = restoreRasterStroke({ ...fields, brush: this.internBrush(fields.brush) }, points);
      const bytes = estimateRasterStrokeBytes(stroke);
      if (previous) {
        this.deleteGeometry(previous);
        this.geometryOrder.delete(stroke.id);
        this.strokeBytes = Math.max(0, this.strokeBytes - estimateRasterStrokeBytes(previous.stroke));
      }
      this.strokes.set(stroke.id, { stroke });
      this.strokeBytes += bytes;
    }
  }

  render({ id, tile, strokeIds, delta }: Extract<InkRasterMessage, { kind: 'render' }>): InkRasterResponse {
    if (delta) this.apply(delta);
    const missing: string[] = [];
    const entries: CachedStroke[] = [];
    for (const strokeId of strokeIds) {
      const entry = this.strokes.get(strokeId);
      if (!entry) {
        missing.push(strokeId);
        continue;
      }
      this.strokes.delete(strokeId);
      this.strokes.set(strokeId, entry);
      entries.push(entry);
    }
    this.trim(this.maxStrokeEntries, this.maxGeometryEntries, new Set(strokeIds));
    if (missing.length) return { id, kind: 'missing', strokeIds: missing };
    const { bounds, zoom, opacities, previewLegacyWithV2 = false } = tile;
    const overviewZoom = zoom < .25;
    const strokes = entries.map((entry, index) => {
      const { stroke } = entry;
      if (overviewZoom && canBatchOverviewStroke(stroke, zoom)) {
        this.deleteGeometry(entry);
        this.geometryOrder.delete(stroke.id);
        return { stroke, geometry: undefined, opacity: opacities?.[index] };
      }
      const engineV2 = shouldUseInkEngineV2(stroke, previewLegacyWithV2);
      let geometry = this.segments.get(stroke, zoom, bounds);
      if (!geometry) {
        const geometryZoom = engineV2 ? strokeGeometryZoomBucket(stroke, zoom, previewLegacyWithV2) : geometryZoomBucket(zoom);
        if (entry.zoom !== geometryZoom || entry.engineV2 !== engineV2) {
          this.deleteGeometry(entry);
          const prepared = prepareStrokeGeometry(stroke, geometryZoom, { previewLegacyWithV2 });
          entry.geometry = longCapsuleRingCount(prepared) ? compactPreparedGeometry(prepared) : prepared;
          const added = estimateRasterGeometryBytes(entry);
          entry.geometryBytes = added;
          this.geometryBytes += added;
          entry.zoom = geometryZoom;
          entry.engineV2 = engineV2;
          this.geometryOrder.delete(stroke.id);
          this.geometryOrder.add(stroke.id);
          while (this.geometryOrder.size > this.maxGeometryEntries) {
            const oldestId = this.geometryOrder.values().next().value;
            if (oldestId === undefined) break;
            this.geometryOrder.delete(oldestId);
            const oldest = this.strokes.get(oldestId);
            if (oldest) {
              this.deleteGeometry(oldest);
            }
          }
        }
        geometry = entry.geometry;
      }
      if (entry.geometry) {
        this.geometryOrder.delete(stroke.id);
        this.geometryOrder.add(stroke.id);
      }
      return { stroke, geometry, opacity: opacities?.[index] };
    });
    const bitmap = rasterizeInkTile({ ...tile, strokes }, true);
    // Caching a Path2D can drop the outline arrays from the retained geometry.
    for (const entry of entries) {
      if (!entry.geometry) continue;
      const post = estimateRasterGeometryBytes(entry);
      const prev = entry.geometryBytes ?? post;
      if (post !== prev) {
        entry.geometryBytes = post;
        this.geometryBytes = Math.max(0, this.geometryBytes + (post - prev));
      }
    }
    return { id, kind: 'bitmap', bitmap };
  }
}

let scratchCtor: typeof OffscreenCanvas | undefined;
let scratchCanvas: OffscreenCanvas | undefined;
let scratchCtx: OffscreenCanvasRenderingContext2D | null = null;
let scratchWidth = 0;
let scratchHeight = 0;

function acquireScratchCanvas(width: number, height: number): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } {
  if (!scratchCanvas || !scratchCtx || scratchCtor !== OffscreenCanvas) {
    scratchCtor = OffscreenCanvas;
    scratchCanvas = new OffscreenCanvas(width, height);
    scratchCtx = scratchCanvas.getContext('2d');
    if (!scratchCtx) {
      scratchCanvas = undefined;
      scratchWidth = 0;
      scratchHeight = 0;
      throw new Error('OffscreenCanvas 2D context unavailable');
    }
    scratchWidth = width;
    scratchHeight = height;
  } else if (scratchWidth !== width || scratchHeight !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
    scratchWidth = width;
    scratchHeight = height;
  }
  return { canvas: scratchCanvas, ctx: scratchCtx };
}

export function rasterizeInkTile(request: InkRasterRequest, cachePaths = false): ImageBitmap {
  const { width, height, scale, translateX, translateY, darkPaper, strokes, previewLegacyWithV2 = false } = request;
  const { canvas, ctx } = acquireScratchCanvas(width, height);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect?.(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, translateX, translateY);
  const zoom = request.zoom;
  const overview = zoom !== undefined && zoom < .25 ? createOverviewStrokeBatch(ctx, zoom, darkPaper) : undefined;
  for (const { stroke, geometry, opacity = 1 } of strokes) {
    if (opacity > 0) {
      if (overview?.add(stroke, opacity)) continue;
      const engineV2 = shouldUseInkEngineV2(stroke, previewLegacyWithV2);
      const prepared = geometry ?? (engineV2 && (zoom !== undefined || previewLegacyWithV2)
        ? prepareStrokeGeometry(stroke, zoom ?? 1, { previewLegacyWithV2 }) : undefined);
      drawStroke(ctx, stroke, darkPaper, cachePaths, prepared, opacity, false, false, previewLegacyWithV2, cachePaths);
    }
  }
  overview?.flush();
  return canvas.transferToImageBitmap();
}
