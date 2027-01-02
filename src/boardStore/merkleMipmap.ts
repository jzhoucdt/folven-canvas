import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { GPU_CANVAS_MEMORY_MULTIPLIER, type MemorySubsystem } from '../runtime/canvasMemoryGovernor';
import type { BBox } from '../types/ink';
import { FCHK_CHUNK_SIZE } from './fchkCodec';
import {
  encodeFrame, FRAME_HEADER_BYTES, FRAME_MAGIC, MAX_PACK_BYTES, PackRolloverError, recoverPackLog,
  type StorageAdapter, walCrc32c, withStorageLock,
} from './storageAdapter';

const MIN_LEVEL = -6;
// A normal FCHK chunk, including its halo, crosses at most one tile edge per axis.
const BASE_TILE_SIZE = 2 * FCHK_CHUNK_SIZE;
const DIGEST_CACHE_LIMIT = 16_384;
const EMPTY_TILE_LIMIT = 4_096;

export interface TileCoordinate {
  readonly targetId: string;
  readonly layerId: string;
  readonly level: number;
  readonly tx: number;
  readonly ty: number;
}

export interface TileKey extends TileCoordinate {
  readonly depsDigest: string;
  readonly adaptVersion: number;
  readonly rasterVersion: number;
}

export type TileCostClass = 'normal' | 'high';
/** A 16-byte hash, in binary or hexadecimal form. */
export type TileDependencyHash = string | Uint8Array;

export interface BaseTileDependencies {
  readonly chunkContentHashes: readonly TileDependencyHash[];
  readonly oversizedFragmentHashes: readonly TileDependencyHash[];
}

export interface MipmapPixels<Image> {
  readonly image: Image;
  /** Uncompressed backing-store bytes, before GPU accounting. */
  readonly byteLength: number;
}

export interface MipmapTile<Image> extends MipmapPixels<Image | null> {
  readonly key: TileKey;
  readonly costClass: TileCostClass;
}

export interface MipmapTilePlacement<Image> {
  readonly tile: MipmapTile<Image>;
  readonly tileBounds: BBox;
  /** Draw only this part of tileBounds, using the corresponding source crop. */
  readonly clipBounds: BBox;
}

type Quad<T> = readonly [T, T, T, T];
type MaybePromise<T> = T | Promise<T>;

export interface MipmapPersistence<Image> {
  readonly adapter: StorageAdapter;
  encode(image: Image): MaybePromise<Uint8Array>;
  decode(bytes: Uint8Array): MaybePromise<MipmapPixels<Image>>;
}

export interface MerkleMipmapOptions<Image> {
  readonly adaptVersion: number;
  readonly rasterVersion: number;
  getStrokeCount(targetId: string): number;
  /** Return overlapping dependencies for this layer and base tile. */
  getBaseDependencies(coordinate: TileCoordinate, bounds: BBox): BaseTileDependencies;
  /** Capture any mutable geometry before yielding. Brush kinds determine the cache cost. */
  rasterize(key: TileKey, bounds: BBox, isCurrent: () => boolean): MaybePromise<MipmapPixels<Image | null> & { readonly brushKinds?: readonly string[] }>;
  /** Build a cold overview from its regional chunk dependencies and low-zoom brush geometry. */
  readonly overview?: {
    getDependencies(coordinate: TileCoordinate, bounds: BBox): BaseTileDependencies;
    readonly minRasterLevel?: number;
    rasterize: MerkleMipmapOptions<Image>['rasterize'];
  };
  /** Children are ordered top-left, top-right, bottom-left, bottom-right. */
  downsample(key: TileKey, children: Quad<MipmapTile<Image>>): MaybePromise<MipmapPixels<Image | null>>;
  readonly persistence?: MipmapPersistence<Image>;
  retainTile?(key: TileKey): boolean;
}

export function shouldBuildCoarseMipmaps(strokeCount: number): boolean {
  return strokeCount >= 64;
}

export function selectMipmapLevel(zoom: number, currentLevel: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return 0;
  const logZoom = Math.log2(zoom);
  const start = Number.isFinite(currentLevel) ? currentLevel : logZoom;
  let level = Math.max(MIN_LEVEL, Math.min(0, Math.round(start)));
  while (level < 0 && logZoom >= level + 0.6) level += 1;
  while (level > MIN_LEVEL && logZoom <= (level - 1) + 0.4) level -= 1;
  return level;
}

