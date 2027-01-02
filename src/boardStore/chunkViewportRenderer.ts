import type { Camera } from '../canvas/geometry';
import { drawStroke } from '../canvas/strokeRenderer';
import { type CanvasMemoryGovernor, canvasMemoryGovernor } from '../runtime/canvasMemoryGovernor';
import type { BBox } from '../types/ink';
import { prepareStrokeGeometry } from '../workers/inkGeometry';
import type { ClientChunkStoreEngine } from './chunkClientBridge';
import {
  createMipmapMemorySubsystem, MerkleMipmapPyramid, type MipmapCompositeLayer, type MipmapTile,
  type MipmapTilePlacement, mipmapTileBounds, mipmapTilesInBounds, selectMipmapLevel, type TileCoordinate, type TileKey,
} from './merkleMipmap';
import { type StampRendererOptions, usesTexturedStamps, WebGL2StampRenderer } from './webgl2StampRenderer';

type TileCanvas = HTMLCanvasElement | OffscreenCanvas;
type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface TileImage {
  readonly canvas: TileCanvas;
  readonly bounds: BBox;
}

export interface ChunkTileCoverage {
  readonly layerId: string;
  readonly bounds: BBox;
}

export interface ChunkTileAcknowledgement extends ChunkTileCoverage {
  readonly lsn: number;
}

export interface ChunkViewportOptions {
  readonly camera: Camera;
  readonly dpr: number;
  readonly layers: readonly MipmapCompositeLayer[];
  readonly darkPaper: boolean;
  readonly previewLegacyWithV2?: boolean;
  readonly presentWhen?: readonly ChunkTileAcknowledgement[];
  /** The destination was written by a transient renderer between canonical frames. */
  readonly replaceSurface?: boolean;
}

export interface ChunkViewportRendererOptions {
  readonly onChange?: () => void;
  readonly createCanvas?: (width: number, height: number) => TileCanvas;
  readonly stampOptions?: StampRendererOptions;
  readonly governor?: CanvasMemoryGovernor;
}

export type ChunkViewportSource = Pick<ClientChunkStoreEngine,
  'targetId' | 'strokeCount' | 'currentLsn' | 'getTileDependencies' | 'queryTileDrawList' | 'subscribeTileChanges'>;

export type ChunkViewportTileState = 'unloaded' | 'empty' | 'ready' | 'stale';

interface LayerView {
  readonly bounds: BBox;
  readonly level: number;
  readonly visible: boolean;
  readonly presented: Map<string, TileKey>;
  readonly retained: Set<string>;
}

interface ViewTransform {
  readonly scale: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

interface SurfaceCoverage {
  readonly width: number;
  readonly height: number;
  readonly pixelsByLayer: Map<string, BBox[]>;
  readonly untracked: BBox[];
}

function createTileCanvas(width: number, height: number): TileCanvas {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function intersect(a: BBox, b: BBox): BBox | undefined {
  const result = {
    minX: Math.max(a.minX, b.minX), minY: Math.max(a.minY, b.minY),
    maxX: Math.min(a.maxX, b.maxX), maxY: Math.min(a.maxY, b.maxY),
  };
  return result.minX < result.maxX && result.minY < result.maxY ? result : undefined;
}

function union(a: BBox, b: BBox): BBox {
  return {
    minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY),
  };
}

function tileId({ level, tx, ty }: TileCoordinate): string { return `${level}:${tx}:${ty}`; }

function screenRect(bounds: BBox, { scale, offsetX, offsetY }: ViewTransform): BBox {
  return {
    minX: Math.round(offsetX + bounds.minX * scale), minY: Math.round(offsetY + bounds.minY * scale),
    maxX: Math.round(offsetX + bounds.maxX * scale), maxY: Math.round(offsetY + bounds.maxY * scale),
  };
}

function blit(ctx: Context2D, image: TileImage, crop: BBox, transform: ViewTransform): BBox | undefined {
  const source = intersect(image.bounds, crop);
  if (!source) return;
  const destination = screenRect(source, transform);
  const width = destination.maxX - destination.minX;
  const height = destination.maxY - destination.minY;
  if (width <= 0 || height <= 0) return;
  const sx = image.canvas.width / (image.bounds.maxX - image.bounds.minX);
  const sy = image.canvas.height / (image.bounds.maxY - image.bounds.minY);
  ctx.drawImage(image.canvas,
    (source.minX - image.bounds.minX) * sx, (source.minY - image.bounds.minY) * sy,
    (source.maxX - source.minX) * sx, (source.maxY - source.minY) * sy,
    destination.minX, destination.minY, width, height);
  return destination;
}

function rasterBounds(tile: BBox, ink: BBox, scale: number): BBox | undefined {
  // Align sparse backing stores to the tile's pixel grid and leave room for antialiasing.
  return intersect(tile, {
    minX: (Math.floor(ink.minX * scale) - 2) / scale,
    minY: (Math.floor(ink.minY * scale) - 2) / scale,
    maxX: (Math.ceil(ink.maxX * scale) + 2) / scale,
    maxY: (Math.ceil(ink.maxY * scale) + 2) / scale,
  });
}

const emptyPixels = { image: null, byteLength: 0 } as const;
let nextStampSubsystem = 0;

/** One pane's world-space tile residency and presentation state. */
export class ChunkViewportRenderer {
  private readonly pyramid: MerkleMipmapPyramid<TileImage>;
  private readonly pending = new Set<Promise<MipmapTile<TileImage> | undefined>>();
  private readonly coveragePins = new Set<readonly ChunkTileCoverage[]>();
  private readonly layerViews = new Map<string, LayerView>();
  private readonly surfaces = new WeakMap<TileCanvas, SurfaceCoverage>();
  private readonly stampFallbacks = new WeakSet<TileImage>();
  private readonly cleanup: Array<() => void> = [];
  private readonly governor: CanvasMemoryGovernor;
  private stamp?: WebGL2StampRenderer;
  private disposed = false;
  private changeQueued = false;
  private darkPaper = false;
  private previewLegacyWithV2 = false;
  private collapseBaseTextures = false;
  private stampVersion = 0;
  private rasterVersion = 0;
  private level = 0;
  private rasterizedTiles = 0;
  private coarseTilesBuilt = 0;

