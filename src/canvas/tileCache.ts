import RBush from 'rbush';
import { maximumStrokeRadius } from '../engine/pressure';
import type { StrokeSpatialIndex } from '../engine/spatialIndex';
import { shouldUseInkEngineV2 } from '../engine/v2';
import { getIncrementalStrokeChanges } from '../store/useInkStore';
import { isStrokeMetadataOnlyUpdate } from '../sync/strokeMetadataPatch';
import type { BBox, LayerId, Stroke } from '../types/ink';
import { prepareStrokeGeometry, prepareStrokeGeometryBatch, strokeGeometryZoomBucket } from '../workers/inkGeometryClient';
import type { PreparedStrokeGeometry } from '../workers/inkGeometryClient';
import { canRasterizeInWorker, getInkRasterWorkerStats, rasterizeInkTileIncrementally, releaseRasterStrokes } from '../workers/inkRasterClient';
import { boundsTouch, combineBounds, mergeDirtyRects } from './dirtyRects';
import type { Camera } from './geometry';
import { strokeBounds, strokeDisplayBounds } from './geometry';
import { StrokeSegmentCache } from './strokeSegmentCache';
import { canBatchOverviewStroke, createOverviewStrokeBatch, drawStroke } from './strokeRenderer';
import { strokeFadeOpacity } from '../sync/workspaceSyncUiState';
import { canvasMemoryGovernor, GPU_CANVAS_MEMORY_MULTIPLIER } from '../runtime/canvasMemoryGovernor';
import { getHostMemoryBudgets, subscribeHostMemoryTier } from '../runtime/hostMemoryTier';
import { deferDuringWritingFreeze, isWritingFrozen } from '../runtime/writingFreeze';
import { strokeGeometryCache } from './strokeGeometryCache';
import { isLongCapsuleGeometry } from './capsuleRaster';
import type { LiveInkLayer, LiveV2Overlay } from './liveInk';

const baseTileSize = 512;
let { tilePixels: pixelBudget, globalTilePixels: globalPixelBudget, idleTilePixels: activeIdlePixelBudget } = getHostMemoryBudgets();
const zoomBackdropIdleMs = 2500;
const maxBitmapSize = 4096;
const maxBatch = 256;
const maxTilesPerPaint = 256;
const maxZoomFallbackStrokes = 512;
const zoomFallbackMs = 4;
const minPyramidLevel = -6;
const maxPyramidLevel = 6;
// Give the rasterizer room to antialias paths crossing a tile boundary.
const bitmapGutter = 32;
const maxQueryPadding = 16;
const blitEpsilon = .01;

function geometryZoomBucket(cameraZoom: number): number {
  if (cameraZoom >= .75) return 1;
  if (cameraZoom >= .5) return .5;
  if (cameraZoom >= .25) return .25;
  if (cameraZoom >= .125) return .125;
  return .0625;
}

export function tilePyramidLevel(screenScale: number): number {
  if (!Number.isFinite(screenScale) || screenScale <= 0) return 0;
  return Math.max(minPyramidLevel, Math.min(maxPyramidLevel, Math.floor(Math.log2(screenScale) + 0.5)));
}

export function tileWorldSizeForLevel(level: number): number {
  return baseTileSize / 2 ** Math.max(minPyramidLevel, Math.min(maxPyramidLevel, Math.round(level)));
}

function queryPaddingForScale(screenScale: number): number {
  const needed = Math.min(maxQueryPadding, 1 / screenScale);
  if (needed <= 1) return 1;
  if (needed <= 2) return 2;
  if (needed <= 4) return 4;
  if (needed <= 8) return 8;
  return maxQueryPadding;
}

function tileBitmapDimensions(scale: number, gutter: number, tileSize: number): { width: number; height: number } {
  const size = Math.ceil(tileSize * scale) + 2 * gutter;
  return { width: size, height: size };
}

function tileWorldBounds(tile: Pick<Tile, 'x' | 'y' | 'size'>, scale: number, gutter: number): BBox {
  const pad = gutter / scale;
  return { minX: tile.x - pad, minY: tile.y - pad, maxX: tile.x + tile.size + pad, maxY: tile.y + tile.size + pad };
}

interface Content {
  strokes: readonly Stroke[];
  index: StrokeSpatialIndex;
  order: ReadonlyMap<string, number>;
  layers: ReadonlySet<LayerId>;
  layerOrder?: ReadonlyMap<LayerId, number>;
  layerOpacity?: ReadonlyMap<LayerId, number>;
  strokeOpacity?: (stroke: Stroke) => number;
  resolveLayer?: (stroke: Stroke) => LayerId;
  hidden: ReadonlySet<string>;
  fade?: { ids: ReadonlySet<string>; startedAt: number; bounds: BBox[] };
  darkPaper: boolean;
  previewLegacyWithV2?: boolean;
}

function layerId(content: Content, stroke: Stroke): LayerId {
  return content.resolveLayer?.(stroke) ?? stroke.layerId;
}

function compareStrokes(content: Content, a: Stroke, b: Stroke): number {
  const rank = (stroke: Stroke) => content.layerOrder?.get(layerId(content, stroke)) ?? -1;
  const aOrder = content.order.get(a.id) ?? Infinity;
  const bOrder = content.order.get(b.id) ?? Infinity;
  return rank(a) - rank(b) || (aOrder === bOrder ? 0 : aOrder - bOrder);
}

function drawLayerStroke(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, content: Content,
  stroke: Stroke, geometry?: PreparedStrokeGeometry, cache = true, dimmed = false, deviceClip?: BBox): boolean {
  const authorOpacity = content.strokeOpacity?.(stroke) ?? 1;
  let opacity = content.layerOpacity?.get(layerId(content, stroke));
  if (authorOpacity !== 1) opacity = (opacity ?? 1) * authorOpacity;
  if (content.fade?.ids.has(stroke.id)) {
    opacity = (opacity ?? 1) * strokeFadeOpacity(content.fade.startedAt, performance.now());
  }
  if (opacity !== undefined && opacity <= 0) return false;
  if (deviceClip && isLongCapsuleGeometry(geometry)) drawStroke(ctx, stroke, content.darkPaper, cache, geometry, opacity ?? 1, dimmed, false,
    content.previewLegacyWithV2, false, { deviceClip });
  else if (dimmed) drawStroke(ctx, stroke, content.darkPaper, cache, geometry, opacity ?? 1, true);
  else if (opacity === undefined) drawStroke(ctx, stroke, content.darkPaper, cache, geometry);
  else drawStroke(ctx, stroke, content.darkPaper, cache, geometry, opacity);
  return true;
}

interface Bitmap {
  canvas: HTMLCanvasElement | OffscreenCanvas | ImageBitmap;
  scale: number;
  gutter: number;
  zoom: number;
}

interface Tile {
  key: string;
  level: number;
  size: number;
  x: number;
  y: number;
  bounds: BBox;
  padding: number;
  strokes: Stroke[];
  glowRadius: number;
  scanned: number;
  hit: number;
  revision: number;
  rasterRevision: number;
  bitmap?: Bitmap;
  rasterPending?: boolean;
  pendingDeltaStrokes?: Stroke[];
  stale?: boolean;
  needsImmediateFallback?: boolean;
  split?: { at: number; before?: Bitmap; after?: Bitmap; replayFrom: number };
}

interface TilePlacement {
  left: number;
  top: number;
  width: number;
  height: number;
  exactX: number;
  exactY: number;
  gutter: number;
}

interface VisibleTile {
  tile: Tile;
  placement: TilePlacement;
}

interface TileBlit {
  bitmap: Bitmap;
  placement: TilePlacement;
  covered: BBox;
  pending?: readonly Stroke[];
}

interface UnpaintedTile {
  tile: Tile;
  covered: BBox;
}

interface ZoomBackdrop {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  screenScale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  revision: number;
  crisp: boolean;
}

interface ProjectedBackdrop {
  canvas: ZoomBackdrop['canvas'];
  destination: BBox;
  covered: BBox;
}

interface ZoomFallbackBudget {
  remaining: number;
  deadline?: number;
}

interface PaintedFrame {
  screenScale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  zoom: number;
  rasterZoom: number;
  zoomSettled: boolean;
  visible: VisibleTile[];
  deferred: Set<Tile>;
  bounds: BBox;
  revision: number;
  scanned: number;
  hit: number;
  focused?: ReadonlySet<string>;
  crisp: boolean;
  zoomPlaceholder: boolean;
}

interface MainThreadRaster {
  tile: Tile;
  revision: number;
  bitmap: Bitmap;
  draw: (stroke: Stroke) => void;
  finish: () => void;
  next: number;
}

const maxRasterJobs = 4;

function emptyFrameStats() {
  return { indexScanned: 0, indexHit: 0, indexHitRate: 0, drawStrokeCalls: 0, repaintPixels: 0, visibleTiles: 0, canRasterize: false };
}

interface LiveInk {
  stroke: Stroke;
  points: Stroke['points'];
  samples: number;
  snappedShape: Stroke['snappedShape'];
  rulerSnap: Stroke['rulerSnap'];
  final: boolean;
  bounds: BBox;
  geometry: PreparedStrokeGeometry;
  incremental?: LiveV2Overlay;
}

interface MountedCacheEntry {
  invalidate: () => void;
  offscreen: boolean;
  lastUsedAt: number;
  lastUsedSeq: number;
}

let cacheAccessSeq = 0;
const mountedCaches = new Map<InkTileCache, MountedCacheEntry>();

function touchMountedCache(cache: InkTileCache): void {
  const entry = mountedCaches.get(cache);
  if (!entry) return;
  entry.lastUsedAt = performance.now();
  entry.lastUsedSeq = ++cacheAccessSeq;
}

export function setTileCacheVisibility(cache: InkTileCache, offscreen: boolean): void {
  const entry = mountedCaches.get(cache);
  if (!entry) return;
  const becameOffscreen = offscreen && !entry.offscreen;
  entry.offscreen = offscreen;
  if (!offscreen) {
    entry.lastUsedAt = performance.now();
    entry.lastUsedSeq = ++cacheAccessSeq;
  }
  if (becameOffscreen && cache.stats().bytes > 0) canvasMemoryGovernor.scheduleIdleTrim();
}

export function enforceGlobalPixelBudget(): void {
  if (isWritingFrozen()) {
    canvasMemoryGovernor.enforceBudget();
    deferDuringWritingFreeze('ink-tile-cache-idle-trim', () => canvasMemoryGovernor.scheduleIdleTrim());
    return;
  }
  let activePixels = 0, offscreenPixels = 0;
  for (const [cache, entry] of mountedCaches) {
    const pixels = cache.stats().bytes / 4;
    if (entry.offscreen) offscreenPixels += pixels;
    else activePixels += pixels;
  }
  if (offscreenPixels > 0 || activePixels > activeIdlePixelBudget) canvasMemoryGovernor.scheduleIdleTrim();
  let total = activePixels + offscreenPixels;
  if (total <= globalPixelBudget) {
    canvasMemoryGovernor.enforceBudget();
    return;
  }
  const ordered = [...mountedCaches.entries()].sort(([, a], [, b]) =>
    Number(b.offscreen) - Number(a.offscreen) ||
    a.lastUsedAt - b.lastUsedAt ||
    a.lastUsedSeq - b.lastUsedSeq
  );
  for (const [cache, entry] of ordered) {
    if (total <= globalPixelBudget) break;
    const before = cache.stats().bytes / 4;
    if (before <= 0) continue;
    cache.evictToPixelBudget(Math.max(0, Math.floor(before - (total - globalPixelBudget))), !entry.offscreen);
    total -= before - cache.stats().bytes / 4;
  }
  canvasMemoryGovernor.enforceBudget();
}