function digest(hashes: readonly string[]): string {
  const hasher = blake3.create({ dkLen: 16 });
  for (const hash of hashes) hasher.update(hexToBytes(hash));
  return bytesToHex(hasher.digest());
}

function hashHex(hash: TileDependencyHash): string {
  const hex = typeof hash === 'string' ? hash.toLowerCase() : bytesToHex(hash);
  if (hex.length !== 32) throw new RangeError('Mipmap dependencies must be 16-byte hashes');
  return hex;
}

const emptyDigests = [digest([])];
for (let depth = 1; depth <= -MIN_LEVEL; depth += 1) {
  const child = emptyDigests[depth - 1];
  emptyDigests.push(digest([child, child, child, child]));
}

function baseDigest(deps: BaseTileDependencies): string {
  return digest([...new Set([
    ...deps.chunkContentHashes.map(hashHex),
    ...deps.oversizedFragmentHashes.map(hashHex),
  ])].sort());
}

function coordinateId({ targetId, layerId, level, tx, ty }: TileCoordinate): string {
  return JSON.stringify([targetId, layerId, level, tx, ty]);
}

function contentId({ targetId, layerId, level, tx, ty, depsDigest, adaptVersion, rasterVersion }: TileKey): string {
  return JSON.stringify([targetId, layerId, level, tx, ty, depsDigest, adaptVersion, rasterVersion]);
}

function parent(tile: TileCoordinate): TileCoordinate {
  return { targetId: tile.targetId, layerId: tile.layerId, level: tile.level - 1, tx: Math.floor(tile.tx / 2), ty: Math.floor(tile.ty / 2) };
}

function children({ targetId, layerId, level, tx, ty }: TileCoordinate): Quad<TileCoordinate> {
  const child = { targetId, layerId, level: level + 1, tx: tx * 2, ty: ty * 2 };
  return [child, { ...child, tx: child.tx + 1 }, { ...child, ty: child.ty + 1 }, { ...child, tx: child.tx + 1, ty: child.ty + 1 }];
}

function supportedLevel(level: number): boolean {
  return Number.isInteger(level) && level >= MIN_LEVEL && level <= 0;
}

export function mipmapTileBounds({ level, tx, ty }: TileCoordinate): BBox {
  const size = BASE_TILE_SIZE / 2 ** level;
  return { minX: tx * size, minY: ty * size, maxX: (tx + 1) * size, maxY: (ty + 1) * size };
}

export function* mipmapTilesInBounds(targetId: string, layerId: string, level: number, bounds: BBox): Iterable<TileCoordinate> {
  const size = BASE_TILE_SIZE / 2 ** level;
  const minX = Math.floor(bounds.minX / size);
  const minY = Math.floor(bounds.minY / size);
  const maxX = Math.max(minX, Math.ceil(bounds.maxX / size) - 1);
  const maxY = Math.max(minY, Math.ceil(bounds.maxY / size) - 1);
  for (let ty = minY; ty <= maxY; ty += 1) {
    for (let tx = minX; tx <= maxX; tx += 1) yield { targetId, layerId, level, tx, ty };
  }
}

function intersect(a: BBox, b: BBox): BBox | undefined {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  if (minX < maxX && minY < maxY) return { minX, minY, maxX, maxY };
}

const HIGH_COST_BRUSHES = new Set(['stamp', 'watercolor', 'pencil', 'charcoal']);

interface PendingTile<Image> {
  readonly result: Promise<MipmapTile<Image> | undefined>;
  readonly fallbackTiles: Set<string>;
}

export class MerkleMipmapPyramid<Image> {
  private readonly digests = new Map<string, string>();
  private readonly tiles = new Map<string, MipmapTile<Image>>();
  private readonly lru = { normal: new Set<string>(), high: new Set<string>() };
  private readonly descendantCounts = new Map<string, number>();
  private readonly pending = new Map<string, PendingTile<Image>>();
  private readonly pins = new Map<string, number>();
  private readonly emptyTiles = new Set<string>();
  private readonly invalidatedRasters = new Set<string>();
  private readonly packs?: MipmapPacks<Image>;
  private bytes = 0;
  private rasterVersion: number;

  constructor(private readonly options: MerkleMipmapOptions<Image>) {
    this.rasterVersion = options.rasterVersion;
    if (options.persistence) this.packs = new MipmapPacks(options.persistence);
  }