  constructor(private readonly engine: ChunkViewportSource, private readonly options: ChunkViewportRendererOptions = {}) {
    this.governor = options.governor ?? canvasMemoryGovernor;
    const getDependencies = (tile: TileCoordinate, bounds: BBox) => engine.getTileDependencies(bounds, tile.layerId);
    const rasterize = (key: TileKey, bounds: BBox, isCurrent: () => boolean) => this.rasterize(key, bounds, isCurrent);
    this.pyramid = new MerkleMipmapPyramid({
      adaptVersion: 1,
      rasterVersion: this.rasterVersion,
      getStrokeCount: () => engine.strokeCount,
      getBaseDependencies: getDependencies,
      overview: { getDependencies, rasterize, minRasterLevel: -1 },
      rasterize,
      downsample: (key, children) => this.downsample(key, children),
      retainTile: (key) => this.retainTile(key),
    });
  }

  /** Queue replacements first, then present one composited frame with world-space stale coverage. */
  render(ctx: Context2D, options: ChunkViewportOptions): boolean {
    const { camera, dpr, layers, darkPaper, previewLegacyWithV2 = false, presentWhen = [], replaceSurface = false } = options;
    const { width, height } = ctx.canvas;
    const scale = camera.zoom * dpr;
    if (this.disposed || !(width > 0 && height > 0 && scale > 0) || !Number.isFinite(scale)) return false;
    this.activate();
    const offsetX = camera.x * dpr, offsetY = camera.y * dpr;
    const bounds = { minX: -offsetX / scale, minY: -offsetY / scale, maxX: (width - offsetX) / scale, maxY: (height - offsetY) / scale };
    this.level = selectMipmapLevel(camera.zoom, this.level);
    const { targetId } = this.engine;
    const level = this.pyramid.levelForBoard(targetId, this.level);
    const collapseBaseTextures = level === 0 && this.level < 0;
    if (darkPaper !== this.darkPaper || previewLegacyWithV2 !== this.previewLegacyWithV2 || collapseBaseTextures !== this.collapseBaseTextures) {
      this.darkPaper = darkPaper;
      this.previewLegacyWithV2 = previewLegacyWithV2;
      this.collapseBaseTextures = collapseBaseTextures;
      this.pyramid.setRasterVersion(++this.rasterVersion);
    }

    const visibleLayers: MipmapCompositeLayer[] = [];
    for (const layer of layers) {
      const visible = layer.visible && layer.opacity > 0;
      const previous = this.layerViews.get(layer.id);
      this.layerViews.set(layer.id, {
        bounds, level, visible,
        presented: visible && previous ? previous.presented : new Map(),
        retained: visible && previous ? previous.retained : new Set(),
      });
      if (visible) visibleLayers.push(layer);
    }
    for (const layer of visibleLayers) {
      for (const tile of mipmapTilesInBounds(targetId, layer.id, level, bounds)) {
        if (!this.currentTile(tile)) this.request(tile);
      }
    }
    if (presentWhen.some(({ layerId, bounds, lsn }) => (
      visibleLayers.some((layer) => layer.id === layerId) && !this.isReady(bounds, layerId, lsn)
    ))) return false;

    for (const { id } of visibleLayers) {
      const view = this.layerViews.get(id)!;
      view.presented.clear();
      view.retained.clear();
    }
    const oldSurface = this.surfaces.get(ctx.canvas);
    const previous: SurfaceCoverage = !replaceSurface && oldSurface?.width === width && oldSurface.height === height ? oldSurface : {
      width, height, pixelsByLayer: new Map(), untracked: replaceSurface ? [{ minX: 0, minY: 0, maxX: width, maxY: height }] : [],
    };
    const next: SurfaceCoverage = { width, height, pixelsByLayer: new Map(), untracked: [] };
    ctx.save();
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (!visibleLayers.length) ctx.clearRect(0, 0, width, height);
      const transform = { scale, offsetX, offsetY };
      for (const tile of mipmapTilesInBounds(targetId, '', level, bounds)) {
        this.compositeTile(ctx, visibleLayers, tile, bounds, transform, previous, next);
      }
    } finally {
      ctx.restore();
    }
    this.surfaces.set(ctx.canvas, next);
    return true;
  }