function registerTileMemorySubsystem(offscreen: boolean): void {
  const getBytes = () => {
    let bytes = 0;
    for (const [cache, entry] of mountedCaches) {
      if (entry.offscreen === offscreen) bytes += cache.stats().bytes;
    }
    return bytes * GPU_CANVAS_MEMORY_MULTIPLIER;
  };
  const evict = (targetReductionBytes: number, deadlineMs: number) => {
    const ordered = [...mountedCaches.entries()]
      .filter(([, entry]) => entry.offscreen === offscreen)
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt || a.lastUsedSeq - b.lastUsedSeq);
    let freedBytes = 0;
    for (const [cache] of ordered) {
      if (freedBytes >= targetReductionBytes || performance.now() >= deadlineMs) break;
      const before = cache.stats().bytes;
      if (before <= 0) continue;
      const remaining = (targetReductionBytes - freedBytes) / GPU_CANVAS_MEMORY_MULTIPLIER;
      cache.evictToPixelBudget(Math.max(0, Math.floor((before - remaining) / 4)), !offscreen, deadlineMs);
      freedBytes += Math.max(0, before - cache.stats().bytes) * GPU_CANVAS_MEMORY_MULTIPLIER;
    }
    return freedBytes;
  };
  canvasMemoryGovernor.register({
    id: offscreen ? 'ink-tile-caches-offscreen' : 'ink-tile-caches-active',
    tier: offscreen ? 1 : 2,
    getBytes,
    evict: (targetReductionBytes, _pressure, deadlineMs) => evict(targetReductionBytes, deadlineMs),
    idleTrim: {
      get targetBytes() { return offscreen ? 0 : activeIdlePixelBudget * 4 * GPU_CANVAS_MEMORY_MULTIPLIER; },
      evictToBytes: (targetBytes, deadlineMs) => evict(getBytes() - targetBytes, deadlineMs),
    },
  });
}

registerTileMemorySubsystem(true);
registerTileMemorySubsystem(false);
subscribeHostMemoryTier((tier) => {
  const budgets = getHostMemoryBudgets(tier);
  pixelBudget = budgets.tilePixels;
  globalPixelBudget = budgets.globalTilePixels;
  activeIdlePixelBudget = budgets.idleTilePixels;
  enforceGlobalPixelBudget();
});

export function registerTileCache(cache: InkTileCache, invalidate: () => void, offscreen = false): () => void {
  const entry: MountedCacheEntry = {
    invalidate,
    offscreen,
    lastUsedAt: performance.now(),
    lastUsedSeq: ++cacheAccessSeq,
  };
  mountedCaches.set(cache, entry);
  const unregisterViewport = strokeGeometryCache.registerViewport((id) => !entry.offscreen && cache.isStrokeInViewport(id));
  return () => {
    unregisterViewport();
    mountedCaches.delete(cache);
    cache.clear();
  };
}

export function getTileCacheStats(): { entries: number; bytes: number } {
  let entries = 0, bytes = 0;
  for (const cache of mountedCaches.keys()) {
    const stats = cache.stats();
    entries += stats.entries;
    bytes += stats.bytes;
  }
  return { entries, bytes };
}

export function getCanvasRenderStats() {
  return [...mountedCaches.keys()].map((cache) => cache.renderStats());
}

export function clearTileCaches(): void {
  for (const [cache, { invalidate }] of mountedCaches) {
    cache.clear();
    invalidate();
  }
}

function tilePlacement(tile: Tile, scale: number, offsetX: number, offsetY: number): TilePlacement {
  const exactX = tile.x * scale + offsetX;
  const exactY = tile.y * scale + offsetY;
  // Integer edges assign device pixels to a single tile; source offsets in blit preserve exact subpixel alignment.
  const left = Math.round(exactX);
  const top = Math.round(exactY);
  return {
    left, top,
    width: Math.round((tile.x + tile.size) * scale + offsetX) - left,
    height: Math.round((tile.y + tile.size) * scale + offsetY) - top,
    exactX,
    exactY,
    gutter: Math.max(bitmapGutter, Math.ceil(tile.glowRadius * scale)),
  };
}

function beginRaster(tile: Tile, placement: TilePlacement, scale: number, zoom: number, content: Content,
  geometry: (stroke: Stroke) => PreparedStrokeGeometry | undefined, previous: Bitmap['canvas'] | null | undefined,
  onDraw: () => void) {
  const { gutter } = placement;
  let canvas = previous && 'getContext' in previous ? previous : undefined;
  const { width: bitmapWidth, height: bitmapHeight } = tileBitmapDimensions(scale, gutter, tile.size);
  if (canvas?.width !== bitmapWidth || canvas.height !== bitmapHeight) {
    canvas = undefined;
  }
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;
  try {
    canvas ??= typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(bitmapWidth, bitmapHeight) : undefined;
    ctx = canvas?.getContext('2d') as typeof ctx;
  } catch { /* Fall back to a DOM canvas when OffscreenCanvas is unavailable. */ }
  if (!ctx) {
    canvas = document.createElement('canvas');
    canvas.width = bitmapWidth;
    canvas.height = bitmapHeight;
    ctx = canvas.getContext('2d');
  }
  if (!ctx || !canvas) return;
  if (canvas === previous) {
    ctx.resetTransform();
    ctx.clearRect(0, 0, bitmapWidth, bitmapHeight);
  }
  ctx.setTransform(scale, 0, 0, scale, gutter - tile.x * scale, gutter - tile.y * scale);
  const batch = zoom < .25 && !content.fade ? createOverviewStrokeBatch(ctx, zoom, content.darkPaper) : undefined;
  return {
    bitmap: { canvas, scale, gutter, zoom },
    draw(stroke: Stroke) {
      const opacity = (content.layerOpacity?.get(layerId(content, stroke)) ?? 1) * (content.strokeOpacity?.(stroke) ?? 1);
      if (batch?.add(stroke, opacity) || drawLayerStroke(ctx, content, stroke, geometry(stroke))) onDraw();
    },
    finish: () => batch?.flush(),
  };
}

function rasterize(tile: Tile, placement: TilePlacement, scale: number, zoom: number, content: Content,
  geometry: (stroke: Stroke) => PreparedStrokeGeometry | undefined, previous: Bitmap['canvas'] | null | undefined = tile.bitmap?.canvas,
  onDraw = () => {},
  start = 0, end = tile.strokes.length): Bitmap | undefined {
  const raster = beginRaster(tile, placement, scale, zoom, content, geometry, previous, onDraw);
  if (!raster) return;
  for (let i = start; i < end; i++) raster.draw(tile.strokes[i]);
  raster.finish();
  return raster.bitmap;
}

function releaseCanvas(canvas: Bitmap['canvas'] | undefined): void {
  if (!canvas) return;
  if ('close' in canvas) { canvas.close(); return; }
  canvas.width = 0;
  canvas.height = 0;
}

function releaseTile(tile: Tile): void {
  releaseSplit(tile);
  releaseCanvas(tile.bitmap?.canvas);
  tile.bitmap = undefined;
  tile.pendingDeltaStrokes = undefined;
  tile.stale = false;
  tile.needsImmediateFallback = false;
}

function intersectsBox(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function releaseSplit(tile: Tile): void {
  releaseCanvas(tile.split?.before?.canvas);
  if (tile.split?.after !== tile.bitmap) releaseCanvas(tile.split?.after?.canvas);
  tile.split = undefined;
}

function tilePixelCount(tile: Tile): number {
  const pixels = (bitmap: Bitmap | undefined) => bitmap ? bitmap.canvas.width * bitmap.canvas.height : 0;
  return pixels(tile.bitmap) + pixels(tile.split?.before) + (tile.split?.after === tile.bitmap ? 0 : pixels(tile.split?.after));
}

function matchesPlacement(bitmap: Bitmap | undefined, placement: TilePlacement, scale: number, zoom: number, tileSize: number): boolean {
  if (!bitmap || bitmap.gutter !== placement.gutter) return false;
  // Wheel input can return to the same nominal zoom with a subpixel scale difference.
  if ((bitmap.scale !== scale || bitmap.zoom !== zoom) &&
    (Math.abs(bitmap.scale - scale) * tileSize > blitEpsilon ||
      Math.abs(bitmap.zoom - zoom) > zoom * 1e-6 || geometryZoomBucket(bitmap.zoom) !== geometryZoomBucket(zoom))) return false;
  const { width, height } = tileBitmapDimensions(bitmap.scale, bitmap.gutter, tileSize);
  return bitmap.canvas.width === width && bitmap.canvas.height === height;
}

function canBlitRegion(bitmap: Bitmap | undefined, placement: TilePlacement, screenScale: number, covered: BBox): bitmap is Bitmap {
  if (!bitmap || !bitmap.canvas.width || !bitmap.canvas.height || bitmap.scale <= 0 || screenScale <= 0) return false;
  const { sx, sy, sw, sh } = blitSource(bitmap, placement, screenScale, covered);
  return sx >= -blitEpsilon && sy >= -blitEpsilon && sw > 0 && sh > 0 &&
    sx < bitmap.canvas.width && sy < bitmap.canvas.height && sx + sw > 0 && sy + sh > 0 &&
    sx + sw <= bitmap.canvas.width + blitEpsilon && sy + sh <= bitmap.canvas.height + blitEpsilon;
}

function closestPyramidChildren(tiles: Iterable<Tile>, level: number, size: number) {
  const byAncestor = new Map<string, { level: number; tiles: Tile[] }>();
  for (const tile of tiles) {
    if (tile.stale || !tile.bitmap || tile.level <= level) continue;
    const key = `${level}:${Math.floor(tile.x / size)}:${Math.floor(tile.y / size)}`;
    const closest = byAncestor.get(key);
    if (!closest || tile.level < closest.level) byAncestor.set(key, { level: tile.level, tiles: [tile] });
    else if (tile.level === closest.level) closest.tiles.push(tile);
  }
  return byAncestor;
}

function intersect(a: BBox, b: BBox): BBox | undefined {
  const minX = Math.max(a.minX, b.minX), maxX = Math.min(a.maxX, b.maxX);
  const minY = Math.max(a.minY, b.minY), maxY = Math.min(a.maxY, b.maxY);
  return maxX > minX && maxY > minY ? { minX, maxX, minY, maxY } : undefined;
}

function reorderedStrokes(previous: readonly Stroke[], current: readonly Stroke[]): Stroke[] {
  const previousPosition = new Map(previous.map(({ id }, index) => [id, index]));
  const common = current.flatMap((stroke) => {
    const index = previousPosition.get(stroke.id);
    return index === undefined ? [] : [{ stroke, index }];
  });
  const tails: number[] = [];
  const tailIndices: number[] = [];
  const previousIndices = new Array<number>(common.length);
  for (let i = 0; i < common.length; i++) {
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (tails[middle] < common[i].index) low = middle + 1;
      else high = middle;
    }
    tails[low] = common[i].index;
    previousIndices[i] = low ? tailIndices[low - 1] : -1;
    tailIndices[low] = i;
  }
  const stable = new Set<number>();
  let cursor = tailIndices.at(-1) ?? -1;
  while (cursor >= 0) {
    stable.add(cursor);
    cursor = previousIndices[cursor];
  }
  return common.flatMap(({ stroke }, index) => stable.has(index) ? [] : [stroke]);
}

function isPureTailDelta(
  previous: readonly Stroke[],
  current: readonly Stroke[],
  changes: { removed: readonly Stroke[]; inserted: readonly Stroke[] },
): boolean {
  const { removed, inserted } = changes;
  if (!removed.length && inserted.length > 0 && previous.length + inserted.length === current.length) {
    for (let i = 0; i < inserted.length; i++) {
      if (current[previous.length + i] !== inserted[i]) return false;
    }
    return true;
  }
  if (!inserted.length && removed.length > 0 && previous.length - removed.length === current.length) {
    for (let i = 0; i < removed.length; i++) {
      if (previous[current.length + i] !== removed[i]) return false;
    }
    return true;
  }
  return false;
}

type InkFootprint = Pick<LiveInk, 'stroke' | 'geometry' | 'bounds' | 'snappedShape' | 'rulerSnap'>;

function equalOutlinePoint(a: number[], b: number[]): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

function equalOutlineRing(a: number[][], b: number[][]): boolean {
  return a === b || (a.length === b.length && a.every((point, index) => equalOutlinePoint(point, b[index])));
}