  get byteLength(): number { return this.bytes; }

  levelForBoard(targetId: string, level: number): number {
    return shouldBuildCoarseMipmaps(this.options.getStrokeCount(targetId)) ? level : 0;
  }

  getTileKey(coordinate: TileCoordinate): TileKey | undefined {
    if (!supportedLevel(coordinate.level) || this.levelForBoard(coordinate.targetId, coordinate.level) !== coordinate.level) return undefined;
    const { targetId, layerId, level, tx, ty } = coordinate;
    return {
      targetId, layerId, level, tx, ty,
      depsDigest: this.getDigest(coordinate),
      adaptVersion: this.options.adaptVersion,
      rasterVersion: this.rasterVersion,
    };
  }

  /** Invalidate the affected layer's old and/or new dependency bounds after an edit. */
  invalidateRegion(targetId: string, layerId: string, bounds: BBox): void {
    const columns = Math.ceil(bounds.maxX / BASE_TILE_SIZE) - Math.floor(bounds.minX / BASE_TILE_SIZE) + 1;
    const rows = Math.ceil(bounds.maxY / BASE_TILE_SIZE) - Math.floor(bounds.minY / BASE_TILE_SIZE) + 1;
    if (columns * rows > DIGEST_CACHE_LIMIT) {
      // Oversized geometry can cross more tiles than the entire dependency cache holds.
      for (const id of new Set([...this.digests.keys(), ...this.pending.keys()])) {
        const [target, layer, level, tx, ty] = JSON.parse(id) as [string, string, number, number, number];
        if (target !== targetId || layer !== layerId || !intersect(bounds, mipmapTileBounds({ targetId, layerId, level, tx, ty }))) continue;
        this.digests.delete(id);
        const job = this.pending.get(id);
        if (job) this.finishJob(id, job);
      }
      return;
    }
    const invalidated = new Set<string>();
    for (const base of mipmapTilesInBounds(targetId, layerId, 0, bounds)) {
      for (let tile = base; tile.level >= MIN_LEVEL; tile = parent(tile)) {
        const id = coordinateId(tile);
        if (invalidated.has(id)) break;
        invalidated.add(id);
        this.digests.delete(id);
        const job = this.pending.get(id);
        if (job) this.finishJob(id, job);
      }
    }
  }

  setRasterVersion(version: number): void {
    if (this.rasterVersion === version) return;
    this.rasterVersion = version;
    for (const [id, job] of this.pending) this.finishJob(id, job);
  }

  invalidateRaster(coordinate: TileCoordinate): void {
    const id = coordinateId(coordinate);
    if (this.tiles.has(id)) this.invalidatedRasters.add(id);
    const job = this.pending.get(id);
    if (job) this.finishJob(id, job);
  }

  getCurrentTile(coordinate: TileCoordinate): MipmapTile<Image> | undefined {
    const key = this.getTileKey(coordinate);
    if (!key) return undefined;
    const id = coordinateId(coordinate);
    if (this.invalidatedRasters.has(id)) return undefined;
    const tile = this.useTile(id);
    if (tile?.key.depsDigest === key.depsDigest && tile.key.rasterVersion === key.rasterVersion) return tile;
    if (this.isEmpty(key)) return { key, image: null, byteLength: 0, costClass: 'normal' };
  }

  requestTile(coordinate: TileCoordinate): Promise<MipmapTile<Image> | undefined> {
    const key = this.getTileKey(coordinate);
    if (!key) return Promise.resolve(undefined);
    const id = coordinateId(key);
    const cached = this.useTile(id);
    if (!this.invalidatedRasters.has(id) && cached?.key.depsDigest === key.depsDigest && cached.key.adaptVersion === key.adaptVersion &&
        cached.key.rasterVersion === key.rasterVersion) return Promise.resolve(cached);
    const running = this.pending.get(id);
    if (running) return running.result;

    // Publish the pending job before any raster callback runs.
    const job: PendingTile<Image> = {
      result: Promise.resolve().then(() => this.build(key, id, job)).finally(() => this.finishJob(id, job)),
      fallbackTiles: new Set(),
    };
    this.pending.set(id, job);
    return job.result;
  }