  tileState(tile: TileCoordinate): ChunkViewportTileState {
    const current = this.currentTile(tile);
    if (current) return current.image === null ? 'empty' : 'ready';
    return this.pyramid.resolveTileForDisplay(tile).length ? 'stale' : 'unloaded';
  }

  isReady(bounds: BBox, layerId: string, lsn: number): boolean {
    return this.hasCoverage(bounds, layerId, lsn, false);
  }

  acknowledges(bounds: BBox, layerId: string, lsn: number): boolean {
    return this.hasCoverage(bounds, layerId, lsn, true);
  }

  setVisibleLayers(layerIds: ReadonlySet<string>): void {
    for (const id of this.layerViews.keys()) if (!layerIds.has(id)) this.layerViews.delete(id);
  }

  pinCoverage(coverage: readonly ChunkTileCoverage[]): () => void {
    this.coveragePins.add(coverage);
    return () => { this.coveragePins.delete(coverage); };
  }

  async whenIdle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  stats() {
    let pinnedRegions = 0;
    for (const pin of this.coveragePins) pinnedRegions += pin.length;
    return {
      selectedLevel: this.level,
      displayLevel: this.pyramid.levelForBoard(this.engine.targetId, this.level),
      rasterizedTiles: this.rasterizedTiles,
      coarseTilesBuilt: this.coarseTilesBuilt,
      pinnedRegions,
      tileBytes: this.pyramid.byteLength,
      stampBytes: this.stamp?.byteLength ?? 0,
      stamp: this.stamp?.telemetry,
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const cleanup of this.cleanup.splice(0)) cleanup();
    this.releaseStamp();
    this.pyramid.clear();
    this.coveragePins.clear();
    this.layerViews.clear();
  }

  private activate(): void {
    if (this.cleanup.length) return;
    this.cleanup.push(
      this.engine.subscribeTileChanges((changes) => {
        for (const { layerId, bounds } of changes) this.pyramid.invalidateRegion(this.engine.targetId, layerId, bounds);
        this.notify();
      }),
      this.governor.register(createMipmapMemorySubsystem(this.pyramid)),
    );
  }

  private request(tile: TileCoordinate): void {
    const job = this.pyramid.requestTile(tile);
    if (this.pending.has(job)) return;
    this.pending.add(job);
    void job.then((ready) => {
      if (this.disposed) return;
      this.notify();
      if (ready?.byteLength) this.governor.enforceBudget();
    }, () => {
      // The catalog may still reference a temporarily unavailable blob. Keep its old pixels and retry on demand.
    }).finally(() => this.pending.delete(job));
  }

  private currentTile(tile: TileCoordinate): MipmapTile<TileImage> | undefined {
    const current = this.pyramid.getCurrentTile(tile);
    if (current?.image && this.stamp?.telemetry.activeBackend === 'webgl2' && this.stampFallbacks.has(current.image)) {
      this.stampFallbacks.delete(current.image);
      this.pyramid.invalidateRaster(tile);
      return undefined;
    }
    return current;
  }