function outlineSubpathDamage(a: number[][][], b: number[][][]): BBox | undefined {
  const shared = Math.min(a.length, b.length);
  let prefix = 0, suffix = 0;
  while (prefix < shared && equalOutlineRing(a[prefix], b[prefix])) prefix++;
  if (prefix === a.length && prefix === b.length) return;
  while (suffix < shared - prefix && equalOutlineRing(a[a.length - 1 - suffix], b[b.length - 1 - suffix])) suffix++;
  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const rings of [a, b]) {
    for (let index = prefix; index < rings.length - suffix; index++) {
      for (const [x, y] of rings[index]) {
        bounds.minX = Math.min(bounds.minX, x);
        bounds.minY = Math.min(bounds.minY, y);
        bounds.maxX = Math.max(bounds.maxX, x);
        bounds.maxY = Math.max(bounds.maxY, y);
      }
    }
  }
  return bounds;
}

function equalFlatRing(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function flatSubpathDamage(a: ArrayLike<number>[], b: ArrayLike<number>[]): BBox | undefined {
  const shared = Math.min(a.length, b.length);
  let prefix = 0, suffix = 0;
  while (prefix < shared && equalFlatRing(a[prefix], b[prefix])) prefix++;
  if (prefix === a.length && prefix === b.length) return;
  while (suffix < shared - prefix && equalFlatRing(a[a.length - 1 - suffix], b[b.length - 1 - suffix])) suffix++;
  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const rings of [a, b]) {
    for (let index = prefix; index < rings.length - suffix; index++) {
      const ring = rings[index];
      for (let i = 0; i < ring.length; i += 2) {
        const x = ring[i], y = ring[i + 1];
        bounds.minX = Math.min(bounds.minX, x);
        bounds.minY = Math.min(bounds.minY, y);
        bounds.maxX = Math.max(bounds.maxX, x);
        bounds.maxY = Math.max(bounds.maxY, y);
      }
    }
  }
  return bounds;
}

export function overlayDamage(before: InkFootprint, after: InkFootprint): BBox | undefined {
  const { brush } = after.stroke;
  if (brush.kind === 'pencil' || before.snappedShape || after.snappedShape || after.stroke.shape) {
    return combineBounds(before.bounds, after.bounds);
  }
  const oldFlatRings = before.geometry.outlineSubpathsFlat, flatRings = after.geometry.outlineSubpathsFlat;
  if (oldFlatRings && flatRings) return flatSubpathDamage(oldFlatRings, flatRings);
  if (oldFlatRings || flatRings) return combineBounds(before.bounds, after.bounds);
  const oldRings = before.geometry.outlineSubpaths, rings = after.geometry.outlineSubpaths;
  if (oldRings && rings) return outlineSubpathDamage(oldRings, rings);
  if (oldRings || rings) return combineBounds(before.bounds, after.bounds);
  const aFlat = before.geometry.outlineFlat, bFlat = after.geometry.outlineFlat;
  if (aFlat?.length && bFlat?.length) {
    const aCount = aFlat.length >>> 1, bCount = bFlat.length >>> 1;
    const shared = Math.min(aCount, bCount);
    let prefix = 0, suffix = 0;
    while (prefix < shared && aFlat[prefix * 2] === bFlat[prefix * 2] && aFlat[prefix * 2 + 1] === bFlat[prefix * 2 + 1]) prefix++;
    if (prefix === aCount && prefix === bCount) return;
    while (suffix < shared - prefix &&
      aFlat[(aCount - 1 - suffix) * 2] === bFlat[(bCount - 1 - suffix) * 2] &&
      aFlat[(aCount - 1 - suffix) * 2 + 1] === bFlat[(bCount - 1 - suffix) * 2 + 1]) suffix++;
    const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const flat of [aFlat, bFlat]) {
      const len = flat.length >>> 1;
      for (let i = prefix - 1; i <= len - suffix; i++) {
        const idx = ((i + len) % len) * 2;
        const x = flat[idx], y = flat[idx + 1];
        bounds.minX = Math.min(bounds.minX, x);
        bounds.minY = Math.min(bounds.minY, y);
        bounds.maxX = Math.max(bounds.maxX, x);
        bounds.maxY = Math.max(bounds.maxY, y);
      }
    }
    return bounds;
  }
  const a = before.geometry.outline, b = after.geometry.outline;
  if (a?.length && b?.length) {
    const shared = Math.min(a.length, b.length);
    let prefix = 0, suffix = 0;
    while (prefix < shared && equalOutlinePoint(a[prefix], b[prefix])) prefix++;
    if (prefix === a.length && prefix === b.length) return;
    while (suffix < shared - prefix && equalOutlinePoint(a[a.length - 1 - suffix], b[b.length - 1 - suffix])) suffix++;
    const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    // Include the neighboring control points for the midpoint quadratic joins at both ends.
    for (const points of [a, b]) for (let i = prefix - 1; i <= points.length - suffix; i++) {
      const [x, y] = points[(i + points.length) % points.length];
      bounds.minX = Math.min(bounds.minX, x);
      bounds.minY = Math.min(bounds.minY, y);
      bounds.maxX = Math.max(bounds.maxX, x);
      bounds.maxY = Math.max(bounds.maxY, y);
    }
    return bounds;
  }
  const oldLine = before.geometry.centerline, line = after.geometry.centerline;
  if (oldLine?.length && line?.length && !before.rulerSnap && !after.rulerSnap) {
    let prefix = 0;
    while (prefix < Math.min(oldLine.length, line.length) && oldLine[prefix].x === line[prefix].x &&
      oldLine[prefix].y === line[prefix].y) prefix++;
    if (prefix === oldLine.length && prefix === line.length) return;
    const start = Math.max(0, prefix - 2);
    return combineBounds(strokeBounds({ ...after.stroke, points: oldLine.slice(start) }),
      strokeBounds({ ...after.stroke, points: line.slice(start) }));
  }
  return combineBounds(before.bounds, after.bounds);
}

export function pixelBounds(frame: Pick<PaintedFrame, 'screenScale' | 'offsetX' | 'offsetY'>, box: BBox): BBox {
  const { screenScale: scale, offsetX, offsetY } = frame;
  return {
    minX: Math.floor(box.minX * scale + offsetX) - 2, minY: Math.floor(box.minY * scale + offsetY) - 2,
    maxX: Math.ceil(box.maxX * scale + offsetX) + 2, maxY: Math.ceil(box.maxY * scale + offsetY) + 2,
  };
}

function placementBounds({ left, top, width, height }: TilePlacement): BBox {
  return { minX: left, minY: top, maxX: left + width, maxY: top + height };
}

export function worldBounds(frame: Pick<PaintedFrame, 'screenScale' | 'offsetX' | 'offsetY'>, region: BBox, pad = 2): BBox {
  const { screenScale, offsetX, offsetY } = frame;
  return { minX: (region.minX - offsetX - pad) / screenScale, minY: (region.minY - offsetY - pad) / screenScale,
    maxX: (region.maxX - offsetX + pad) / screenScale, maxY: (region.maxY - offsetY + pad) / screenScale };
}