  resolveTileForDisplay(coordinate: TileCoordinate): MipmapTilePlacement<Image>[] {
    if (!supportedLevel(coordinate.level)) return [];
    const bounds = mipmapTileBounds(coordinate);
    const id = coordinateId(coordinate);
    const exact = this.useTile(id);
    if (exact && (exact.image !== null || this.getCurrentTile(coordinate))) {
      return [{ tile: exact, tileBounds: bounds, clipBounds: bounds }];
    }

    for (let ancestor = parent(coordinate); ancestor.level >= MIN_LEVEL; ancestor = parent(ancestor)) {
      const tile = this.useTile(coordinateId(ancestor));
      if (tile && tile.image !== null) {
        this.pinFallback(id, tile.key);
        return [{ tile, tileBounds: mipmapTileBounds(ancestor), clipBounds: bounds }];
      }
    }

    const finer: MipmapTilePlacement<Image>[] = [];
    this.collectFinerTiles(coordinate, finer);
    for (const { tile } of finer) this.pinFallback(id, tile.key);
    return finer.length || !exact ? finer : [{ tile: exact, tileBounds: bounds, clipBounds: bounds }];
  }

  /** Evict in LRU order within each cost class, keeping in-flight replacements usable. */
  evict(targetReductionBytes: number, deadlineMs = Infinity): number {
    let freed = 0;
    for (const order of [this.lru.normal, this.lru.high]) {
      for (const id of order) {
        if (freed >= targetReductionBytes || performance.now() >= deadlineMs) return freed;
        if (this.pending.has(id) || this.pins.has(id)) continue;
        const tile = this.tiles.get(id);
        if (!tile || this.options.retainTile?.(tile.key)) continue;
        this.tiles.delete(id);
        order.delete(id);
        this.emptyTiles.delete(id);
        this.invalidatedRasters.delete(id);
        this.trackAncestors(tile.key, -1);
        freed += tile.byteLength;
        this.bytes -= tile.byteLength;
      }
    }
    return freed;
  }

  clear(): void {
    for (const [id, job] of this.pending) this.finishJob(id, job);
    this.digests.clear();
    this.tiles.clear();
    this.lru.normal.clear();
    this.lru.high.clear();
    this.descendantCounts.clear();
    this.emptyTiles.clear();
    this.invalidatedRasters.clear();
    this.bytes = 0;
  }

  private getDigest(coordinate: TileCoordinate): string {
    const id = coordinateId(coordinate);
    let value = this.digests.get(id);
    if (value !== undefined) this.digests.delete(id);
    else if (coordinate.level === 0) value = baseDigest(this.options.getBaseDependencies(coordinate, mipmapTileBounds(coordinate)));
    else if (this.options.overview) value = baseDigest(this.options.overview.getDependencies(coordinate, mipmapTileBounds(coordinate)));
    else value = digest(children(coordinate).map((child) => this.getDigest(child)));
    this.digests.set(id, value);
    if (this.digests.size > DIGEST_CACHE_LIMIT) {
      const oldest = this.digests.keys().next();
      if (!oldest.done) this.digests.delete(oldest.value);
    }
    return value;
  }

  private async build(key: TileKey, id: string, job: PendingTile<Image>): Promise<MipmapTile<Image> | undefined> {
    if (this.pending.get(id) !== job || this.levelForBoard(key.targetId, key.level) !== key.level) return undefined;
    if (this.isEmpty(key)) {
      const tile = { key, image: null, byteLength: 0, costClass: 'normal' } as const;
      this.saveTile(id, tile);
      return tile;
    }
    const persisted = await this.packs?.load(key).catch(() => undefined);
    if (this.pending.get(id) !== job) return undefined;
    if (persisted) {
      this.saveTile(id, persisted);
      return persisted;
    }

    let tile: MipmapTile<Image> | undefined;
    const readyChildren = key.level < 0 && this.options.overview ? this.getWarmOverviewChildren(key) : undefined;
    const overview = this.options.overview;
    const rasterize = key.level === 0 ? this.options.rasterize :
      overview && key.level >= (overview.minRasterLevel ?? MIN_LEVEL) ? overview.rasterize : undefined;
    if (readyChildren) {
      tile = { ...await this.options.downsample(key, readyChildren), key, costClass: 'normal' };
    } else if (rasterize) {
      const { image, byteLength, brushKinds } = await rasterize(key, mipmapTileBounds(key), () => this.pending.get(id) === job);
      tile = { key, image, byteLength, costClass: brushKinds?.some((kind) => HIGH_COST_BRUSHES.has(kind)) ? 'high' : 'normal' };
    } else {
      tile = await this.buildFromChildren(key, id, job);
    }
    if (!tile || this.pending.get(id) !== job) return undefined;
    this.saveTile(id, tile);
    await this.packs?.save(tile).catch(() => undefined);
    return this.pending.get(id) === job ? tile : undefined;
  }