  private notify(): void {
    if (this.changeQueued || this.disposed) return;
    this.changeQueued = true;
    queueMicrotask(() => {
      this.changeQueued = false;
      if (!this.disposed) this.options.onChange?.();
    });
  }

  private compositeTile(ctx: Context2D, layers: readonly MipmapCompositeLayer[], tile: TileCoordinate,
    bounds: BBox, transform: ViewTransform, previous: SurfaceCoverage, next: SurfaceCoverage): void {
    if (!layers.length) return;
    const region = intersect(mipmapTileBounds(tile), bounds);
    if (!region) return;
    const pixels = screenRect(region, transform);
    const untracked = previous.untracked.flatMap((rect) => intersect(rect, pixels) ?? []);
    const placements: Array<{ layer: MipmapCompositeLayer; tile: MipmapTilePlacement<TileImage> }> = [];
    const currentKeys: TileKey[] = [];
    let blocked = false;
    for (const layer of layers) {
      const coordinate = { ...tile, layerId: layer.id };
      const view = this.layerViews.get(layer.id)!;
      const current = this.currentTile(coordinate);
      if (current) currentKeys.push(current.key);
      const tileBounds = mipmapTileBounds(coordinate);
      const available = current ? [{ tile: current, tileBounds, clipBounds: tileBounds }] : this.pyramid.resolveTileForDisplay(coordinate);
      if (!available.length && (untracked.length || previous.pixelsByLayer.get(layer.id)?.some((rect) => intersect(rect, pixels)))) blocked = true;
      for (const placement of available) {
        const image = placement.tile.image;
        if (!image) continue;
        view.retained.add(tileId(placement.tile.key));
        const clip = intersect(placement.clipBounds, region);
        if (clip && intersect(clip, image.bounds)) placements.push({ layer, tile: placement });
      }
    }
    if (blocked) {
      next.untracked.push(...untracked);
      for (const [id, rects] of previous.pixelsByLayer) {
        for (const rect of rects) {
          const overlap = intersect(pixels, rect);
          if (overlap) this.addSurfaceRect(next.pixelsByLayer, id, overlap);
        }
      }
      return;
    }
    for (const key of currentKeys) this.layerViews.get(key.layerId)!.presented.set(tileId(key), key);
    if (placements.length || untracked.length || [...previous.pixelsByLayer.values()].some((rects) => rects.some((rect) => intersect(rect, pixels)))) {
      ctx.clearRect(pixels.minX, pixels.minY, pixels.maxX - pixels.minX, pixels.maxY - pixels.minY);
    }
    for (const { layer, tile } of placements) {
      const clip = intersect(tile.clipBounds, region);
      if (!clip) continue;
      ctx.globalAlpha = Math.min(1, layer.opacity);
      ctx.globalCompositeOperation = layer.blendMode ?? 'source-over';
      const drawn = blit(ctx, tile.tile.image!, clip, transform);
      if (drawn) this.addSurfaceRect(next.pixelsByLayer, layer.id, drawn);
    }
  }

  private addSurfaceRect(surface: Map<string, BBox[]>, layerId: string, rect: BBox): void {
    const rects = surface.get(layerId);
    if (rects) rects.push(rect);
    else surface.set(layerId, [rect]);
  }

  private hasCoverage(bounds: BBox, layerId: string, lsn: number, presented: boolean): boolean {
    if (this.engine.currentLsn < lsn) return false;
    const view = this.layerViews.get(layerId);
    if (!view) return false;
    const visible = view.visible && intersect(bounds, view.bounds);
    if (!visible) return true;
    for (const tile of mipmapTilesInBounds(this.engine.targetId, layerId, view.level, visible)) {
      const current = this.currentTile(tile);
      if (!current) return false;
      if (presented) {
        const shown = view.presented.get(tileId(tile));
        if (shown?.depsDigest !== current.key.depsDigest || shown.rasterVersion !== current.key.rasterVersion) return false;
      }
    }
    return true;
  }

  private retainTile(key: TileKey): boolean {
    const view = this.layerViews.get(key.layerId);
    const bounds = mipmapTileBounds(key);
    if (view?.visible && (view.retained.has(tileId(key)) || (view.level === key.level && intersect(view.bounds, bounds)))) return true;
    for (const pin of this.coveragePins) {
      if (pin.some((region) => region.layerId === key.layerId && intersect(region.bounds, bounds))) return true;
    }
    return false;
  }