function sameLayerSet(a: ReadonlySet<LayerId>, b: ReadonlySet<LayerId>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function sameBandLayerOpacity(
  before: ReadonlyMap<LayerId, number> | undefined,
  after: ReadonlyMap<LayerId, number> | undefined,
  layers: ReadonlySet<LayerId>,
): boolean {
  if (before === after) return true;
  for (const id of layers) {
    if ((before?.get(id) ?? 1) !== (after?.get(id) ?? 1)) return false;
  }
  return true;
}

function contentShown(content: Content, stroke: Stroke, hidden = content.hidden): boolean {
  const layer = layerId(content, stroke);
  return content.layers.has(layer) && (content.layerOpacity?.get(layer) ?? 1) > 0 && !hidden.has(stroke.id);
}

function queryStrokes(content: Content, bounds: BBox): { strokes: Stroke[]; scanned: number; hit: number } {
  const candidates = content.index.queryViewport(bounds);
  const previewV2 = content.previewLegacyWithV2 ?? false;
  const strokes: Stroke[] = [];
  for (const stroke of candidates) {
    if (!contentShown(content, stroke)) continue;
    if (boundsTouch(strokeDisplayBounds(stroke, previewV2), bounds)) strokes.push(stroke);
  }
  return { strokes, scanned: candidates.length, hit: strokes.length };
}

function appendTileStrokes(tile: Tile, content: Content, appended: readonly Stroke[], contentRevision: number): boolean {
  if (tile.stale && !tile.pendingDeltaStrokes?.length) return false;
  const incoming = appended.filter((stroke) => intersectsBox(
    strokeDisplayBounds(stroke, content.previewLegacyWithV2 ?? false), tile.bounds,
  )).sort((a, b) => compareStrokes(content, a, b));
  const existingLast = tile.strokes.at(-1);
  if (!incoming.length || (existingLast && compareStrokes(content, existingLast, incoming[0]) > 0)) return false;
  if (tile.bitmap) {
    (tile.pendingDeltaStrokes ??= []).push(...incoming);
    tile.stale = true;
  }
  for (const stroke of incoming) {
    tile.strokes.push(stroke);
    if (stroke.brush.kind === 'neon') tile.glowRadius = Math.max(tile.glowRadius, maximumStrokeRadius(stroke.brush));
  }
  tile.scanned += incoming.length;
  tile.hit += incoming.length;
  tile.revision = contentRevision;
  tile.rasterRevision++;
  if (tile.split) releaseSplit(tile);
  return true;
}

function blitSource(bitmap: Bitmap, placement: TilePlacement, screenScale: number, { minX: x, minY: y, maxX, maxY }: BBox) {
  const ratio = bitmap.scale / screenScale;
  const sx = bitmap.gutter + (x - placement.exactX) * ratio;
  const sy = bitmap.gutter + (y - placement.exactY) * ratio;
  return { sx, sy, sw: (maxX - x) * ratio, sh: (maxY - y) * ratio };
}

function blit(ctx: CanvasRenderingContext2D, bitmap: Bitmap, placement: TilePlacement, screenScale: number, region: BBox): void {
  const { sx, sy, sw, sh } = blitSource(bitmap, placement, screenScale, region);
  const left = Math.max(0, sx), top = Math.max(0, sy);
  const right = Math.min(bitmap.canvas.width, sx + sw), bottom = Math.min(bitmap.canvas.height, sy + sh);
  if (right <= left || bottom <= top) return;
  ctx.drawImage(bitmap.canvas, left, top, right - left, bottom - top,
    region.minX, region.minY, region.maxX - region.minX, region.maxY - region.minY);
}

function exposedRegions(viewport: BBox, covered: BBox): BBox[] {
  return [
    { ...viewport, maxY: covered.minY },
    { ...viewport, minY: covered.maxY },
    { ...covered, minX: viewport.minX, maxX: covered.minX },
    { ...covered, minX: covered.maxX, maxX: viewport.maxX },
  ].filter((box) => box.maxX > box.minX && box.maxY > box.minY);
}

function uncoveredRegions(region: BBox, painted: BBox): BBox[] {
  const overlap = intersect(region, painted);
  return overlap ? exposedRegions(region, overlap) : [region];
}

function clearRegion(ctx: CanvasRenderingContext2D, region: BBox): void {
  ctx.clearRect(region.minX, region.minY, region.maxX - region.minX, region.maxY - region.minY);
}

/** The static ink layer is tiled independently from paper, objects and live ink. */
export class InkTileCache {
  private readonly tiles = new Map<string, Tile>();
  private readonly segments = new StrokeSegmentCache();
  private content?: Content;
  private orderedStrokes: readonly Stroke[] = [];
  private queryPadding = 0;
  private pending = false;
  private attemptedGeomKey = '';
  private readonly attemptedGeomIds = new Set<string>();
  private mainThreadRaster?: MainThreadRaster;
  private mainThreadRasterTimer?: ReturnType<typeof setTimeout>;
  private rasterJobs = 0;
  private hasWorkerStrokes = false;
  private contentRevision = 0;
  private contentDirty?: BBox[];
  private frame?: PaintedFrame;
  private replaceExternalFrame = false;
  private zoomBackdrop?: ZoomBackdrop;
  private zoomBackdropTimer?: ReturnType<typeof setTimeout>;
  private live: LiveInk[] = [];
  private frameStats = emptyFrameStats();
  private readonly countDraw = () => { this.frameStats.drawStrokeCalls++; };

  private geometryBucket(stroke: Stroke, zoom: number): number {
    return shouldUseInkEngineV2(stroke, this.content?.previewLegacyWithV2)
      ? strokeGeometryZoomBucket(stroke, zoom, this.content?.previewLegacyWithV2) : geometryZoomBucket(zoom);
  }

  private getGeometry(stroke: Stroke, zoom: number): PreparedStrokeGeometry | undefined {
    const bucket = this.geometryBucket(stroke, zoom);
    return strokeGeometryCache.getGeometry(stroke, bucket, this.content?.previewLegacyWithV2 ?? false);
  }

  private setGeometry(stroke: Stroke, zoom: number, geometry: PreparedStrokeGeometry): PreparedStrokeGeometry {
    const bucket = this.geometryBucket(stroke, zoom);
    return strokeGeometryCache.setGeometry(stroke, bucket, geometry, this.content?.previewLegacyWithV2 ?? false);
  }

  renderStats() {
    return { ...this.frameStats, segments: this.segments.stats(), raster: getInkRasterWorkerStats() };
  }

  invalidateSurface(): void {
    this.cancelMainThreadRaster();
    this.releaseZoomBackdrop();
    this.frame = undefined;
    this.live = [];
    this.contentDirty = undefined;
    this.frameStats = emptyFrameStats();
    this.replaceExternalFrame = false;
  }

  /** Rebuild an externally painted band synchronously before applying a transient edit. */
  adoptExternalPresentation(): void {
    this.invalidateSurface();
    this.replaceExternalFrame = true;
  }

  isStrokeInViewport(id: string): boolean {
    const { content, frame } = this;
    if (!content || !frame) return false;
    const stroke = content.index.get(id);
    if (!stroke || !contentShown(content, stroke)) return false;
    const bounds = content.index.getBounds(id);
    return bounds !== undefined && boundsTouch(bounds, frame.bounds);
  }

  stats(): { entries: number; bytes: number } {
    let bytes = this.zoomBackdrop ? 4 * this.zoomBackdrop.width * this.zoomBackdrop.height : 0;
    for (const tile of this.tiles.values()) bytes += 4 * tilePixelCount(tile);
    return { entries: this.tiles.size, bytes };
  }

  clear(): void {
    this.invalidateSurface();
    this.attemptedGeomKey = '';
    this.attemptedGeomIds.clear();
    if (this.hasWorkerStrokes) {
      releaseRasterStrokes(this.orderedStrokes, true);
      this.hasWorkerStrokes = false;
    }
    for (const tile of this.tiles.values()) releaseTile(tile);
    this.tiles.clear();
    if (this.orderedStrokes.length > 0) {
      strokeGeometryCache.deleteStrokes(this.orderedStrokes);
    }
    const otherActive = [...mountedCaches.keys()].some((cache) => cache !== this && cache.stats().entries > 0);
    if (!otherActive) {
      strokeGeometryCache.evictToBytes(0);
    }
    this.queryPadding = 0;
    this.segments.clear();
  }

  setContent(content: Content, strokeChanges?: { removed: readonly Stroke[]; inserted: readonly Stroke[] }): BBox[] {
    const before = this.content;
    const previousRevision = this.contentRevision;
    this.content = content;
    const changes = strokeChanges ?? (before && getIncrementalStrokeChanges(before.strokes, content.strokes));
    if (!before || before.darkPaper !== content.darkPaper || before.previewLegacyWithV2 !== content.previewLegacyWithV2 ||
      before.layerOrder !== content.layerOrder ||
      !sameLayerSet(before.layers, content.layers) ||
      !sameBandLayerOpacity(before.layerOpacity, content.layerOpacity, content.layers) ||
      before.strokeOpacity !== content.strokeOpacity || before.resolveLayer !== content.resolveLayer) {
      if (changes?.removed.length) releaseRasterStrokes(changes.removed);
      for (const tile of this.tiles.values()) releaseTile(tile);
      this.tiles.clear();
      if (before && before.previewLegacyWithV2 !== content.previewLegacyWithV2) {
        strokeGeometryCache.clear();
      }
      this.contentRevision++;
      this.releaseZoomBackdrop();
      this.contentDirty = undefined;
      this.orderedStrokes = content.strokes;
      return [];
    }
    if (changes?.removed.length && changes.removed.length === changes.inserted.length &&
      before.hidden === content.hidden && before.fade === content.fade && before.strokes.length === content.strokes.length &&
      changes.removed.every((previous, i) => {
        const next = changes.inserted[i];
        const position = content.order.get(next.id);
        return position !== undefined && before.strokes[position] === previous && content.strokes[position] === next &&
          isStrokeMetadataOnlyUpdate(previous, next) && layerId(before, previous) === layerId(content, next) &&
          before.strokeOpacity?.(previous) === content.strokeOpacity?.(next);
      }) && (('recorded' in changes && changes.recorded) || before.strokes.every((stroke, i) => stroke.id === content.strokes[i].id))) {
      // The tile entries are visual snapshots, so their bitmaps and pending raster work can be reused.
      this.orderedStrokes = content.strokes;
      return [];
    }
    if (changes?.removed.length) releaseRasterStrokes(changes.removed);
    const changed: BBox[] = [];
    if (before.fade && before.fade !== content.fade) changed.push(...before.fade.bounds);
    if (before.hidden === content.hidden) {
      const { inserted, removed } = changes!;
      if (inserted.length || removed.length) this.contentRevision++;
      for (const stroke of inserted) {
        if (contentShown(content, stroke)) changed.push(strokeDisplayBounds(stroke, content.previewLegacyWithV2 ?? false));
      }
      for (const stroke of removed) {
        if (contentShown(before, stroke)) changed.push(strokeDisplayBounds(stroke, before.previewLegacyWithV2 ?? false));
      }
    } else {
      this.contentRevision++;
      const afterById = new Map(content.strokes.map((stroke) => [stroke.id, stroke]));
      for (const previous of before.strokes) {
        const next = afterById.get(previous.id);
        const wasShown = contentShown(before, previous);
        const isShown = next !== undefined && contentShown(content, next);
        const visualChanged = next !== undefined && !isStrokeMetadataOnlyUpdate(previous, next);
        if (wasShown && (!isShown || visualChanged)) changed.push(previous.bbox);
        if (next && isShown && (!wasShown || visualChanged)) changed.push(next.bbox);
        afterById.delete(previous.id);
      }
      for (const stroke of afterById.values()) if (contentShown(content, stroke)) changed.push(stroke.bbox);
    }
    const pureTailDelta = Boolean(changes && isPureTailDelta(this.orderedStrokes, content.strokes, changes));
    let reordered = false;
    if (before.strokes !== content.strokes) {
      const trustedDelta = Boolean(strokeChanges || (changes && 'recorded' in changes && changes.recorded));
      if (!(trustedDelta && pureTailDelta)) {
        const moved = reorderedStrokes(this.orderedStrokes, content.strokes);
        if (moved.length) {
          reordered = true;
          this.contentRevision++;
          for (const stroke of moved) changed.push(stroke.bbox);
        }
      }
      this.orderedStrokes = content.strokes;
    }
    if (changed.length && this.contentRevision === previousRevision) this.contentRevision++;
    if (this.contentRevision !== previousRevision || content.fade) this.releaseZoomBackdrop();
    const tailAppend = changes?.removed.length === 0 && before.strokes !== content.strokes && before.fade === content.fade &&
      before.hidden === content.hidden && pureTailDelta && !reordered ? changes.inserted : undefined;
    const tileAppend = tailAppend && tailAppend.length <= 8 && tailAppend.every((stroke) => contentShown(content, stroke))
      ? tailAppend : undefined;
    for (const box of changed) this.contentDirty?.push(box);
    if (!this.tiles.size) return changed;
    if (!changed.length) {
      if (this.contentRevision !== previousRevision) {
        for (const tile of this.tiles.values()) {
          if (tile.revision === previousRevision) tile.revision = this.contentRevision;
        }
      }
      return changed;
    }
    const dirty = changed.length > 4 ? new RBush<BBox>().load(changed) : undefined;
    for (const [key, tile] of this.tiles) {
      const intersects = dirty ? dirty.collides(tile.bounds) : changed.some((box) => intersectsBox(box, tile.bounds));
      if (!intersects) {
        if (tile.revision === previousRevision) tile.revision = this.contentRevision;
        continue;
      }
      if (tile.revision === previousRevision && tileAppend && appendTileStrokes(tile, content, tileAppend, this.contentRevision)) continue;
      if (tile.bitmap) {
        tile.stale = true;
        tile.needsImmediateFallback = true;
        tile.pendingDeltaStrokes = undefined;
        tile.rasterRevision++;
        if (tile.split) releaseSplit(tile);
        continue;
      }
      releaseTile(tile);
      this.tiles.delete(key);
    }
    return changed;
  }

  paint(ctx: CanvasRenderingContext2D, camera: Camera, dpr: number, rasterZoom: number, onReady: () => void,
    overlay: readonly Stroke[] = [], focusedStrokes?: ReadonlySet<string>, liveStroke?: Stroke, dirty?: readonly BBox[],
    overlayHidden?: ReadonlySet<string>, liveLayer?: LiveInkLayer): void {
    const content = this.content;
    this.frameStats = emptyFrameStats();
    ctx.resetTransform();
    const { width, height } = ctx.canvas;
    const replaceExternalFrame = this.replaceExternalFrame;
    this.replaceExternalFrame = false;
    const oldFrame = this.frame;
    const exitingFocus = Boolean(oldFrame?.focused) && !focusedStrokes;
    const contentChangedThisPaint = Boolean(oldFrame && oldFrame.revision !== this.contentRevision);
    const editedVisibleContent = contentChangedThisPaint &&
      Boolean(oldFrame?.visible.some(({ tile }) => tile.strokes.length > 0));
    const oldLive = this.live;
    this.frame = undefined;
    this.live = [];
    if (!content || !width || !height) {
      this.releaseZoomBackdrop();
      ctx.clearRect(0, 0, width, height);
      return;
    }

    const zoom = camera.zoom;
    const screenScale = camera.zoom * dpr;
    const offsetX = camera.x * dpr, offsetY = camera.y * dpr;
    const damage = this.contentDirty;
    this.contentDirty = [];
    const partial = damage && oldFrame && oldFrame.screenScale === screenScale && oldFrame.offsetX === offsetX &&
      oldFrame.offsetY === offsetY && oldFrame.width === width && oldFrame.height === height && oldFrame.focused === focusedStrokes;
    const level = tilePyramidLevel(screenScale);
    const tileSize = tileWorldSizeForLevel(level);
    const tilePixels = screenScale * tileSize;
    if (!Number.isFinite(tilePixels) || tilePixels <= 0) {
      this.releaseZoomBackdrop();
      ctx.clearRect(0, 0, width, height);
      return;
    }
    const startX = Math.floor(-offsetX / tilePixels);
    const startY = Math.floor(-offsetY / tilePixels);
    const endX = Math.ceil((ctx.canvas.width - offsetX) / tilePixels);
    const endY = Math.ceil((ctx.canvas.height - offsetY) / tilePixels);
    if (![startX, startY, endX, endY].every(Number.isFinite)) {
      this.releaseZoomBackdrop();
      ctx.clearRect(0, 0, width, height);
      return;
    }
    // Include strokes that cover a device pixel whose tile edge rounds beyond its world bounds.
    const padding = queryPaddingForScale(screenScale);
    if (padding > this.queryPadding) this.queryPadding = padding;
    const maxVisible = (endX - startX) * (endY - startY);
    const maxTilePixels = Math.ceil(tilePixels) + 2 * bitmapGutter;
    const zoomSettled = camera.zoom === rasterZoom;
    const canBatchTile = zoom < .25 && !content.fade;
    // Transient alpha stays out of worker and bitmap caches.
    let canRasterize = !content.fade && zoomSettled && maxTilePixels <= maxBitmapSize &&
      maxTilePixels ** 2 * maxVisible <= pixelBudget;

    const viewport = { minX: 0, minY: 0, maxX: width, maxY: height };
    const bounds = worldBounds({ screenScale, offsetX, offsetY }, viewport);
    const visible: VisibleTile[] = [];
    let visibleBitmapPixels = 0;
    let visitedTiles = 0;
    let indexScanned = 0;
    let indexHit = 0;
    outer: for (let row = startY; row < endY; row++) {
      for (let col = startX; col < endX; col++) {
        if (visitedTiles++ >= maxTilesPerPaint) break outer;
        const key = `${level}:${col}:${row}`;
        const x = col * tileSize, y = row * tileSize;
        let tile = this.tiles.get(key);
        if (!tile || tile.revision !== this.contentRevision || tile.padding < padding) {
          const tileBounds = { minX: x - padding, minY: y - padding,
            maxX: x + tileSize + padding, maxY: y + tileSize + padding };
          const { strokes, scanned, hit } = queryStrokes(content, tileBounds);
          strokes.sort((a, b) => compareStrokes(content, a, b));
          if (tile && !strokes.length && (tile.strokes.length || tile.bitmap)) {
            releaseTile(tile);
            this.tiles.delete(key);
            indexScanned += scanned;
            indexHit += hit;
            continue;
          }
          if (!tile) {
            const glowRadius = strokes.reduce((radius, { brush }) =>
              brush.kind === 'neon' ? Math.max(radius, maximumStrokeRadius(brush)) : radius, 0);
            tile = {
              key, level, size: tileSize, x, y, bounds: tileBounds, padding, strokes, glowRadius,
              scanned, hit, revision: this.contentRevision, rasterRevision: 0,
              needsImmediateFallback: editedVisibleContent || exitingFocus,
            };
          } else {
            const contentChanged = tile.revision !== this.contentRevision;
            const strokesChanged = contentChanged || strokes.length !== tile.strokes.length ||
              strokes.some((stroke, index) => !isStrokeMetadataOnlyUpdate(tile!.strokes[index], stroke));
            tile.bounds = tileBounds;
            tile.padding = padding;
            tile.scanned = scanned;
            tile.hit = hit;
            tile.revision = this.contentRevision;
            if (strokesChanged) {
              tile.strokes = strokes;
              tile.glowRadius = strokes.reduce((radius, { brush }) =>
                brush.kind === 'neon' ? Math.max(radius, maximumStrokeRadius(brush)) : radius, 0);
              tile.pendingDeltaStrokes = undefined;
              tile.rasterRevision++;
              // Wider query padding can add edge strokes at a new scale. The old raster is still a zoom placeholder.
              if (contentChanged) {
                if (tile.bitmap) tile.stale = true;
                if (tile.bitmap || editedVisibleContent || exitingFocus) tile.needsImmediateFallback = true;
              }
              if (tile.split) releaseSplit(tile);
            }
          }
        }
        this.tiles.delete(key);
        this.tiles.set(key, tile);
        indexScanned += tile.scanned;
        indexHit += tile.hit;
        if (!tile.strokes.length) continue;
        if ((exitingFocus || editedVisibleContent || replaceExternalFrame) && !tile.bitmap) tile.needsImmediateFallback = true;
        const placement = tilePlacement(tile, screenScale, offsetX, offsetY);
        if (!placement.width || !placement.height) continue;
        visible.push({ tile, placement });
        const { width: bitmapWidth, height: bitmapHeight } = tileBitmapDimensions(screenScale, placement.gutter, tile.size);
        visibleBitmapPixels += bitmapWidth * bitmapHeight;
        canRasterize &&= Math.max(bitmapWidth, bitmapHeight) <= maxBitmapSize;
        const nextCol = col + 1;
        if (nextCol === col) break outer;
      }
      const nextRow = row + 1;
      if (nextRow === row) break;
    }
    this.recordIndex(indexScanned, indexHit);
    if (contentChangedThisPaint && !editedVisibleContent) {
      let visibleStrokes = 0;
      for (const { tile } of visible) visibleStrokes += tile.strokes.length;
      if (visibleStrokes > 0 && visibleStrokes <= maxZoomFallbackStrokes) {
        for (const { tile } of visible) {
          if (!tile.bitmap) tile.needsImmediateFallback = true;
        }
      }
    }
    canRasterize &&= visibleBitmapPixels <= pixelBudget;
    this.frameStats.visibleTiles = visitedTiles;
    this.frameStats.canRasterize = canRasterize;
    const frame: PaintedFrame = {
      screenScale, offsetX, offsetY, width, height, zoom, rasterZoom, zoomSettled, visible, deferred: new Set(),
      bounds, revision: this.contentRevision, scanned: indexScanned, hit: indexHit, focused: focusedStrokes, crisp: false,
      zoomPlaceholder: false,
    };
    this.frame = frame;
    touchMountedCache(this);
    this.live = this.prepareOverlay(frame, overlay, liveStroke, oldFrame?.zoom === zoom ? oldLive : [], liveLayer, overlayHidden);
    const zoomSettledNow = partial && zoomSettled && oldFrame.rasterZoom !== rasterZoom;
    const zoomTransition = rasterZoom > 0 && oldFrame && oldFrame.revision === this.contentRevision &&
      oldFrame.width === width && oldFrame.height === height && !oldFrame.focused && !focusedStrokes &&
      !content.fade && !oldLive.length && !this.live.length &&
      (oldFrame.screenScale !== screenScale || zoomSettledNow || (partial && oldFrame.zoomPlaceholder));
    // At a fixed camera, let each ready raster replace its own pixels as it arrives.
    const settleInPlace = zoomSettledNow && zoomTransition && canRasterize;
    if (!zoomTransition) this.releaseZoomBackdrop();
    const alreadyBlank = Boolean(oldFrame && oldFrame.width === width && oldFrame.height === height &&
      !oldFrame.visible.length && !visible.length && !oldLive.length && !this.live.length &&
      !oldFrame.focused && !focusedStrokes && !content.fade && !damage?.length && !dirty?.length);
    const scrolled = !alreadyBlank && oldFrame?.revision === this.contentRevision && !oldLive.length &&
      !this.live.length && !focusedStrokes ? this.scrollFrame(ctx, oldFrame, frame, viewport) : undefined;
    let regions = [viewport];
    if (alreadyBlank) {
      regions = [];
    } else if (partial && (!zoomSettledNow || settleInPlace)) {
      regions = this.regions(frame, [...(dirty ?? []), ...damage, ...this.overlayChanges(oldLive, this.live)]);
    } else if (scrolled) {
      regions = damage?.length ? mergeDirtyRects([...scrolled, ...this.regions(frame, damage)]) : scrolled;
    }
    const needsBitmap = ({ tile, placement }: VisibleTile) => Boolean(tile.stale || tile.pendingDeltaStrokes?.length) ||
      !matchesPlacement(tile.bitmap, placement, screenScale, zoom, tile.size);
    const useWorker = canRasterize && visible.some(needsBitmap) && canRasterizeInWorker();
    const rasterTiles = partial && !zoomSettledNow && !useWorker ? visible.filter(({ placement }) =>
      regions.some((region) => intersect(placementBounds(placement), region))) : visible;
    const mainRaster = this.mainThreadRaster;
    if (mainRaster && (useWorker || !canRasterize || focusedStrokes ||
      mainRaster.tile.rasterRevision !== mainRaster.revision ||
      !visible.some(({ tile, placement }) => tile === mainRaster.tile &&
        matchesPlacement(mainRaster.bitmap, placement, screenScale, zoom, tile.size)))) {
      this.cancelMainThreadRaster();
    }
    const geomKey = `${this.contentRevision}:${geometryZoomBucket(zoom)}`;
    if (geomKey !== this.attemptedGeomKey) {
      this.attemptedGeomKey = geomKey;
      this.attemptedGeomIds.clear();
    }
    const hasAttemptedMissingGeom = !this.pending && this.attemptedGeomIds.size > 0 && rasterTiles.some((item) =>
      !item.tile.rasterPending && needsBitmap(item) &&
      item.tile.strokes.some((stroke) => this.attemptedGeomIds.has(stroke.id) &&
        !this.segments.supports(stroke, zoom) && !this.getGeometry(stroke, zoom)));
    const initialDenseFrame = oldFrame?.visible.length === 0 &&
      rasterTiles.reduce((count, { tile }) => count + tile.strokes.length, 0) > maxZoomFallbackStrokes;
    const sliceRaster = !useWorker && canRasterize && !focusedStrokes && (Boolean(this.mainThreadRaster) ||
      initialDenseFrame || ((zoomTransition || hasAttemptedMissingGeom) &&
        rasterTiles.reduce((count, item) => count + (needsBitmap(item) ? item.tile.strokes.length : 0), 0) > maxZoomFallbackStrokes));
    const missing = new Set<Stroke>();
    if (!useWorker && !sliceRaster && zoomSettled && (canRasterize || zoom !== 1)) {
      for (const item of rasterTiles) {
        const { tile, placement } = item;
        if (!tile.rasterPending && needsBitmap(item) &&
          !(tile.pendingDeltaStrokes?.length && matchesPlacement(tile.bitmap, placement, screenScale, zoom, tile.size))) {
          for (const stroke of tile.strokes) {
            if ((!canBatchTile || !canBatchOverviewStroke(stroke, zoom)) &&
              !this.attemptedGeomIds.has(stroke.id) && !this.segments.supports(stroke, zoom) &&
              !this.getGeometry(stroke, zoom)) missing.add(stroke);
          }
        }
      }
    }

    if (missing.size) {
      const batch = [...missing];
      if (batch.length <= 24 && batch.reduce((total, stroke) => total + stroke.points.length, 0) <= 1800) {
        for (const stroke of batch) {
          this.attemptedGeomIds.add(stroke.id);
          this.setGeometry(stroke, zoom, prepareStrokeGeometry(stroke, strokeGeometryZoomBucket(stroke, zoom, content.previewLegacyWithV2),
            { previewLegacyWithV2: content.previewLegacyWithV2 }));
        }
      } else if (!this.pending) {
        const request = batch.slice(0, maxBatch);
        for (const stroke of request) this.attemptedGeomIds.add(stroke.id);
        this.pending = true;
        void prepareStrokeGeometryBatch(request, zoom, {
          previewLegacyWithV2: content.previewLegacyWithV2,
        }).then((results) => {
          if (this.attemptedGeomKey === geomKey) request.forEach((stroke, i) => this.setGeometry(stroke, zoom, results[i]));
        }).finally(() => {
          this.pending = false;
          if (this.frame) {
            this.markPendingTilesDirty(this.frame);
            onReady();
          }
        });
      }
    }

    const sliceBudget = { remaining: maxZoomFallbackStrokes, deadline: performance.now() + zoomFallbackMs };
    const settledDamage: BBox[] = [];
    if (canRasterize && (!focusedStrokes || useWorker)) for (const item of rasterTiles) {
      const { tile, placement } = item;
      if (focusedStrokes) {
        if (useWorker && needsBitmap(item) && (tile.rasterPending || this.queueRaster(tile, placement, frame, onReady))) {
          frame.deferred.add(tile);
        }
        continue;
      }
      if (matchesPlacement(tile.bitmap, placement, screenScale, zoom, tile.size)) {
        if (!tile.stale && !tile.pendingDeltaStrokes?.length) continue;
        if (tile.pendingDeltaStrokes?.length && this.rasterizeTail(tile, content)) {
          if (settleInPlace) settledDamage.push(tile.bounds);
          continue;
        }
      }
      // The raster worker is shared across bands. Limit the queued work for a zoom that can change again.
      const zoomRasterBusy = zoomTransition && this.rasterJobs > 0;
      if (tile.rasterPending || (useWorker && (zoomRasterBusy || this.queueRaster(tile, placement, frame, onReady)))) {
        frame.deferred.add(tile);
        continue;
      }
      if (sliceRaster) {
        if (this.paintRasterSlice(tile, placement, frame, content, sliceBudget)) {
          frame.deferred.add(tile);
        } else if (settleInPlace && tile.bitmap) {
          settledDamage.push(tile.bounds);
        }
        continue;
      }
      if (!tile.strokes.every((stroke) => (canBatchTile && canBatchOverviewStroke(stroke, zoom)) ||
        this.getGeometry(stroke, zoom) || this.segments.supports(stroke, zoom) ||
        (!this.pending && this.attemptedGeomIds.has(stroke.id)))) continue;
      const previous = tile.bitmap;
      releaseSplit(tile);
      tile.bitmap = rasterize(tile, placement, screenScale, zoom, content, this.tileGeometry(tile, frame, placement),
        previous?.canvas, this.countDraw);
      if (previous?.canvas !== tile.bitmap?.canvas) releaseCanvas(previous?.canvas);
      if (tile.bitmap) {
        tile.pendingDeltaStrokes = undefined;
        tile.stale = false;
        tile.needsImmediateFallback = false;
        if (settleInPlace) settledDamage.push(tile.bounds);
        if (tile.bitmap.canvas !== previous?.canvas) enforceGlobalPixelBudget();
      }
    }
    if (settledDamage.length) regions = mergeDirtyRects([...regions, ...this.regions(frame, settledDamage)]);
    frame.crisp = !visible.some(needsBitmap);
    const zoomPlaceholder = Boolean(zoomTransition && (!zoomSettled || canRasterize) && !frame.crisp);
    frame.zoomPlaceholder = zoomPlaceholder;
    let backdrop: ProjectedBackdrop | undefined;
    if (zoomPlaceholder && oldFrame && regions.length && !scrolled) {
      // Keep the cleanest source across wheel ticks so interpolation never compounds on each frame.
      if (oldFrame.visible.length && (!this.zoomBackdrop || (!this.zoomBackdrop.crisp && oldFrame.crisp))) {
        this.captureZoomBackdrop(ctx, oldFrame);
      }
      backdrop = this.projectZoomBackdrop(frame, viewport);
    }
    if (zoomPlaceholder && this.zoomBackdrop) {
      clearTimeout(this.zoomBackdropTimer);
      this.zoomBackdropTimer = setTimeout(() => this.releaseZoomBackdrop(), zoomBackdropIdleMs);
    }
    const fallbackBudget = !replaceExternalFrame && (!zoomSettled || zoomPlaceholder) ? { remaining: maxZoomFallbackStrokes } : undefined;
    for (const region of regions) this.paintRegion(ctx, frame, region, this.live, fallbackBudget, zoomPlaceholder, backdrop);
    if (zoomSettled && !zoomPlaceholder) this.releaseZoomBackdrop();
    if (sliceRaster && frame.deferred.size && this.mainThreadRasterTimer === undefined) {
      this.mainThreadRasterTimer = setTimeout(() => {
        this.mainThreadRasterTimer = undefined;
        if (!this.frame) return;
        this.markPendingTilesDirty(this.frame);
        onReady();
      }, 0);
    }
    if (!this.live.length && oldLive.length) for (const tile of this.tiles.values()) releaseSplit(tile);
    this.evict(Math.max(64, Math.min(4096, (endX - startX) * (endY - startY) + 16)));
  }

  private releaseZoomBackdrop(): void {
    if (this.zoomBackdropTimer !== undefined) clearTimeout(this.zoomBackdropTimer);
    this.zoomBackdropTimer = undefined;
    releaseCanvas(this.zoomBackdrop?.canvas);
    this.zoomBackdrop = undefined;
  }

  private captureZoomBackdrop(ctx: CanvasRenderingContext2D, before: PaintedFrame): void {
    const { width, height, screenScale, offsetX, offsetY, revision, crisp } = before;
    let canvas = this.zoomBackdrop?.canvas;
    if (canvas && (canvas.width !== width || canvas.height !== height)) {
      releaseCanvas(canvas);
      canvas = undefined;
    }
    let snapshot: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;
    try {
      canvas ??= typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : undefined;
      snapshot = canvas?.getContext('2d') as typeof snapshot;
    } catch { /* Use a detached DOM canvas if OffscreenCanvas is unavailable. */ }
    if (!snapshot) {
      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      snapshot = canvas.getContext('2d');
    }
    if (!canvas || !snapshot) return;
    if (this.zoomBackdrop?.canvas === canvas) snapshot.clearRect(0, 0, width, height);
    snapshot.drawImage(ctx.canvas, 0, 0);
    this.zoomBackdrop = { canvas, width, height, screenScale, offsetX, offsetY, revision, crisp };
  }

  private projectZoomBackdrop(frame: PaintedFrame, viewport: BBox): ProjectedBackdrop | undefined {
    const backdrop = this.zoomBackdrop;
    if (!backdrop || backdrop.revision !== frame.revision) return;
    const ratio = frame.screenScale / backdrop.screenScale;
    const minX = frame.offsetX - backdrop.offsetX * ratio;
    const minY = frame.offsetY - backdrop.offsetY * ratio;
    const destination = { minX, minY, maxX: minX + backdrop.width * ratio, maxY: minY + backdrop.height * ratio };
    const covered = intersect(viewport, {
      minX: Math.round(minX), minY: Math.round(minY),
      maxX: Math.round(destination.maxX), maxY: Math.round(destination.maxY),
    });
    if (covered) return { canvas: backdrop.canvas, destination, covered };
  }
  private recordIndex(scanned: number, hit: number): void {
    this.frameStats.indexScanned = scanned;
    this.frameStats.indexHit = hit;
    this.frameStats.indexHitRate = scanned ? hit / scanned : 0;
  }

  private tileGeometry(tile: Tile, frame: PaintedFrame, placement: TilePlacement): (stroke: Stroke) => PreparedStrokeGeometry | undefined {
    const bounds = tileWorldBounds(tile, frame.screenScale, placement.gutter);
    return (stroke) => this.segments.get(stroke, frame.zoom, bounds) ?? this.getGeometry(stroke, frame.zoom);
  }

  private cancelMainThreadRaster(): void {
    if (this.mainThreadRasterTimer !== undefined) clearTimeout(this.mainThreadRasterTimer);
    this.mainThreadRasterTimer = undefined;
    releaseCanvas(this.mainThreadRaster?.bitmap.canvas);
    this.mainThreadRaster = undefined;
  }

  private paintRasterSlice(tile: Tile, placement: TilePlacement, frame: PaintedFrame, content: Content,
    budget: Required<ZoomFallbackBudget>): boolean {
    let raster = this.mainThreadRaster;
    if (raster && raster.tile !== tile) return true;
    if (!budget.remaining || (budget.remaining < maxZoomFallbackStrokes && performance.now() >= budget.deadline)) return true;
    if (!raster) {
      const bounds = tileWorldBounds(tile, frame.screenScale, placement.gutter);
      const target = beginRaster(tile, placement, frame.screenScale, frame.zoom, content,
        (stroke) => this.strokeGeometry(stroke, frame.zoom, bounds), null, this.countDraw);
      if (!target) return false;
      raster = this.mainThreadRaster = { ...target, tile, revision: tile.rasterRevision, next: 0 };
    }
    do {
      raster.draw(tile.strokes[raster.next++]);
      budget.remaining--;
    } while (raster.next < tile.strokes.length && budget.remaining > 0 && performance.now() < budget.deadline);
    if (raster.next < tile.strokes.length) return true;
    raster.finish();
    releaseTile(tile);
    tile.bitmap = raster.bitmap;
    tile.rasterRevision++;
    this.mainThreadRaster = undefined;
    enforceGlobalPixelBudget();
    return false;
  }

  private rasterizeTail(tile: Tile, content: Content): boolean {
    const bitmap = tile.bitmap!;
    const previous = bitmap.canvas;
    let canvas = previous;
    let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if ('getContext' in previous) {
      ctx = previous.getContext('2d') as typeof ctx;
    } else {
      // Copy the worker bitmap once, then append into the retained tile canvas.
      if (typeof OffscreenCanvas !== 'function') return false;
      canvas = new OffscreenCanvas(previous.width, previous.height);
      ctx = canvas.getContext('2d');
      ctx?.drawImage(previous, 0, 0);
    }
    if (!ctx) return false;
    const { scale, zoom, gutter } = bitmap;
    ctx.setTransform(scale, 0, 0, scale, gutter - tile.x * scale, gutter - tile.y * scale);
    const bounds = tileWorldBounds(tile, scale, gutter);
    for (const stroke of tile.pendingDeltaStrokes!) {
      if (drawLayerStroke(ctx, content, stroke, this.strokeGeometry(stroke, zoom, bounds))) this.countDraw();
    }
    if (canvas !== previous) {
      tile.bitmap = { ...bitmap, canvas };
      releaseCanvas(previous);
    }
    tile.pendingDeltaStrokes = undefined;
    tile.stale = false;
    tile.needsImmediateFallback = false;
    tile.rasterRevision++;
    if (canvas !== previous) enforceGlobalPixelBudget();
    return true;
  }

  private strokeGeometry(stroke: Stroke, zoom: number, bounds: BBox): PreparedStrokeGeometry | undefined {
    const segmented = this.segments.get(stroke, zoom, bounds);
    if (segmented) return segmented;
    const cached = this.getGeometry(stroke, zoom);
    if (cached) return cached;
    if (zoom === 1 && !this.content?.previewLegacyWithV2) return undefined;
    const geometryZoom = strokeGeometryZoomBucket(stroke, zoom, this.content?.previewLegacyWithV2);
    const prepared = prepareStrokeGeometry(stroke, geometryZoom, { previewLegacyWithV2: this.content?.previewLegacyWithV2 });
    return this.setGeometry(stroke, zoom, prepared);
  }

  private markPendingTilesDirty(frame: PaintedFrame): void {
    for (const { tile, placement } of frame.visible) {
      if (tile.stale || !matchesPlacement(tile.bitmap, placement, frame.screenScale, frame.zoom, tile.size)) {
        this.contentDirty?.push(tile.bounds);
      }
    }
  }

  private scrollFrame(ctx: CanvasRenderingContext2D, before: PaintedFrame, after: PaintedFrame, viewport: BBox): BBox[] | undefined {
    if (before.screenScale !== after.screenScale || before.width !== after.width || before.height !== after.height || before.focused ||
      before.zoomSettled !== after.zoomSettled ||
      !after.visible.some(({ tile, placement }) => matchesPlacement(tile.bitmap, placement, after.screenScale, after.zoom, tile.size))) return;
    const dx = after.offsetX - before.offsetX, dy = after.offsetY - before.offsetY;
    const sdx = Math.round(dx), sdy = Math.round(dy);
    if (Math.abs(dx - sdx) >= 1e-4 || Math.abs(dy - sdy) >= 1e-4 || (!sdx && !sdy)) return;
    const covered = intersect(viewport, { minX: sdx, minY: sdy, maxX: after.width + sdx, maxY: after.height + sdy });
    if (!covered) return;
    // 整像素平移保留交叠区域，只恢复露出的边缘。copy 避免半透明墨迹叠加到旧位置�?
    const width = covered.maxX - covered.minX, height = covered.maxY - covered.minY;
    ctx.save();
    ctx.beginPath();
    ctx.rect(covered.minX, covered.minY, width, height);
    ctx.clip();
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(ctx.canvas, covered.minX - sdx, covered.minY - sdy, width, height,
      covered.minX, covered.minY, width, height);
    ctx.restore();
    return exposedRegions(viewport, covered);
  }

  private queueRaster(tile: Tile, placement: TilePlacement, frame: PaintedFrame, onReady: () => void): boolean {
    if (this.rasterJobs >= maxRasterJobs) return true;
    const { screenScale: scale, zoom } = frame;
    const { gutter } = placement;
    const rasterRevision = tile.rasterRevision;
    const { width, height } = tileBitmapDimensions(scale, gutter, tile.size);
    const content = this.content!;
    const { layerOpacity } = content;
    // A tile can append more strokes while this worker request is in flight.
    const strokes = tile.strokes.slice();
    const request = rasterizeInkTileIncrementally({
      tile: {
        width, height, scale,
        translateX: gutter - tile.x * scale, translateY: gutter - tile.y * scale,
        darkPaper: content.darkPaper, zoom, bounds: tileWorldBounds(tile, scale, gutter),
        previewLegacyWithV2: content.previewLegacyWithV2,
        opacities: strokes.map((stroke) => (layerOpacity?.get(layerId(content, stroke)) ?? 1) * (content.strokeOpacity?.(stroke) ?? 1)),
      },
      strokes,
    });
    if (!request) return false;
    this.hasWorkerStrokes = true;
    tile.rasterPending = true;
    this.rasterJobs++;
    void request.then((canvas) => {
      this.rasterJobs--;
      tile.rasterPending = false;
      const current = this.frame;
      if (!current) { canvas?.close(); return; }
      const visible = current.visible.find((item) => item.tile === tile);
      const bitmap = canvas && { canvas, scale, gutter, zoom };
      if (bitmap && visible && matchesPlacement(bitmap, visible.placement, current.screenScale, current.zoom, visible.tile.size) &&
        tile.rasterRevision === rasterRevision &&
        this.tiles.get(tile.key) === tile) {
        // 只接受仍属于当前内容和缩放尺度的位图，过时结果立即释放�?
        releaseTile(tile);
        tile.bitmap = bitmap;
        current.deferred.delete(tile);
        if (!current.focused) this.contentDirty?.push(tile.bounds);
        touchMountedCache(this);
        enforceGlobalPixelBudget();
      } else {
        canvas?.close();
        if (!current.focused) {
          if (tile.rasterRevision !== rasterRevision) this.contentDirty?.push(tile.bounds);
          else if (!canvas) this.markPendingTilesDirty(current);
        }
      }
      if (!current.focused) onReady();
      else if (canvas && this.rasterJobs < maxRasterJobs) {
        // Keep warming deferred tiles without scheduling a focused repaint.
        for (const { tile: next, placement: nextPlacement } of current.visible) {
          if (this.rasterJobs >= maxRasterJobs) break;
          if (current.deferred.has(next) && !next.rasterPending && this.tiles.get(next.key) === next) {
            this.queueRaster(next, nextPlacement, current, onReady);
          }
        }
      }
    });
    return true;
  }

  /** Restore the affected pixels from the last static frame, then composite the live ink in layer order. */
  paintOverlay(ctx: CanvasRenderingContext2D, strokes: readonly Stroke[], liveStroke?: Stroke, liveLayer?: LiveInkLayer): void {
    const frame = this.frame;
    if (!frame || frame.width !== ctx.canvas.width || frame.height !== ctx.canvas.height) return;
    touchMountedCache(this);
    this.frameStats = emptyFrameStats();
    this.recordIndex(frame.scanned, frame.hit);
    const before = this.live;
    const after = this.prepareOverlay(frame, strokes, liveStroke, before, liveLayer);
    this.live = after;
    if (after.length) this.releaseZoomBackdrop();
    const fallbackBudget = frame.zoomSettled ? undefined : { remaining: maxZoomFallbackStrokes };
    for (const region of this.regions(frame, this.overlayChanges(before, after))) {
      this.paintRegion(ctx, frame, region, after, fallbackBudget);
    }
    if (!after.length && before.length) for (const tile of this.tiles.values()) releaseSplit(tile);
  }

  private overlayChanges(before: readonly LiveInk[], after: readonly LiveInk[]): BBox[] {
    const changed = before.filter((ink) => !after.some(({ stroke }) => ink.stroke === stroke)).map(({ bounds }) => bounds);
    for (const ink of after) {
      const previous = before.find(({ stroke }) => stroke === ink.stroke);
      if (previous === ink) continue;
      const bounds = previous?.incremental && ink.incremental && previous.incremental.variant === ink.incremental.variant
        ? combineBounds(previous.incremental.tailBounds, ink.incremental.tailBounds)
        : previous ? overlayDamage(previous, ink) : ink.bounds;
      if (bounds) changed.push(bounds);
    }
    return changed;
  }

  private regions(frame: PaintedFrame, bounds: readonly BBox[]): BBox[] {
    const viewport = { minX: 0, minY: 0, maxX: frame.width, maxY: frame.height };
    const areas = bounds.flatMap((box) => intersect(pixelBounds(frame, box), viewport) ?? []);
    // 批量导入或删除时限制裁剪次数，小范围交互保留独立脏矩形�?
    if (areas.length > 128) return [areas.reduce(combineBounds)];
    return mergeDirtyRects(areas);
  }

  private prepareOverlay(frame: PaintedFrame, strokes: readonly Stroke[], liveStroke: Stroke | undefined,
    previous: readonly LiveInk[], liveLayer?: LiveInkLayer, hidden?: ReadonlySet<string>): LiveInk[] {
    const content = this.content!;
    return strokes.filter((stroke) => contentShown(content, stroke, hidden)).flatMap((stroke) => {
      const { points, snappedShape, rulerSnap } = stroke;
      const final = stroke !== liveStroke;
      const before = previous.find((ink) => ink.stroke === stroke);
      if (before?.points === points && before.samples === points.length && before.snappedShape === snappedShape &&
        before.rulerSnap === rulerSnap && before.final === final) return boundsTouch(before.bounds, frame.bounds) ? [before] : [];
      const incremental = final ? undefined : liveLayer?.prepareV2Overlay(stroke, frame.zoom);
      if (incremental) {
        return boundsTouch(incremental.bounds, frame.bounds)
          ? [{ stroke, points, samples: points.length, snappedShape, rulerSnap, final, bounds: incremental.bounds,
            geometry: {}, incremental }]
          : [];
      }
      const appending = before && before.points === points && before.samples < points.length && !rulerSnap &&
        !before.rulerSnap && !snappedShape && !before.snappedShape && !stroke.shape;
      const bounds = appending ? combineBounds(before.bounds, strokeBounds({ ...stroke, points: points.slice(before.samples) })) :
        strokeBounds(stroke);
      if (!boundsTouch(bounds, frame.bounds)) return [];
      const cached = final ? this.getGeometry(stroke, frame.zoom) : undefined;
      return [{ stroke, points, samples: points.length, snappedShape, rulerSnap, final, bounds,
        geometry: cached ?? prepareStrokeGeometry(stroke, frame.zoom, {
          isFinal: final, previewLegacyWithV2: content.previewLegacyWithV2,
        }, appending ? before.geometry : undefined) }];
    }).sort((a, b) => compareStrokes(content, a.stroke, b.stroke));
  }

  private parentBlit(tile: Tile, frame: PaintedFrame, covered: BBox): TileBlit | undefined {
    for (let level = tile.level - 1; level >= minPyramidLevel; level--) {
      const size = tileWorldSizeForLevel(level);
      const candidate = this.tiles.get(`${level}:${Math.floor(tile.x / size)}:${Math.floor(tile.y / size)}`);
      if (!candidate?.bitmap || candidate.stale) continue;
      const placement = tilePlacement(candidate, frame.screenScale, frame.offsetX, frame.offsetY);
      if (canBlitRegion(candidate.bitmap, placement, frame.screenScale, covered)) {
        return { bitmap: candidate.bitmap, placement, covered };
      }
    }
  }

  private paintRegion(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox, live: readonly LiveInk[],
    fallbackBudget?: ZoomFallbackBudget, zoomPlaceholder = false, backdrop?: ProjectedBackdrop): void {
    const { screenScale, zoom, rasterZoom, zoomSettled, focused } = frame;
    const content = this.content!;
    const active = live.filter(({ bounds }) => intersect(pixelBounds(frame, bounds), region));
    const visible = frame.visible.filter(({ placement }) => intersect(placementBounds(placement), region));
    ctx.resetTransform();
    const width = region.maxX - region.minX, height = region.maxY - region.minY;
    clearRegion(ctx, region);
    this.frameStats.repaintPixels += width * height;
    const top = active[0]?.stroke;
    if (!focused && !content.fade) {
      const aboveAllStatic = !top || visible.every(({ tile }) => compareStrokes(content, tile.strokes.at(-1)!, top) <= 0);
      if (aboveAllStatic) {
        const matched: TileBlit[] = [];
        const missing: UnpaintedTile[] = [];
        const immediate: UnpaintedTile[] = [];
        let workerPending = false;
        let pyramidChildren: ReturnType<typeof closestPyramidChildren> | undefined;
        for (const { tile, placement } of visible) {
          const covered = intersect(placementBounds(placement), region)!;
          if ((tile.stale && !tile.pendingDeltaStrokes?.length) || (!tile.bitmap && tile.needsImmediateFallback)) {
            immediate.push({ tile, covered });
            continue;
          }
          if (matchesPlacement(tile.bitmap, placement, screenScale, zoom, tile.size)) {
            matched.push({ bitmap: tile.bitmap!, placement, covered, pending: tile.pendingDeltaStrokes });
            continue;
          }
          const waiting = tile.rasterPending || frame.deferred.has(tile);
          const workerPlaceholder = rasterZoom > 0 && (zoomPlaceholder || !zoomSettled || waiting || this.pending);
          let gaps = [covered];
          if (workerPlaceholder) {
            if (canBlitRegion(tile.bitmap, placement, screenScale, covered)) {
              matched.push({ bitmap: tile.bitmap, placement, covered, pending: tile.pendingDeltaStrokes });
              continue;
            }
            const parent = this.parentBlit(tile, frame, covered);
            if (parent) {
              matched.push(parent);
              continue;
            }
            pyramidChildren ??= closestPyramidChildren(this.tiles.values(), tile.level, tile.size);
            for (const child of pyramidChildren.get(tile.key)?.tiles ?? []) {
              const childPlacement = tilePlacement(child, screenScale, frame.offsetX, frame.offsetY);
              const childCovered = intersect(covered, placementBounds(childPlacement));
              if (!childCovered || !canBlitRegion(child.bitmap, childPlacement, screenScale, childCovered)) continue;
              matched.push({ bitmap: child.bitmap, placement: childPlacement, covered: childCovered });
              gaps = gaps.flatMap((gap) => uncoveredRegions(gap, childCovered));
            }
          }
          if (waiting) workerPending = true;
          if (!waiting || zoomPlaceholder) {
            for (const gap of gaps) missing.push({ tile, covered: gap });
          }
        }
        if (zoomPlaceholder || !zoomSettled || matched.length || workerPending || immediate.length || !missing.length) {
          const projected = backdrop && missing.some(({ covered }) => intersect(covered, backdrop.covered)) ? backdrop : undefined;
          if (projected) {
            const { destination, canvas } = projected;
            ctx.save();
            ctx.beginPath();
            ctx.rect(region.minX, region.minY, width, height);
            ctx.clip();
            ctx.drawImage(canvas, destination.minX, destination.minY,
              destination.maxX - destination.minX, destination.maxY - destination.minY);
            ctx.restore();
          }
          for (const { bitmap, placement, covered, pending } of matched) {
            // Replace the backdrop pixels before compositing translucent tile ink.
            if (projected) clearRegion(ctx, covered);
            blit(ctx, bitmap, placement, screenScale, covered);
            if (!pending?.length) continue;
            ctx.save();
            ctx.beginPath();
            ctx.rect(covered.minX, covered.minY, covered.maxX - covered.minX, covered.maxY - covered.minY);
            ctx.clip();
            ctx.setTransform(screenScale, 0, 0, screenScale, frame.offsetX, frame.offsetY);
            const pendingBounds = worldBounds(frame, covered);
            for (const stroke of pending) {
              if (drawLayerStroke(ctx, content, stroke, this.strokeGeometry(stroke, zoom, pendingBounds), true, false, covered))
                this.countDraw();
            }
            ctx.restore();
            ctx.resetTransform();
          }
          if (fallbackBudget) {
            const uncovered = projected ? missing.flatMap(({ tile, covered }) =>
              uncoveredRegions(covered, projected.covered).map((gap) => ({ tile, covered: gap }))) : missing;
            if (projected) {
              for (const { covered } of immediate) clearRegion(ctx, covered);
              for (const { covered } of uncovered) clearRegion(ctx, covered);
            }
            if (immediate.length) this.paintMissingTiles(ctx, frame, region, immediate);
            if (uncovered.length) this.paintMissingTiles(ctx, frame, region, uncovered, fallbackBudget);
          } else if (immediate.length || missing.length) {
            this.paintMissingTiles(ctx, frame, region, immediate.length ? [...immediate, ...missing] : missing);
          }
          if (top) this.drawLive(ctx, frame, region, active);
          return;
        }
      } else if (active.length === 1 &&
        visible.every(({ tile, placement }) => !tile.stale && matchesPlacement(tile.bitmap, placement, screenScale, zoom, tile.size)) &&
        this.paintSplit(ctx, frame, region, visible, active[0])) {
        return;
      }
    }

    // A clipped direct pass also handles selection dimming and tiles waiting for geometry.
    const bounds = worldBounds(frame, region);
    const committed = queryStrokes(content, bounds).strokes.filter((stroke) => !focused?.has(stroke.id));
    const activeByStroke = new Map(active.map((ink) => [ink.stroke, ink]));
    // Selected ink is already on its own canvas. Live ink goes above the dimmed remainder.
    const compare = (a: Stroke, b: Stroke) => compareStrokes(content, a, b);
    const ordered = focused ? [...committed.sort(compare), ...activeByStroke.keys()] :
      [...committed, ...activeByStroke.keys()].sort(compare);
    const clipped = this.beginRegion(ctx, frame, region);
    const batch = zoom < .25 && !focused && !content.fade ? createOverviewStrokeBatch(ctx, zoom, content.darkPaper) : undefined;
    for (const stroke of ordered) {
      const moving = activeByStroke.get(stroke);
      if (!moving && batch?.add(stroke, (content.layerOpacity?.get(layerId(content, stroke)) ?? 1) *
        (content.strokeOpacity?.(stroke) ?? 1))) { this.countDraw(); continue; }
      if (moving) {
        batch?.flush();
        if (drawLayerStroke(ctx, content, stroke, moving.incremental?.getGeometry(bounds) ?? moving.geometry, false)) this.countDraw();
      } else {
        const geometry = this.strokeGeometry(stroke, zoom, bounds);
        if (drawLayerStroke(ctx, content, stroke, geometry, true, Boolean(focused), clipped ? region : undefined)) this.countDraw();
      }
    }
    batch?.flush();
    if (clipped) ctx.restore();
    ctx.resetTransform();
  }

  private paintMissingTiles(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox,
    missing: readonly UnpaintedTile[], budget?: ZoomFallbackBudget): void {
    if (budget) budget.deadline ??= performance.now() + zoomFallbackMs;
    const deadline = budget?.deadline ?? Infinity;
    if (budget && (!budget.remaining || performance.now() >= deadline)) return;
    const content = this.content!;
    const { screenScale, zoom, zoomSettled } = frame;
    const missingBounds = worldBounds(frame, missing.map(({ covered }) => covered).reduce(combineBounds));
    const partial = region.minX > 0 || region.minY > 0 || region.maxX < frame.width || region.maxY < frame.height;
    const strokesPerTile = budget ? Math.ceil(budget.remaining / missing.length) : undefined;
    const compare = (a: Stroke, b: Stroke) => compareStrokes(content, a, b);
    let strokes: readonly Stroke[];
    if (budget && frame.zoomPlaceholder) {
      const candidates = new Set<Stroke>();
      const previewV2 = content.previewLegacyWithV2 ?? false;
      const perGap = Math.ceil(budget.remaining / missing.length);
      for (const { tile, covered } of missing) {
        const bounds = worldBounds(frame, covered);
        let count = 0;
        for (let i = 0; i < tile.strokes.length; i++) {
          if ((i & 63) === 0 && performance.now() >= deadline) break;
          const stroke = tile.strokes[i];
          if (!boundsTouch(strokeDisplayBounds(stroke, previewV2), bounds)) continue;
          candidates.add(stroke);
          if (++count >= perGap) break;
        }
      }
      strokes = [...candidates].sort(compare);
    } else if (partial) {
      const dirtyStrokes = queryStrokes(content, missingBounds).strokes;
      if (budget && dirtyStrokes.length > budget.remaining) dirtyStrokes.length = budget.remaining;
      strokes = dirtyStrokes.sort(compare);
    } else {
      strokes = missing.length === 1 ? missing[0].tile.strokes :
        [...new Set(missing.flatMap(({ tile }) =>
          strokesPerTile === undefined ? tile.strokes : tile.strokes.slice(0, strokesPerTile)))].sort(compare);
    }
    ctx.save();
    ctx.beginPath();
    for (const { covered } of missing) {
      ctx.rect(covered.minX, covered.minY, covered.maxX - covered.minX, covered.maxY - covered.minY);
    }
    ctx.clip();
    ctx.setTransform(screenScale, 0, 0, screenScale, frame.offsetX, frame.offsetY);
    const batch = zoom < .25 || (!zoomSettled && zoom < .5) ? createOverviewStrokeBatch(ctx, zoom, content.darkPaper) : undefined;
    const drawLimit = Math.min(strokes.length, budget?.remaining ?? strokes.length);
    for (let i = 0; i < drawLimit; i++) {
      if (budget) {
        if (performance.now() >= deadline) break;
        budget.remaining--;
      }
      const stroke = strokes[i];
      const opacity = (content.layerOpacity?.get(layerId(content, stroke)) ?? 1) * (content.strokeOpacity?.(stroke) ?? 1);
      if (batch?.add(stroke, opacity) ||
        drawLayerStroke(ctx, content, stroke, this.strokeGeometry(stroke, zoom, missingBounds), true, false, partial ? region : undefined))
        this.countDraw();
    }
    batch?.flush();
    ctx.restore();
    ctx.resetTransform();
  }

  private beginRegion(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox): boolean {
    const clipped = region.minX > 0 || region.minY > 0 || region.maxX < frame.width || region.maxY < frame.height;
    if (clipped) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(region.minX, region.minY, region.maxX - region.minX, region.maxY - region.minY);
      ctx.clip();
    }
    ctx.setTransform(frame.screenScale, 0, 0, frame.screenScale, frame.offsetX, frame.offsetY);
    return clipped;
  }

  private drawLive(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox, live: readonly LiveInk[]): void {
    const clipped = this.beginRegion(ctx, frame, region);
    const bounds = worldBounds(frame, region);
    for (const { stroke, geometry, incremental } of live) {
      if (drawLayerStroke(ctx, this.content!, stroke, incremental?.getGeometry(bounds) ?? geometry, false)) this.countDraw();
    }
    if (clipped) ctx.restore();
    ctx.resetTransform();
  }

  private paintSplit(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox, visible: readonly VisibleTile[], live: LiveInk): boolean {
    const content = this.content!;
    const { screenScale, zoom } = frame;
    const placements: { placement: TilePlacement; region: BBox; tile: Tile; split: Tile['split'] }[] = [];
    for (const { placement, tile } of visible) {
      const covered = intersect(placementBounds(placement), region)!;
      if (!intersect(pixelBounds(frame, live.bounds), covered) || compareStrokes(content, tile.strokes.at(-1)!, live.stroke) <= 0) {
        placements.push({ tile, placement, region: covered, split: undefined });
        continue;
      }
      let left = 0, right = tile.strokes.length;
      while (left < right) {
        const middle = Math.floor((left + right) / 2);
        if (compareStrokes(content, tile.strokes[middle], live.stroke) <= 0) left = middle + 1;
        else right = middle;
      }
      if (tile.split?.at !== left) {
        releaseSplit(tile);
        let replayFrom = left;
        while (replayFrom < tile.strokes.length) {
          const stroke = tile.strokes[replayFrom];
          // Backdrop-dependent operations need the live ink beneath them at draw time.
          if (!stroke.shape && (stroke.brush.kind === 'highlighter' || stroke.brush.kind === 'neon')) break;
          replayFrom++;
        }
        const bitmap = tile.bitmap!.canvas;
        const reuse = left === 0 && replayFrom === tile.strokes.length;
        const extra = bitmap.width * bitmap.height * (Number(left > 0) + Number(replayFrom > left && !reuse));
        let otherPixels = 0;
        for (const cache of mountedCaches.keys()) if (cache !== this) otherPixels += cache.stats().bytes / 4;
        if (this.stats().bytes / 4 + extra > Math.min(pixelBudget, globalPixelBudget - otherPixels)) return false;
        const geometry = this.tileGeometry(tile, frame, placement);
        const before = left > 0 ? rasterize(tile, placement, screenScale, zoom, content, geometry, null, this.countDraw, 0, left) : undefined;
        const after = reuse ? tile.bitmap : replayFrom > left ?
          rasterize(tile, placement, screenScale, zoom, content, geometry, null, this.countDraw, left, replayFrom) : undefined;
        if ((left && !before) || (replayFrom > left && !after)) {
          releaseCanvas(before?.canvas);
          if (!reuse) releaseCanvas(after?.canvas);
          return false;
        }
        tile.split = { at: left, before, after, replayFrom };
        if (before || (after && !reuse)) enforceGlobalPixelBudget();
      }
      placements.push({ tile, placement, region: covered, split: tile.split });
    }

    // The live path is drawn once across all tiles so the rasterizer sees its original outline.
    for (const { tile, placement, region: covered, split } of placements) {
      const bitmap = split ? split.before : tile.bitmap;
      if (bitmap) blit(ctx, bitmap, placement, screenScale, covered);
    }
    this.drawLive(ctx, frame, region, [live]);
    for (const { tile, placement, region: covered, split } of placements) {
      if (!split) continue;
      if (split.after) blit(ctx, split.after, placement, screenScale, covered);
      if (split.replayFrom === tile.strokes.length) continue;
      const clipped = this.beginRegion(ctx, frame, covered);
      const bounds = worldBounds(frame, covered);
      for (let i = split.replayFrom; i < tile.strokes.length; i++) {
        const stroke = tile.strokes[i];
        if (intersect(pixelBounds(frame, stroke.bbox), covered) &&
          drawLayerStroke(ctx, content, stroke, this.segments.get(stroke, zoom, bounds) ??
            this.getGeometry(stroke, frame.zoom))) this.countDraw();
      }
      if (clipped) ctx.restore();
      ctx.resetTransform();
    }
    return true;
  }

  evictToPixelBudget(limit: number, pinViewport = false, deadlineMs = Number.POSITIVE_INFINITY): void {
    if (!pinViewport && limit === 0 && performance.now() < deadlineMs) this.releaseZoomBackdrop();
    const backdrop = this.zoomBackdrop;
    if (backdrop) limit = Math.max(0, limit - backdrop.width * backdrop.height);
    let pixels = 0;
    for (const tile of this.tiles.values()) pixels += tilePixelCount(tile);
    if (pixels <= limit) return;
    const frame = pinViewport ? this.frame : undefined;
    const pinned = frame && new Set(frame.visible.map(({ tile }) => tile.key));
    // A zoom can still draw tiles from other pyramid levels within the current viewport.
    const zoomBounds = frame && (!frame.zoomSettled || frame.zoomPlaceholder || backdrop) ? frame.bounds : undefined;
    for (const [key, tile] of this.tiles) {
      if (pixels <= limit || performance.now() >= deadlineMs) break;
      if (pinned?.has(key) || (zoomBounds && boundsTouch(zoomBounds, tile.bounds))) continue;
      pixels -= tilePixelCount(tile);
      releaseTile(tile);
      this.tiles.delete(key);
    }
  }

  private evict(limit: number): void {
    let pixels = 0;
    for (const tile of this.tiles.values()) pixels += tilePixelCount(tile);
    if (this.tiles.size > limit || pixels > pixelBudget) {
      const frame = this.frame;
      const pinned = frame && new Set(frame.visible.map(({ tile }) => tile.key));
      const zoomBounds = frame && (!frame.zoomSettled || frame.zoomPlaceholder) ? frame.bounds : undefined;
      for (const [key, tile] of this.tiles) {
        if (this.tiles.size <= limit && pixels <= pixelBudget) break;
        if (pinned?.has(key) || (zoomBounds && boundsTouch(zoomBounds, tile.bounds))) continue;
        pixels -= tilePixelCount(tile);
        releaseTile(tile);
        this.tiles.delete(key);
      }
    }
    let maxPadding = 0;
    for (const tile of this.tiles.values()) if (tile.padding > maxPadding) maxPadding = tile.padding;
    this.queryPadding = maxPadding;
  }
}