  private isEmpty(key: TileKey): boolean {
    return key.depsDigest === emptyDigests[this.options.overview ? 0 : -key.level];
  }

  private getWarmOverviewChildren(key: TileKey): Quad<MipmapTile<Image>> | undefined {
    const [a, b, c, d] = children(key).map((child) => this.getCurrentTile(child));
    if (a?.costClass === 'normal' && b?.costClass === 'normal' && c?.costClass === 'normal' && d?.costClass === 'normal') {
      return [a, b, c, d];
    }
  }

  private async buildFromChildren(key: TileKey, id: string, job: PendingTile<Image>): Promise<MipmapTile<Image> | undefined> {
    const [tl, tr, bl, br] = children(key);
    const childIds = [tl, tr, bl, br].map(coordinateId);
    for (const childId of childIds) this.pin(childId);
    try {
      // A cold overview can span thousands of leaves. Build one subtree at a time.
      const a = await this.requestTile(tl);
      if (!a || this.pending.get(id) !== job) return undefined;
      const b = await this.requestTile(tr);
      if (!b || this.pending.get(id) !== job) return undefined;
      const c = await this.requestTile(bl);
      if (!c || this.pending.get(id) !== job) return undefined;
      const d = await this.requestTile(br);
      if (!d || this.pending.get(id) !== job) return undefined;
      const quad = [a, b, c, d] as const;
      const pixels = await this.options.downsample(key, quad);
      return { ...pixels, key, costClass: quad.some((tile) => tile.costClass === 'high') ? 'high' : 'normal' };
    } finally {
      for (const childId of childIds) this.unpin(childId);
    }
  }

  private finishJob(id: string, job: PendingTile<Image>): void {
    if (this.pending.get(id) !== job) return;
    this.pending.delete(id);
    for (const fallback of job.fallbackTiles) this.unpin(fallback);
  }

  private pinFallback(id: string, fallback: TileKey): void {
    const job = this.pending.get(id);
    const source = coordinateId(fallback);
    if (!job || job.fallbackTiles.has(source)) return;
    job.fallbackTiles.add(source);
    this.pin(source);
  }

  private pin(id: string): void {
    this.pins.set(id, (this.pins.get(id) ?? 0) + 1);
  }

  private unpin(id: string): void {
    const count = this.pins.get(id) ?? 0;
    if (count <= 1) this.pins.delete(id);
    else this.pins.set(id, count - 1);
  }

  private saveTile(id: string, tile: MipmapTile<Image>): void {
    this.invalidatedRasters.delete(id);
    const old = this.tiles.get(id);
    if (old) {
      this.bytes -= old.byteLength;
      this.lru[old.costClass].delete(id);
    } else {
      this.trackAncestors(tile.key, 1);
    }
    this.tiles.set(id, tile);
    this.lru[tile.costClass].add(id);
    this.bytes += tile.byteLength;
    if (tile.image === null) {
      this.emptyTiles.delete(id);
      this.emptyTiles.add(id);
      if (this.emptyTiles.size > EMPTY_TILE_LIMIT) {
        const oldest = this.emptyTiles.values().next();
        if (!oldest.done) {
          const oldEmpty = this.tiles.get(oldest.value);
          this.emptyTiles.delete(oldest.value);
          this.tiles.delete(oldest.value);
          this.lru.normal.delete(oldest.value);
          this.invalidatedRasters.delete(oldest.value);
          if (oldEmpty) this.trackAncestors(oldEmpty.key, -1);
        }
      }
    } else this.emptyTiles.delete(id);
  }

  private useTile(id: string): MipmapTile<Image> | undefined {
    const tile = this.tiles.get(id);
    if (tile) {
      const order = this.lru[tile.costClass];
      order.delete(id);
      order.add(id);
    }
    return tile;
  }