  private createImage(bounds: BBox, scale: number) {
    const width = Math.round((bounds.maxX - bounds.minX) * scale);
    const height = Math.round((bounds.maxY - bounds.minY) * scale);
    const canvas = (this.options.createCanvas ?? createTileCanvas)(width, height);
    const ctx = canvas.getContext('2d') as Context2D | null;
    if (!ctx) throw new Error('Chunk viewport tile canvas is unavailable');
    return { image: { canvas, bounds }, ctx, width, height, byteLength: width * height * 4 };
  }

  private async rasterize(key: TileKey, bounds: BBox, isCurrent: () => boolean) {
    const { darkPaper, previewLegacyWithV2, collapseBaseTextures } = this;
    const strokes = await this.engine.queryTileDrawList(bounds, [key.layerId]);
    if (!isCurrent() || this.disposed || !strokes.length) return emptyPixels;
    const scale = 2 ** key.level;
    const ink = strokes.map(({ bbox }) => bbox).reduce(union);
    const crop = rasterBounds(bounds, ink, scale);
    if (!crop) return emptyPixels;
    const { image, ctx, width, height, byteLength } = this.createImage(crop, scale);
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    const stampLevel = collapseBaseTextures ? -1 : key.level;
    if (strokes.some(usesTexturedStamps)) {
      const stamp = this.getStamp();
      const viewport = { width, height, scale, level: stampLevel, originX: crop.minX, originY: crop.minY, darkPaper, previewLegacyWithV2 };
      const version = this.stampVersion;
      const previousFallbacks = stamp.telemetry.fallbackDrawCount;
      stamp.renderStrokes(strokes, viewport, ctx);
      if (this.stampVersion !== version && stamp.telemetry.fallbackDrawCount > previousFallbacks) {
        ctx.clearRect(0, 0, width, height);
        stamp.renderStrokes(strokes, viewport, ctx);
      } else if (stamp.telemetry.activeBackend === 'webgl2-recovering' && stamp.telemetry.fallbackDrawCount > previousFallbacks) {
        this.stampFallbacks.add(image);
      }
    } else {
      ctx.setTransform(scale, 0, 0, scale, -crop.minX * scale, -crop.minY * scale);
      for (const stroke of strokes) {
        drawStroke(ctx, stroke, darkPaper, false, prepareStrokeGeometry(stroke, scale, { previewLegacyWithV2 }));
      }
    }
    this.rasterizedTiles++;
    if (key.level < 0) this.coarseTilesBuilt++;
    return { image, byteLength, brushKinds: strokes.map(({ brush }) => brush.kind) };
  }

  private downsample(key: TileKey, children: readonly MipmapTile<TileImage>[]) {
    const images = children.flatMap(({ image }) => image ? [image] : []);
    if (!images.length) return emptyPixels;
    const scale = 2 ** key.level;
    const crop = rasterBounds(mipmapTileBounds(key), images.map(({ bounds }) => bounds).reduce(union), scale);
    if (!crop) return emptyPixels;
    const { image, ctx, byteLength } = this.createImage(crop, scale);
    const transform = { scale, offsetX: -crop.minX * scale, offsetY: -crop.minY * scale };
    for (const child of images) blit(ctx, child, crop, transform);
    this.coarseTilesBuilt++;
    return { image, byteLength };
  }

  private getStamp(): WebGL2StampRenderer {
    if (!this.stamp) {
      this.stamp = new WebGL2StampRenderer({
        ...this.options.stampOptions,
        onRecovered: () => {
          this.stampVersion++;
          this.notify();
          this.options.stampOptions?.onRecovered?.();
        },
      });
      if (this.cleanup.length === 2) this.cleanup.push(this.governor.register({
        id: `ink-chunk-stamps-${++nextStampSubsystem}`,
        tier: 2,
        getBytes: () => this.stamp?.byteLength ?? 0,
        evict: (_targetBytes, _pressure, deadline) => {
          if (!this.stamp?.byteLength || performance.now() >= deadline) return 0;
          return this.releaseStamp();
        },
      }));
    }
    return this.stamp;
  }

  private releaseStamp(): number {
    const bytes = this.stamp?.byteLength ?? 0;
    this.stamp?.dispose();
    this.stamp = undefined;
    return bytes;
  }
}