  private trackAncestors(tile: TileCoordinate, delta: number): void {
    for (let ancestor = parent(tile); ancestor.level >= MIN_LEVEL; ancestor = parent(ancestor)) {
      const id = coordinateId(ancestor);
      const count = (this.descendantCounts.get(id) ?? 0) + delta;
      if (count === 0) this.descendantCounts.delete(id);
      else this.descendantCounts.set(id, count);
    }
  }

  private collectFinerTiles(coordinate: TileCoordinate, placements: MipmapTilePlacement<Image>[]): void {
    if (!this.descendantCounts.has(coordinateId(coordinate))) return;
    for (const child of children(coordinate)) {
      const tile = this.useTile(coordinateId(child));
      if (!tile) this.collectFinerTiles(child, placements);
      else if (tile.image !== null) {
        const bounds = mipmapTileBounds(child);
        placements.push({ tile, tileBounds: bounds, clipBounds: bounds });
      }
    }
  }
}

export interface MipmapCompositeLayer {
  readonly id: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly blendMode?: 'source-over' | 'multiply' | 'screen';
}

export interface MipmapViewport<Image> {
  readonly pyramid: MerkleMipmapPyramid<Image>;
  readonly targetId: string;
  readonly level: number;
  readonly bounds: BBox;
}

export function compositeVisibleLayers<Image>(
  layers: readonly MipmapCompositeLayer[],
  { pyramid, targetId, level, bounds }: MipmapViewport<Image>,
  drawTile: (placement: MipmapTilePlacement<Image>, composite: { opacity: number; blendMode: NonNullable<MipmapCompositeLayer['blendMode']> }) => void,
): void {
  const displayLevel = pyramid.levelForBoard(targetId, level);
  if (!supportedLevel(displayLevel)) return;
  for (const layer of layers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    const composite = { opacity: Math.min(1, layer.opacity), blendMode: layer.blendMode ?? 'source-over' };
    for (const coordinate of mipmapTilesInBounds(targetId, layer.id, displayLevel, bounds)) {
      for (const placement of pyramid.resolveTileForDisplay(coordinate)) {
        const clipBounds = intersect(bounds, placement.clipBounds);
        if (clipBounds && placement.tile.image !== null) drawTile({ ...placement, clipBounds }, composite);
      }
    }
  }
}

let memorySubsystemCount = 0;

export function createMipmapMemorySubsystem<Image>(pyramid: MerkleMipmapPyramid<Image>): MemorySubsystem {
  return {
    id: `ink-merkle-mipmap-${++memorySubsystemCount}`,
    tier: 2,
    getBytes: () => pyramid.byteLength * GPU_CANVAS_MEMORY_MULTIPLIER,
    evict: (targetReductionBytes, _pressure, deadlineMs) => (
      pyramid.evict(targetReductionBytes / GPU_CANVAS_MEMORY_MULTIPLIER, deadlineMs) * GPU_CANVAS_MEMORY_MULTIPLIER
    ),
  };
}

const RECORD_HEADER_BYTES = 5;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PackLocation {
  readonly key: string;
  readonly offset: number;
  readonly byteLength: number;
}

interface PackCatalog {
  readonly prefix: string;
  readonly locations: Map<string, PackLocation>;
  lastPack: number;
}

function parseRecord(bytes: Uint8Array): { id: string; costClass: TileCostClass; image: Uint8Array } | undefined {
  if (bytes.byteLength < RECORD_HEADER_BYTES || bytes[4] > 1) return undefined;
  const keyLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
  const imageOffset = RECORD_HEADER_BYTES + keyLength;
  if (imageOffset > bytes.byteLength) return undefined;
  return {
    id: decoder.decode(bytes.subarray(RECORD_HEADER_BYTES, imageOffset)),
    costClass: bytes[4] === 1 ? 'high' : 'normal',
    image: bytes.subarray(imageOffset),
  };
}

// Coordinate callers sharing an adapter even when Web Locks are unavailable.
const packWrites = new WeakMap<StorageAdapter, Map<string, Promise<unknown>>>();

class MipmapPacks<Image> {
  private readonly catalogs = new Map<string, PackCatalog>();

  constructor(private readonly persistence: MipmapPersistence<Image>) {}

  async load(key: TileKey): Promise<MipmapTile<Image> | undefined> {
    const id = contentId(key);
    const catalog = this.catalogs.get(key.targetId) ?? await this.withCatalog(key.targetId, (current) => current);
    const location = catalog.locations.get(id);
    if (!location) return undefined;

    const frame = await this.persistence.adapter.readRange(location.key, location.offset, location.byteLength);
    if (frame.byteLength === location.byteLength && frame.byteLength >= FRAME_HEADER_BYTES) {
      const payload = frame.subarray(FRAME_HEADER_BYTES);
      const header = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      if (header.getUint32(0) === FRAME_MAGIC && header.getUint32(4, true) === payload.byteLength &&
          header.getUint32(8, true) === walCrc32c(payload)) {
        const record = parseRecord(payload);
        if (record?.id === id) return { ...await this.persistence.decode(record.image), key, costClass: record.costClass };
      }
    }
    // A quota eviction can delete or recreate a pack underneath this catalog.
    if (catalog.locations.get(id) === location) catalog.locations.delete(id);
  }

  async save(tile: MipmapTile<Image>): Promise<void> {
    if (tile.image === null) return;
    const id = contentId(tile.key);
    const keyBytes = encoder.encode(id);
    const image = await this.persistence.encode(tile.image);
    const payloadBytes = RECORD_HEADER_BYTES + keyBytes.byteLength + image.byteLength;
    if (payloadBytes + FRAME_HEADER_BYTES > MAX_PACK_BYTES) return;
    const payload = new Uint8Array(payloadBytes);
    new DataView(payload.buffer).setUint32(0, keyBytes.byteLength, true);
    payload[4] = tile.costClass === 'high' ? 1 : 0;
    payload.set(keyBytes, RECORD_HEADER_BYTES);
    payload.set(image, RECORD_HEADER_BYTES + keyBytes.byteLength);
    const frame = encodeFrame(payload);

    await this.withCatalog(tile.key.targetId, async (catalog) => {
      const { adapter } = this.persistence;
      for (;;) {
        const key = `${catalog.prefix}${catalog.lastPack}`;
        if (await adapter.size(key) + frame.byteLength <= MAX_PACK_BYTES) {
          try {
            const offset = await adapter.append(key, frame);
            catalog.locations.set(id, { key, offset, byteLength: frame.byteLength });
            return;
          } catch (error) {
            if (!(error instanceof PackRolloverError)) {
              // A failed append can leave a torn tail. Future writes use a fresh pack.
              catalog.lastPack += 1;
              throw error;
            }
          }
        }
        catalog.lastPack += 1;
      }
    });
  }

  private async openCatalog(targetId: string, prefix: string): Promise<PackCatalog> {
    const { adapter } = this.persistence;
    const catalog: PackCatalog = { prefix, locations: new Map(), lastPack: 0 };
    const packs = (await adapter.listKeys())
      .filter((key) => key.startsWith(prefix))
      .map((key) => ({ key, number: Number(key.slice(prefix.length)) }))
      .filter((pack) => Number.isSafeInteger(pack.number) && pack.number >= 0)
      .sort((a, b) => a.number - b.number);
    for (const { key, number } of packs) {
      let offset = 0;
      await recoverPackLog(adapter, key, (payload) => {
        const record = parseRecord(payload);
        const byteLength = FRAME_HEADER_BYTES + payload.byteLength;
        if (record) catalog.locations.set(record.id, { key, offset, byteLength });
        offset += byteLength;
      });
      catalog.lastPack = number;
    }
    this.catalogs.set(targetId, catalog);
    return catalog;
  }

  private withCatalog<T>(targetId: string, operation: (catalog: PackCatalog) => MaybePromise<T>): Promise<T> {
    const { adapter } = this.persistence;
    let writes = packWrites.get(adapter);
    if (!writes) {
      writes = new Map();
      packWrites.set(adapter, writes);
    }
    const queue = writes;
    const targetHash = bytesToHex(blake3(encoder.encode(targetId), { dkLen: 16 }));
    const scheduled = (queue.get(targetId) ?? Promise.resolve()).then(() => withStorageLock(`inkos:mipmap-packs:${targetHash}`, async () => {
      const catalog = this.catalogs.get(targetId) ?? await this.openCatalog(targetId, `mipmap-pack-${targetHash}-`);
      return operation(catalog);
    }));
    const settled = scheduled.catch(() => undefined);
    queue.set(targetId, settled);
    return scheduled.finally(() => {
      if (queue.get(targetId) === settled) queue.delete(targetId);
    });
  }
}
