import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { preparePolygon, type Point } from '../canvas/geometry';
import { materializeStrokePoints } from '../engine/compactStrokeStore';
import { MAIN_CHUNK_GEOMETRY_MAX_BYTES, WORKER_CHUNK_GEOMETRY_MAX_BYTES } from '../runtime/canvasMemoryGovernor';
import type { BBox, Stroke } from '../types/ink';
import {
  type ChunkAwareSelection, hitTestChunkSegment, polygonEnclosesBbox, polygonMayHitBbox,
  queryChunkLasso, queryChunkRect, segmentMayHitBbox,
} from './chunkHitTest';
import {
  type ChunkSnapshot, type ChunkTombstone, getChunkSnapshotContentHash, readChunkSnapshot,
  rebaseChunkSnapshot, writeChunkSnapshot,
} from './chunkSnapshot';
import { copyStroke, correctInversion, strokeDelta, transformChunkStroke, transformCorrection, withChunkStrokeBounds } from './chunkStrokeEdits';
import {
  type ChunkHistoryDirection, type ChunkStrokeDelta, type ChunkTransform, type ChunkTransformCorrection,
  type ChunkUndoCommand, ChunkUndoManager, invertChunkTransform,
} from './chunkUndoManager';
import { decodeFchkRow, FCHK_CHUNK_SIZE, getFchkLayerContentHashes, readFchkRow } from './fchkCodec';
import type { BaseTileDependencies } from './merkleMipmap';
import { type OversizedEntry, OversizedIndex } from './oversizedIndex';
import type { ChunkStorageAdapter } from './storageAdapter';

export type { ChunkStorageAdapter } from './storageAdapter';

const CELL = FCHK_CHUNK_SIZE;
const HALO = 64;
const DEFAULT_RESIDENT_CHUNKS = 64;

export interface ChunkStoreEngineOptions {
  targetId: Stroke['targetId'];
  adapter?: ChunkStorageAdapter;
  shardId?: number;
  undoByteCap?: number;
  maxResidentChunks?: number;
  maxResidentBytes?: number;
  residency?: 'main' | 'worker';
}

export interface ChunkHeader {
  cx: number;
  cy: number;
  layerHist: Readonly<Record<string, number>>;
  layerBounds: ReadonlyMap<string, BBox>;
  layerContentHashes: ReadonlyMap<string, Uint8Array>;
  tightBbox: BBox | null;
  liveCount: number;
  tombstoneCount: number;
  dirtyLsn: number;
  oversizedCount: number;
  hasEmptyRows: boolean;
  contentHash: string;
  liveContentHash: string;
  oversizedContentHash?: string;
  bytes: number;
}

export interface ChunkManifestEntry {
  readonly contentHash: string;
  readonly liveCount: number;
  readonly bytes: number;
  readonly tightBbox: BBox | null;
  readonly layerBounds: Readonly<Record<string, BBox>>;
}

export interface ChunkManifest {
  readonly targetId: Stroke['targetId'];
  readonly committedRev: number;
  readonly totalStrokes: number;
  readonly layerCounts: Readonly<Record<string, number>>;
  readonly chunks: Readonly<Record<string, ChunkManifestEntry>>;
  readonly oversizedDigest: string;
}

export interface PinnedChunkManifest {
  readonly manifest: ChunkManifest;
  release(): Promise<void>;
}

interface ChunkCatalog {
  headers: ReadonlyMap<string, ChunkHeader>;
  oversizedIndex: OversizedIndex;
  oversizedHomes: ReadonlySet<string>;
}

interface ChunkIterationOptions {
  pin?: PinnedChunkManifest;
  keys?: Iterable<string>;
}

interface ChunkBatchOptions extends ChunkIterationOptions {
  bounds?: BBox;
  layerIds?: readonly string[];
  evict?: boolean;
}

export interface ChunkBatch {
  chunkKey: string;
  contentHash: string;
  strokes: Stroke[];
}

export interface ChunkBlob {
  chunkKey: string;
  contentHash: string;
  bytes: Uint8Array;
}

export interface ChunkTileChange {
  readonly layerId: string;
  readonly bounds: BBox;
}

interface Location { key: string; row: number; deleted: boolean }
interface ChunkRows { live: Map<string, Stroke>; tombstones: Map<string, ChunkTombstone> }
interface ChunkVersion { key: string; lsn: number }
interface PreparedChunk {
  header: ChunkHeader;
  liveIds: string[];
  tombstoneIds: string[];
  oversized: OversizedEntry[];
}
interface Change { before?: Stroke; after?: Stroke; tombstone?: ChunkTombstone }
interface ChunkQuery<R> {
  keys: Iterable<string>;
  visit: (key: string, chunk: ChunkSnapshot) => void;
  result: () => R;
}

type ReadResult<A, R> = A extends ChunkStorageAdapter ? Promise<R> : R;
type EngineRead<O extends ChunkStoreEngineOptions, R> = 'adapter' extends keyof O ? ReadResult<O['adapter'], R> : R;

/** A board catalog with independently loadable chunks and a bounded resident buffer cache. */
export class ChunkStoreEngine<O extends ChunkStoreEngineOptions = Pick<ChunkStoreEngineOptions, 'targetId'>> {
  readonly targetId: Stroke['targetId'];
  readonly oversizedIndex = new OversizedIndex();
  readonly dirShards = new Map<string, readonly string[]>();
  readonly headers = new Map<string, ChunkHeader>();
  readonly undoManager: ChunkUndoManager;
  readonly residency: NonNullable<ChunkStoreEngineOptions['residency']>;

  private readonly adapter?: ChunkStorageAdapter;
  private readonly shardId: number;
  private readonly maxResidentChunks: number;
  private readonly maxResidentBytes: number;
  private readonly locations = new Map<string, Location>();
  private readonly oversizedHomes = new Set<string>();
  private readonly resident = new Map<string, ChunkSnapshot>();
  private readonly pinnedChunks = new Map<string, number>();
  private readonly tileChangeListeners = new Set<(changes: readonly ChunkTileChange[]) => void>();
  private readonly chunkChangeListeners = new Set<(keys: readonly string[]) => void>();
  private readonly residencyListeners = new Set<(incomingBytes: number) => boolean>();
  private readonly retainedCatalogs = new Map<PinnedChunkManifest, ChunkCatalog>();
  private readonly obsoleteVersions = new Map<string, ChunkVersion>();
  private readonly tombstoneShards = new Map<string, readonly string[]>();
  // Synchronous backing for standalone Phase 1A callers. Adapter-backed engines
  // do not retain backing bytes once a chunk leaves the resident cache.
  private readonly memoryStorage = new Map<string, Uint8Array>();
  private lsn = 0;
  private liveStrokes = 0;
  private residentBytes = 0;
  private evictionEpoch = 0;
  private tail = Promise.resolve();

  constructor(options: O) {
    this.targetId = options.targetId;
    this.adapter = options.adapter;
    this.shardId = options.shardId ?? 0;
    this.maxResidentChunks = options.maxResidentChunks ?? DEFAULT_RESIDENT_CHUNKS;
    if (!Number.isSafeInteger(this.maxResidentChunks) || this.maxResidentChunks < 0) throw new RangeError('Invalid resident chunk cap');
    this.residency = options.residency ?? 'main';
    const byteCap = this.residency === 'worker' ? WORKER_CHUNK_GEOMETRY_MAX_BYTES : MAIN_CHUNK_GEOMETRY_MAX_BYTES;
    const requestedBytes = options.maxResidentBytes ?? byteCap;
    if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 0) throw new RangeError('Invalid resident chunk byte cap');
    this.maxResidentBytes = Math.min(requestedBytes, byteCap);
    this.undoManager = new ChunkUndoManager(options.undoByteCap);
  }

  get residentChunkCount(): number { return this.resident.size; }
  get residentChunkBytes(): number { return this.residentBytes; }
  get currentLsn(): number { return this.lsn; }
  get strokeCount(): number { return this.liveStrokes; }

  getTotalLiveStrokeCount(): number { return this.liveStrokes; }

  getChunkManifest(): ChunkManifest {
    const chunks: Record<string, ChunkManifestEntry> = Object.create(null);
    for (const [key, header] of this.headers) {
      chunks[key] = {
        contentHash: header.contentHash, liveCount: header.liveCount, bytes: header.bytes,
        tightBbox: header.tightBbox && { ...header.tightBbox },
        layerBounds: Object.fromEntries([...header.layerBounds].map(([layer, box]) => [layer, { ...box }])),
      };
    }
    return { targetId: this.targetId, committedRev: this.lsn, chunks, ...catalogTotals(this.headers) };
  }

  /** Keep a catalog and its immutable disk versions readable while newer edits commit. */
  pinChunkManifest(): Promise<PinnedChunkManifest> {
    return this.serial(async () => {
      const pin: PinnedChunkManifest = {
        manifest: this.getChunkManifest(),
        release: () => this.serial(async () => {
          if (!this.retainedCatalogs.delete(pin)) return;
          const versions = [...this.obsoleteVersions.values()];
          this.obsoleteVersions.clear();
          await this.removeObsoleteVersions(versions);
        }),
      };
      this.retainedCatalogs.set(pin, {
        headers: new Map(this.headers), oversizedHomes: new Set(this.oversizedHomes),
        oversizedIndex: this.oversizedIndex.snapshot(),
      });
      return pin;
    });
  }

  async *iterateChunkBlobs(options: ChunkIterationOptions = {}): AsyncGenerator<ChunkBlob> {
    const pin = options.pin ?? await this.pinChunkManifest();
    try {
      const { headers } = this.retainedCatalog(pin);
      for (const chunkKey of options.keys ? new Set(options.keys) : headers.keys()) {
        const header = headers.get(chunkKey);
        if (!header) continue;
        const bytes = await this.readChunkVersion({ key: chunkKey, lsn: header.dirtyLsn });
        yield { chunkKey, contentHash: header.contentHash, bytes };
      }
    } finally {
      if (!options.pin) await pin.release();
    }
  }

  /** Batch iteration never grows the resident cache unless explicitly requested. */
  async *iterateChunkBatches(options: ChunkBatchOptions = {}): AsyncGenerator<ChunkBatch> {
    const pin = options.pin ?? (options.keys ? undefined : await this.pinChunkManifest());
    try {
      const catalog = pin && this.retainedCatalog(pin);
      const { bounds, layerIds } = options;
      const keys = options.keys ? new Set(options.keys) : bounds
        ? this.candidateKeys(bounds, layerIds, undefined, catalog) : catalog?.headers.keys() ?? [];
      for (const chunkKey of keys) {
        const read = async () => {
          const header = (catalog?.headers ?? this.headers).get(chunkKey);
          if (!header?.liveCount || (layerIds && !layerIds.some((layer) => header.layerHist[layer]))) return undefined;
          const isCurrent = this.headers.get(chunkKey) === header;
          const cached = isCurrent ? this.resident.get(chunkKey) : undefined;
          const snapshot = cached ?? (options.evict === false && isCurrent
            ? await this.load(chunkKey)
            : readChunkSnapshot(await this.readChunkVersion({ key: chunkKey, lsn: header.dirtyLsn })));
          if (!snapshot) return undefined;
          const strokes = bounds ? queryChunkRect(snapshot.live, bounds, layerIds) : chunkRows(snapshot, layerIds);
          return { chunkKey, contentHash: header.liveContentHash, strokes };
        };
        const batch = catalog && options.evict !== false ? await read() : await this.serial(read);
        if (batch) yield batch;
      }
    } finally {
      if (!options.pin) await pin?.release();
    }
  }

  /** Stage differing chunk blobs one by one before publishing the replacement catalog. */
  restoreChunkManifest(expectedRev: number, manifest: ChunkManifest,
    readBlob: (hash: string) => Promise<Uint8Array | undefined>): Promise<void> {
    return this.serial(async () => {
      if (manifest.targetId !== this.targetId) throw new Error('Chunk snapshot target does not match engine target');
      if (this.lsn !== expectedRev) throw new Error('Chunk target changed before snapshot restore');
      const pending = new Map<string, PreparedChunk | undefined>();
      for (const key of this.headers.keys()) {
        if (!Object.hasOwn(manifest.chunks, key)) pending.set(key, undefined);
      }
      const nextLsn = this.lsn + 1;
      const staged: string[] = [];
      try {
        for (const [key, entry] of Object.entries(manifest.chunks)) {
          const current = this.headers.get(key);
          if (current?.contentHash === entry.contentHash) {
            assertChunkManifestEntry(current, entry);
            continue;
          }
          const bytes = await readBlob(entry.contentHash);
          if (!bytes || bytes.byteLength !== entry.bytes) throw new Error(`Missing or invalid chunk blob ${key}`);
          const snapshot = readChunkSnapshot(bytes);
          const { cx, cy } = snapshot.live.header;
          const dead = snapshot.tombstones?.chunk;
          if (`${cx},${cy}` !== key || (dead && (dead.header.cx !== cx || dead.header.cy !== cy))) {
            throw new Error(`Chunk blob has incorrect home ${key}`);
          }
          const live = chunkRows(snapshot);
          const tombstoneIds: string[] = [];
          if (dead) {
            for (let row = 0; row < dead.header.rowCount; row++) {
              const { stroke } = readFchkRow(dead, row);
              if (stroke.targetId !== this.targetId) throw new Error('Tombstone target does not match engine target');
              tombstoneIds.push(stroke.id);
            }
          }
          if (live.some((stroke) => stroke.targetId !== this.targetId || homeKey(stroke) !== key)) {
            throw new Error(`Chunk stroke has incorrect target or home ${key}`);
          }
          const layerHashes = getFchkLayerContentHashes(snapshot.live);
          const prepared = prepareChunk(key, live, tombstoneIds, snapshot, bytes.byteLength, nextLsn, layerHashes);
          assertChunkManifestEntry(prepared.header, entry);
          await this.stageChunk(key, nextLsn, rebaseChunkSnapshot(bytes, nextLsn), staged);
          pending.set(key, prepared);
        }
        this.validateRestore(pending, manifest);
      } catch (error) {
        await this.removeObsolete(staged);
        throw error;
      }
      if (!pending.size) return;
      const changes: ChunkTileChange[] = [];
      for (const [key, prepared] of pending) {
        for (const header of [this.headers.get(key), prepared?.header]) {
          for (const [layerId, bounds] of header?.layerBounds ?? []) changes.push({ layerId, bounds: { ...bounds } });
        }
      }
      this.undoManager.clear();
      await this.publishCatalog(pending, nextLsn, changes);
    });
  }

  private validateRestore(pending: ReadonlyMap<string, PreparedChunk | undefined>, manifest: ChunkManifest): void {
    const projected = new Map(this.headers);
    const restoredIds = new Set<string>();
    for (const [key, prepared] of pending) {
      if (!prepared) {
        projected.delete(key);
        continue;
      }
      projected.set(key, prepared.header);
      for (const ids of [prepared.liveIds, prepared.tombstoneIds]) {
        for (const id of ids) {
          const current = this.locations.get(id);
          if (restoredIds.has(id) || (current && !pending.has(current.key))) throw new Error(`Duplicate snapshot stroke ${id}`);
          restoredIds.add(id);
        }
      }
    }
    const { totalStrokes, layerCounts, oversizedDigest } = catalogTotals(projected);
    if (totalStrokes !== manifest.totalStrokes || oversizedDigest !== manifest.oversizedDigest
      || Object.keys(layerCounts).length !== Object.keys(manifest.layerCounts).length
      || Object.entries(layerCounts).some(([layer, count]) => manifest.layerCounts[layer] !== count)) {
      throw new Error('Chunk snapshot manifest does not match stored content');
    }
  }

  subscribeTileChanges(listener: (changes: readonly ChunkTileChange[]) => void): () => void {
    this.tileChangeListeners.add(listener);
    return () => { this.tileChangeListeners.delete(listener); };
  }

  subscribeChunkChanges(listener: (keys: readonly string[]) => void): () => void {
    this.chunkChangeListeners.add(listener);
    return () => { this.chunkChangeListeners.delete(listener); };
  }

  subscribeChunkResidency(listener: (incomingBytes: number) => boolean): () => void {
    this.residencyListeners.add(listener);
    return () => { this.residencyListeners.delete(listener); };
  }

  evictResidentBytes(targetReductionBytes: number, deadlineMs = Infinity): number {
    this.evictionEpoch += 1;
    return this.trimResident(targetReductionBytes, this.maxResidentChunks, deadlineMs);
  }

  evictChunk(key: string): void {
    this.evictionEpoch += 1;
    if (!this.pinnedChunks.has(key)) this.removeResident(key);
  }

  evictAllResident(): void {
    this.evictResidentBytes(Infinity);
  }

  evictAllBuffers(): void { this.evictAllResident(); }

  hasStroke(id: string): boolean {
    return this.locations.get(id)?.deleted === false;
  }

  createStroke(stroke: Stroke): Promise<void> { return this.createStrokes([stroke]); }
  createStrokes(strokes: readonly Stroke[]): Promise<void> { return this.edit([], strokes, true); }

  deleteStroke(id: string): Promise<void> { return this.deleteStrokes([id]); }
  deleteStrokes(ids: readonly string[]): Promise<void> { return this.edit(ids, [], false); }

  editStrokes(removedIds: readonly string[], upsert: readonly Stroke[]): Promise<void> {
    return this.edit(removedIds, upsert, false);
  }

  mutateStroke(id: string, patch: Partial<Stroke>): Promise<void> { return this.mutateStrokes([{ id, patch }]); }

  mutateStrokes(updates: readonly { id: string; patch: Partial<Stroke> }[], options?: { recordHistory?: boolean }): Promise<void> {
    return this.serial(async () => {
      const originals = new Map<string, Stroke>();
      const results = new Map<string, Stroke>();
      for (const { id, patch } of updates) {
        const current = results.get(id) ?? await this.requireStroke(id);
        if (!originals.has(id)) originals.set(id, current);
        const points = materializeStrokePoints(patch.points ?? current.points);
        const updated = copyStroke({ ...current, ...patch, points, id, targetId: this.targetId });
        results.set(id, withChunkStrokeBounds(updated));
      }
      const changes: Change[] = [];
      const deltas: ChunkStrokeDelta[] = [];
      for (const [id, before] of originals) {
        const after = results.get(id)!;
        const delta = strokeDelta(before, after);
        if (!Object.keys(delta.after).length) continue;
        changes.push({ before, after });
        deltas.push(delta);
      }
      await this.commit(changes);
      if (deltas.length && options?.recordHistory !== false) this.undoManager.record({ kind: 'mutate', changes: deltas });
    });
  }

  applyChunkTransform(ids: readonly string[] | ChunkAwareSelection, transform: ChunkTransform): Promise<void> {
    return this.chunkTransform(ids, transform);
  }

  chunkTransform(selection: readonly string[] | ChunkAwareSelection, transform: ChunkTransform): Promise<void> {
    const operation = structuredClone(transform);
    if ('matrix' in operation) operation.updatedAt ??= Date.now();
    return this.serial(async () => {
      const ids = typeof selection[0] === 'object'
        ? this.selectionStrokeIds(selection as ChunkAwareSelection)
        : [...new Set(selection as readonly string[])];
      if (!ids.length) return;
      const inverse = invertChunkTransform(operation);
      const changes: Change[] = [];
      const corrections: ChunkTransformCorrection[] = [];
      for (const id of ids) {
        const before = await this.requireStroke(id);
        const after = transformChunkStroke(before, operation);
        const correction = transformCorrection(before, transformChunkStroke(after, inverse));
        if (correction) corrections.push(correction);
        changes.push({ before, after });
      }
      await this.commit(changes);
      this.undoManager.record({ kind: 'chunkTransform', ids, transform: operation, corrections });
    });
  }

  undo(): Promise<boolean> {
    return this.serial(() => this.undoManager.undo((command, direction) => this.replay(command, direction)));
  }

  redo(): Promise<boolean> {
    return this.serial(() => this.undoManager.redo((command, direction) => this.replay(command, direction)));
  }

  /** Permanently removes deleted rows whose undo horizon has expired. */
  purgeTombstones(cutoffMs: number): Promise<number> {
    return this.serial(async () => {
      const expired = new Set<string>();
      const updates = new Map<string, ChunkRows>();
      for (const [key, header] of this.headers) {
        if (!header.tombstoneCount) continue;
        const rows = await this.loadRows(key);
        for (const [id, tombstone] of rows.tombstones) {
          if (!(tombstone.deletedAt <= cutoffMs)) continue;
          expired.add(id);
          rows.tombstones.delete(id);
          updates.set(key, rows);
        }
      }
      await this.publish(updates);
      if (expired.size) this.undoManager.forgetStrokeIds(expired);
      return expired.size;
    });
  }

  hitTestPoint(x: number, y: number, radius = 0, layerIds?: readonly string[]): EngineRead<O, Stroke[]> {
    return this.hitTestSegment(x, y, x, y, radius, layerIds);
  }

  hitTestSegment(x0: number, y0: number, x1: number, y1: number, radius = 0, layerIds?: readonly string[]): EngineRead<O, Stroke[]> {
    const bbox = {
      minX: Math.min(x0, x1) - radius, minY: Math.min(y0, y1) - radius,
      maxX: Math.max(x0, x1) + radius, maxY: Math.max(y0, y1) + radius,
    };
    return this.spatialRead(bbox, layerIds,
      (box) => segmentMayHitBbox(x0, y0, x1, y1, radius, box),
      ({ live }) => hitTestChunkSegment(live, x0, y0, x1, y1, radius, layerIds));
  }

  queryRect(bbox: BBox, layerIds?: readonly string[]): EngineRead<O, Stroke[]> {
    return this.spatialRead(bbox, layerIds, () => true, ({ live }) => queryChunkRect(live, bbox, layerIds));
  }

  queryTileDrawList(bbox: BBox, layerIds?: readonly string[]): EngineRead<O, Stroke[]> {
    return this.queryRect(bbox, layerIds);
  }

  getTileDependencies(bbox: BBox, layerId: string): BaseTileDependencies {
    const oversizedKeys = new Set<string>();
    const keys = this.candidateKeys(bbox, [layerId], oversizedKeys);
    const chunkContentHashes: Uint8Array[] = [];
    const oversizedFragmentHashes: Uint8Array[] = [];
    for (const key of keys) {
      const hash = this.headers.get(key)?.layerContentHashes.get(layerId);
      if (!hash) continue;
      (oversizedKeys.has(key) ? oversizedFragmentHashes : chunkContentHashes).push(hash);
    }
    return { chunkContentHashes, oversizedFragmentHashes };
  }

  /** Keep both sides of the transform resident until old and new tile coverage is acknowledged. */
  pinSelectionChunks(oldStrokes: readonly Stroke[], newStrokes: readonly Stroke[]): () => void {
    const keys = new Set<string>();
    for (const stroke of [...oldStrokes, ...newStrokes]) {
      keys.add(homeKey(stroke));
      for (const key of this.candidateKeys(stroke.bbox, [stroke.layerId])) keys.add(key);
    }
    for (const key of keys) this.pinnedChunks.set(key, (this.pinnedChunks.get(key) ?? 0) + 1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      for (const key of keys) {
        const count = this.pinnedChunks.get(key) ?? 0;
        if (count <= 1) this.pinnedChunks.delete(key);
        else this.pinnedChunks.set(key, count - 1);
      }
    };
  }

  queryLassoPolygon(polygon: readonly Point[], bbox: BBox, layerIds?: readonly string[]): EngineRead<O, ChunkAwareSelection> {
    return this.read(() => {
      const prepared = preparePolygon(polygon, bbox);
      const matches: ChunkAwareSelection = [];
      const keys: string[] = [];
      if (polygon.length >= 3) {
        for (const key of this.candidateKeys(bbox, layerIds)) {
          const header = this.headers.get(key)!;
          if (!header.tightBbox) continue;
          const allLayers = !layerIds || Object.keys(header.layerHist).every((layer) => layerIds.includes(layer));
          if (allLayers && !header.hasEmptyRows && contains(bbox, header.tightBbox) && polygonEnclosesBbox(polygon, header.tightBbox, prepared)) {
            matches.push({ chunkKey: key, allRows: true });
          } else if (polygonMayHitBbox(polygon, header.tightBbox, prepared)) {
            keys.push(key);
          }
        }
      }
      return {
        keys,
        visit(key, { live }) {
          const strokeIds = queryChunkLasso(live, polygon, bbox, layerIds, prepared);
          if (strokeIds.length) matches.push({ chunkKey: key, strokeIds });
        },
        result: () => matches,
      };
    });
  }

  selectionStrokeIds(selection: ChunkAwareSelection): string[] {
    const ids = new Set<string>();
    for (const { chunkKey, allRows, strokeIds } of selection) {
      if (allRows) {
        for (const id of this.dirShards.get(chunkKey) ?? []) ids.add(id);
      } else {
        for (const id of strokeIds ?? []) {
          const location = this.locations.get(id);
          if (location?.key === chunkKey && !location.deleted) ids.add(id);
        }
      }
    }
    return [...ids];
  }

  resolveSelection(selection: ChunkAwareSelection): EngineRead<O, Stroke[]> {
    return this.read(() => {
      const rowsByKey = new Map<string, number[]>();
      for (const id of this.selectionStrokeIds(selection)) {
        const { key, row } = this.locations.get(id)!;
        const rows = rowsByKey.get(key) ?? [];
        rows.push(row);
        rowsByKey.set(key, rows);
      }
      const selected: Stroke[] = [];
      return {
        keys: rowsByKey.keys(),
        visit(key, { live }) {
          for (const row of rowsByKey.get(key)!) selected.push(decodeFchkRow(live, row));
        },
        result: () => selected.sort(orderStrokes),
      };
    });
  }

  getStroke(id: string): EngineRead<O, Stroke | undefined> {
    return this.read(() => {
      const location = this.locations.get(id);
      let stroke: Stroke | undefined;
      return {
        keys: location && !location.deleted ? [location.key] : [],
        visit(_, { live }) { stroke = decodeFchkRow(live, location!.row); },
        result: () => stroke,
      };
    });
  }

  /** Explicit full export. Interactive reads use the spatial or ID directory. */
  getAllStrokes(): EngineRead<O, Stroke[]> {
    return this.read(() => {
      const strokes: Stroke[] = [];
      return {
        keys: this.dirShards.keys(),
        visit(_, { live }) {
          for (let row = 0; row < live.header.rowCount; row++) strokes.push(decodeFchkRow(live, row));
        },
        result: () => strokes,
      };
    });
  }

  private edit(removedIds: readonly string[], upsert: readonly Stroke[], onlyCreate: boolean): Promise<void> {
    return this.serial(async () => {
      const changes: Change[] = [];
      const created: string[] = [];
      const deleted: string[] = [];
      const deltas: ChunkStrokeDelta[] = [];
      const recreated: Array<{ before: Stroke; after: Stroke; deletedAt: number }> = [];
      const touched = new Set<string>();
      for (const stroke of upsert) {
        if (stroke.targetId !== this.targetId) throw new Error('Stroke target does not match engine target');
        if (touched.has(stroke.id) || (onlyCreate && this.hasStroke(stroke.id))) throw new Error(`Stroke already exists: ${stroke.id}`);
        touched.add(stroke.id);
        const before = await this.findStroke(stroke.id);
        const after = withChunkStrokeBounds(copyStroke(stroke));
        if (before) {
          const delta = strokeDelta(before, after);
          if (!Object.keys(delta.after).length) continue;
          deltas.push(delta);
        } else {
          const tombstone = await this.findTombstone(stroke.id);
          if (tombstone) recreated.push({ before: tombstone.stroke, after, deletedAt: tombstone.deletedAt });
          else created.push(stroke.id);
        }
        changes.push({ before, after });
      }
      for (const id of removedIds) {
        if (touched.has(id)) continue;
        touched.add(id);
        const before = await this.findStroke(id);
        if (!before) continue;
        changes.push({ before });
        deleted.push(id);
      }
      if (!changes.length) return;
      await this.commit(changes);
      if (created.length === changes.length) this.undoManager.record({ kind: 'create', ids: created });
      else if (deleted.length === changes.length) this.undoManager.record({ kind: 'delete', ids: deleted });
      else if (deltas.length === changes.length) this.undoManager.record({ kind: 'mutate', changes: deltas });
      else this.undoManager.record({ kind: 'edit', created, deleted, changes: deltas, recreated });
    });
  }

  private async replay(command: ChunkUndoCommand, direction: ChunkHistoryDirection): Promise<void> {
    const undoing = direction === 'undo';
    const changes: Change[] = [];
    const setDeleted = async (ids: readonly string[], deleted: boolean) => {
      for (const id of ids) {
        if (deleted) changes.push({ before: await this.requireStroke(id) });
        else {
          const tombstone = await this.findTombstone(id);
          if (!tombstone) throw new Error(`Missing tombstone ${id}`);
          changes.push({ after: tombstone.stroke });
        }
      }
    };
    if (command.kind === 'chunkTransform') {
      const transform = undoing ? invertChunkTransform(command.transform) : command.transform;
      const corrections = new Map(undoing ? command.corrections?.map((correction) => [correction.id, correction]) : undefined);
      for (const id of command.ids) {
        const before = await this.requireStroke(id);
        const after = transformChunkStroke(before, transform);
        const correction = corrections.get(id);
        changes.push({ before, after: correction ? correctInversion(after, correction) : after });
      }
    } else if (command.kind === 'create' || command.kind === 'delete') {
      await setDeleted(command.ids, (command.kind === 'create') === undoing);
    } else if ('changes' in command) {
      for (const delta of command.changes) {
        const before = await this.requireStroke(delta.id);
        changes.push({ before, after: { ...before, ...(undoing ? delta.before : delta.after) } });
      }
      if (command.kind === 'edit') {
        await setDeleted(command.created, undoing);
        await setDeleted(command.deleted, !undoing);
        for (const item of command.recreated ?? []) {
          changes.push(undoing
            ? { before: await this.requireStroke(item.after.id), tombstone: { stroke: item.before, deletedAt: item.deletedAt } }
            : { after: item.after });
        }
      }
    }
    await this.commit(changes);
  }

  private async commit(changes: Change[]): Promise<void> {
    const updates = new Map<string, ChunkRows>();
    const getRows = async (key: string) => {
      let rows = updates.get(key);
      if (!rows) {
        rows = await this.loadRows(key);
        updates.set(key, rows);
      }
      return rows;
    };
    const deletedAt = Date.now();
    for (const { before, after, tombstone } of changes) {
      const stroke = before ?? after;
      if (!stroke) continue;
      const oldLocation = this.locations.get(stroke.id);
      if (oldLocation) {
        const rows = await getRows(oldLocation.key);
        if (oldLocation.deleted) rows.tombstones.delete(stroke.id);
        else rows.live.delete(stroke.id);
      }
      if (after) {
        const rows = await getRows(homeKey(after));
        rows.live.set(after.id, after);
      } else if (before) {
        const deleted = tombstone ?? { stroke: before, deletedAt };
        const rows = await getRows(homeKey(deleted.stroke));
        rows.tombstones.set(before.id, deleted);
      }
    }
    await this.publish(updates, changes.flatMap(({ before, after }): ChunkTileChange[] => {
      if (!before) return after ? [{ layerId: after.layerId, bounds: { ...after.bbox } }] : [];
      if (!after) return [{ layerId: before.layerId, bounds: { ...before.bbox } }];
      if (before.layerId === after.layerId && intersects(before.bbox, after.bbox)) {
        return [{ layerId: before.layerId, bounds: union(before.bbox, after.bbox) }];
      }
      return [{ layerId: before.layerId, bounds: { ...before.bbox } }, { layerId: after.layerId, bounds: { ...after.bbox } }];
    }));
  }

  private async publish(updates: Map<string, ChunkRows>, changes: readonly ChunkTileChange[] = []): Promise<void> {
    if (!updates.size) return;
    const nextLsn = this.lsn + 1;
    const evictionEpoch = this.evictionEpoch;
    const pending = new Map<string, PreparedChunk | undefined>();
    const cache = new Map<string, ChunkSnapshot>();

    // Write replacement versions first. Readers continue using the previous
    // directory if any write fails, including during a cross-cell migration.
    const staged: string[] = [];
    try {
      for (const [key, { live, tombstones }] of updates) {
        if (!live.size && !tombstones.size) {
          pending.set(key, undefined);
          continue;
        }
        const [cx, cy] = key.split(',').map(Number);
        const strokes = [...live.values()];
        const { snapshot, bytes } = writeChunkSnapshot(strokes, [...tombstones.values()], {
          cx, cy, shardId: this.shardId, lsn: nextLsn, hashLayers: true, preferV2Points: true,
        });
        pending.set(key, prepareChunk(key, strokes, [...tombstones.keys()], snapshot, bytes.byteLength, nextLsn,
          snapshot.live.layerContentHashes!));
        await this.stageChunk(key, nextLsn, bytes, staged);
        cache.set(key, snapshot);
      }
    } catch (error) {
      await this.removeObsolete(staged);
      throw error;
    }
    await this.publishCatalog(pending, nextLsn, changes, cache, evictionEpoch);
  }

  private async publishCatalog(pending: ReadonlyMap<string, PreparedChunk | undefined>, nextLsn: number,
    changes: readonly ChunkTileChange[], cache?: ReadonlyMap<string, ChunkSnapshot>, evictionEpoch?: number): Promise<void> {
    const obsolete: ChunkVersion[] = [];
    const oversized = new Map<string, OversizedEntry[]>();
    // Remove old row locators for every affected home before installing new
    // ones, since an ID may move between two of the affected homes.
    for (const [key, next] of pending) {
      const current = this.headers.get(key);
      if (current) obsolete.push({ key, lsn: current.dirtyLsn });
      if (next?.oversized.length || current?.oversizedCount) oversized.set(key, next?.oversized ?? []);
      for (const id of this.dirShards.get(key) ?? []) this.locations.delete(id);
      for (const id of this.tombstoneShards.get(key) ?? []) this.locations.delete(id);
    }
    if (oversized.size) this.oversizedIndex.replaceChunks(oversized);
    this.lsn = nextLsn;
    for (const [key, next] of pending) {
      this.liveStrokes += (next?.header.liveCount ?? 0) - (this.headers.get(key)?.liveCount ?? 0);
      this.removeResident(key);
      if (!next) {
        this.headers.delete(key);
        this.dirShards.delete(key);
        this.tombstoneShards.delete(key);
        this.oversizedHomes.delete(key);
        continue;
      }
      const { liveIds, tombstoneIds, header } = next;
      liveIds.forEach((id, row) => { this.locations.set(id, { key, row, deleted: false }); });
      tombstoneIds.forEach((id, row) => { this.locations.set(id, { key, row, deleted: true }); });
      this.headers.set(key, header);
      this.dirShards.set(key, liveIds);
      if (tombstoneIds.length) this.tombstoneShards.set(key, tombstoneIds);
      else this.tombstoneShards.delete(key);
      const snapshot = cache?.get(key);
      if (snapshot && (this.evictionEpoch === evictionEpoch || this.pinnedChunks.has(key))) this.cache(key, snapshot);
      if (header.oversizedCount) this.oversizedHomes.add(key);
      else this.oversizedHomes.delete(key);
    }
    if (!this.oversizedHomes.size) this.oversizedIndex.replace([]);
    for (const listener of this.tileChangeListeners) {
      try { listener(changes); }
      catch (error) { console.error('Chunk tile change listener failed', error); }
    }
    if (this.chunkChangeListeners.size) {
      const keys = [...pending.keys()];
      for (const listener of this.chunkChangeListeners) {
        try { listener(keys); }
        catch (error) { console.error('Chunk change listener failed', error); }
      }
    }
    await this.removeObsoleteVersions(obsolete);
  }

  private async stageChunk(key: string, lsn: number, bytes: Uint8Array, staged: string[]): Promise<void> {
    const storageKey = this.storageKey(key, lsn);
    staged.push(storageKey);
    if (this.adapter) await this.adapter.writeAtomic(storageKey, bytes);
    else this.memoryStorage.set(storageKey, bytes);
  }

  private async removeObsoleteVersions(versions: Iterable<ChunkVersion>): Promise<void> {
    const removable: string[] = [];
    const retained = [...this.retainedCatalogs.values()];
    for (const version of versions) {
      const { key, lsn } = version;
      const storageKey = this.storageKey(key, lsn);
      if (retained.some((catalog) => catalog.headers.get(key)?.dirtyLsn === lsn)) {
        this.obsoleteVersions.set(storageKey, version);
      } else removable.push(storageKey);
    }
    await this.removeObsolete(removable);
  }

  private async removeObsolete(keys: string[]): Promise<void> {
    for (const key of keys) {
      if (!this.adapter) this.memoryStorage.delete(key);
      else {
        try { await this.adapter.remove(key); }
        catch { /* A version outside the published directory is unreachable. */ }
      }
    }
  }

  private spatialRead(bbox: BBox, layerIds: readonly string[] | undefined, mayHit: (bbox: BBox) => boolean,
    query: (chunk: ChunkSnapshot) => Stroke[]): EngineRead<O, Stroke[]> {
    return this.read(() => {
      const keys = [...this.candidateKeys(bbox, layerIds)].filter((key) => mayHit(this.headers.get(key)!.tightBbox!));
      const hits: Stroke[] = [];
      return {
        keys,
        visit(_, chunk) { for (const stroke of query(chunk)) hits.push(stroke); },
        result: () => hits.sort(orderStrokes),
      };
    });
  }

  private candidateKeys(bbox: BBox, layerIds?: readonly string[], oversizedKeys?: Set<string>,
    { headers, oversizedIndex, oversizedHomes }: ChunkCatalog = this.catalog()): Set<string> {
    const keys = new Set<string>();
    if (![bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].every(Number.isFinite)
      || bbox.minX > bbox.maxX || bbox.minY > bbox.maxY || layerIds?.length === 0) return keys;
    const add = (key: string, header = headers.get(key), oversized = false) => {
      if (header?.tightBbox && intersects(header.tightBbox, bbox)
        && (!layerIds || layerIds.some((layer) => {
          const bounds = header.layerBounds.get(layer);
          return bounds && intersects(bounds, bbox);
        }))) {
        if (oversized && !keys.has(key)) oversizedKeys?.add(key);
        keys.add(key);
      }
    };
    const minX = Math.max(-0x80000000, Math.ceil((bbox.minX - HALO) / CELL) - 1);
    const minY = Math.max(-0x80000000, Math.ceil((bbox.minY - HALO) / CELL) - 1);
    const maxX = Math.min(0x7fffffff, Math.floor((bbox.maxX + HALO) / CELL));
    const maxY = Math.min(0x7fffffff, Math.floor((bbox.maxY + HALO) / CELL));
    if (minX <= maxX && minY <= maxY) {
      if ((maxX - minX + 1) * (maxY - minY + 1) <= headers.size) {
        for (let cx = minX; cx <= maxX; cx++) {
          for (let cy = minY; cy <= maxY; cy++) add(`${cx},${cy}`);
        }
      } else {
        for (const [key, header] of headers) {
          if (minX <= header.cx && header.cx <= maxX && minY <= header.cy && header.cy <= maxY) add(key, header);
        }
      }
    }
    const overflowLayers = new Set<string>();
    for (const item of oversizedIndex.query(bbox)) {
      if (layerIds && item.layerId !== '*' && !layerIds.includes(item.layerId)) continue;
      if (item.chunkKey !== '*') add(item.chunkKey, undefined, true);
      else overflowLayers.add(item.layerId);
    }
    if (overflowLayers.size) {
      for (const key of oversizedHomes) {
        const header = headers.get(key)!;
        if (overflowLayers.has('*') || Object.keys(header.layerHist).some((layer) => overflowLayers.has(layer))) add(key, header, true);
      }
    }
    return keys;
  }

  private catalog(): ChunkCatalog {
    return { headers: this.headers, oversizedIndex: this.oversizedIndex, oversizedHomes: this.oversizedHomes };
  }

  private retainedCatalog(pin: PinnedChunkManifest): ChunkCatalog {
    const catalog = this.retainedCatalogs.get(pin);
    if (!catalog) throw new Error('Chunk manifest pin is no longer active on this engine');
    return catalog;
  }

  private read<R>(createQuery: () => ChunkQuery<R>): EngineRead<O, R> {
    if (this.adapter) {
      return this.serial(async () => {
        const { keys, visit, result } = createQuery();
        for (const key of keys) {
          const chunk = await this.load(key);
          if (chunk) visit(key, chunk);
        }
        return result();
      }) as EngineRead<O, R>;
    }
    const { keys, visit, result } = createQuery();
    for (const key of keys) {
      const chunk = this.loadMemory(key);
      if (chunk) visit(key, chunk);
    }
    return result() as EngineRead<O, R>;
  }

  private serial<R>(run: () => Promise<R>): Promise<R> {
    const result = this.tail.then(run);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async requireStroke(id: string): Promise<Stroke> {
    const stroke = await this.findStroke(id);
    if (!stroke) throw new Error(`Missing stroke ${id}`);
    return stroke;
  }

  private async findStroke(id: string): Promise<Stroke | undefined> {
    const location = this.locations.get(id);
    if (!location || location.deleted) return undefined;
    const chunk = await this.load(location.key);
    if (!chunk) throw new Error(`Missing chunk ${location.key}`);
    return decodeFchkRow(chunk.live, location.row);
  }

  private async findTombstone(id: string): Promise<ChunkTombstone | undefined> {
    const location = this.locations.get(id);
    if (!location?.deleted) return undefined;
    const dead = (await this.load(location.key))?.tombstones;
    if (!dead) throw new Error(`Missing tombstone ${id}`);
    return { stroke: decodeFchkRow(dead.chunk, location.row), deletedAt: dead.deletedAt[location.row] };
  }

  private async loadRows(key: string): Promise<ChunkRows> {
    const chunk = await this.load(key);
    const live = new Map<string, Stroke>();
    const tombstones = new Map<string, ChunkTombstone>();
    if (chunk) {
      for (let row = 0; row < chunk.live.header.rowCount; row++) {
        const stroke = decodeFchkRow(chunk.live, row);
        live.set(stroke.id, stroke);
      }
      const dead = chunk.tombstones;
      if (dead) {
        for (let row = 0; row < dead.chunk.header.rowCount; row++) {
          const stroke = decodeFchkRow(dead.chunk, row);
          tombstones.set(stroke.id, { stroke, deletedAt: dead.deletedAt[row] });
        }
      }
    }
    return { live, tombstones };
  }

  private async readChunkVersion({ key, lsn }: ChunkVersion): Promise<Uint8Array> {
    const storageKey = this.storageKey(key, lsn);
    const bytes = this.adapter ? await this.adapter.read(storageKey) : this.memoryStorage.get(storageKey)?.slice();
    if (!bytes) throw new Error(`Missing stored chunk ${key}`);
    return bytes;
  }

  private async load(key: string): Promise<ChunkSnapshot | undefined> {
    if (!this.adapter) return this.loadMemory(key);
    const cached = this.fromCache(key);
    if (cached) return cached;
    const header = this.headers.get(key);
    if (!header) return undefined;
    const epoch = this.evictionEpoch;
    const bytes = await this.adapter.read(this.storageKey(key, header.dirtyLsn));
    if (!bytes) throw new Error(`Missing stored chunk ${key}`);
    const chunk = readChunkSnapshot(bytes);
    if (epoch === this.evictionEpoch || this.pinnedChunks.has(key)) this.cache(key, chunk);
    return chunk;
  }

  private loadMemory(key: string): ChunkSnapshot | undefined {
    const cached = this.fromCache(key);
    if (cached) return cached;
    const header = this.headers.get(key);
    if (!header) return undefined;
    const bytes = this.memoryStorage.get(this.storageKey(key, header.dirtyLsn));
    if (!bytes) throw new Error(`Missing stored chunk ${key}`);
    const chunk = readChunkSnapshot(bytes);
    this.cache(key, chunk);
    return chunk;
  }

  private fromCache(key: string): ChunkSnapshot | undefined {
    const value = this.resident.get(key);
    if (value) {
      this.resident.delete(key);
      this.resident.set(key, value);
    }
    return value;
  }

  private cache(key: string, chunk: ChunkSnapshot): void {
    this.removeResident(key);
    const bytes = snapshotBytes(chunk);
    if (!this.maxResidentChunks || bytes > this.maxResidentBytes) return;
    this.trimResident(this.residentBytes + bytes - this.maxResidentBytes, this.maxResidentChunks - 1, Infinity);
    if (this.resident.size >= this.maxResidentChunks || this.residentBytes + bytes > this.maxResidentBytes) return;
    for (const admit of this.residencyListeners) if (!admit(bytes)) return;
    this.resident.set(key, chunk);
    this.residentBytes += bytes;
  }

  private trimResident(targetReductionBytes: number, targetCount: number, deadlineMs: number): number {
    let freed = 0;
    for (const key of this.resident.keys()) {
      if ((freed >= targetReductionBytes && this.resident.size <= targetCount) || performance.now() >= deadlineMs) break;
      if (!this.pinnedChunks.has(key)) freed += this.removeResident(key);
    }
    return freed;
  }

  private removeResident(key: string): number {
    const previous = this.resident.get(key);
    if (!previous) return 0;
    const bytes = snapshotBytes(previous);
    this.resident.delete(key);
    this.residentBytes -= bytes;
    return bytes;
  }

  private storageKey(key: string, lsn: number): string {
    return `chunk-${encodeURIComponent(this.targetId)}-${key}-${lsn}`;
  }
}

const manifestEncoder = new TextEncoder();

function prepareChunk(key: string, live: readonly Stroke[], tombstoneIds: string[], snapshot: ChunkSnapshot,
  bytes: number, dirtyLsn: number, layerContentHashes: ReadonlyMap<string, Uint8Array>): PreparedChunk {
  const { cx, cy } = snapshot.live.header;
  const layerHist: Record<string, number> = Object.create(null);
  const layerBounds = new Map<string, BBox>();
  const oversized: OversizedEntry[] = [];
  let tightBbox: BBox | null = null;
  let hasEmptyRows = false;
  for (const stroke of live) {
    layerHist[stroke.layerId] = (layerHist[stroke.layerId] ?? 0) + 1;
    const prior = layerBounds.get(stroke.layerId);
    layerBounds.set(stroke.layerId, prior ? union(prior, stroke.bbox) : { ...stroke.bbox });
    tightBbox = tightBbox ? union(tightBbox, stroke.bbox) : { ...stroke.bbox };
    hasEmptyRows ||= stroke.points.length === 0;
    if (isOversized(stroke.bbox, cx, cy)) oversized.push(indexEntry(stroke, key));
  }
  const oversizedContentHash = oversized.length ? bytesToHex(blake3(manifestEncoder.encode(JSON.stringify(oversized.map((entry) => {
    const { minX, minY, maxX, maxY } = entry.bbox;
    return [entry.strokeId, entry.layerId, entry.zOrder, minX, minY, maxX, maxY];
  }))), { dkLen: 16 })) : undefined;
  return {
    header: {
      cx, cy, layerHist, layerBounds, layerContentHashes, tightBbox, liveCount: live.length,
      tombstoneCount: tombstoneIds.length, dirtyLsn, oversizedCount: oversized.length, hasEmptyRows,
      contentHash: getChunkSnapshotContentHash(snapshot), liveContentHash: bytesToHex(snapshot.live.header.hash),
      oversizedContentHash, bytes,
    },
    liveIds: live.map((stroke) => stroke.id), tombstoneIds, oversized,
  };
}

function catalogTotals(headers: ReadonlyMap<string, ChunkHeader>): Pick<ChunkManifest, 'totalStrokes' | 'layerCounts' | 'oversizedDigest'> {
  const layerCounts: Record<string, number> = Object.create(null);
  const oversizedHashes = new Map<string, string>();
  let totalStrokes = 0;
  for (const [key, header] of headers) {
    totalStrokes += header.liveCount;
    for (const [layer, count] of Object.entries(header.layerHist)) layerCounts[layer] = (layerCounts[layer] ?? 0) + count;
    if (header.oversizedContentHash) oversizedHashes.set(key, header.oversizedContentHash);
  }
  const digest = blake3.create({ dkLen: 16 });
  for (const key of [...oversizedHashes.keys()].sort()) {
    digest.update(manifestEncoder.encode(`${key}\0`)).update(hexToBytes(oversizedHashes.get(key)!));
  }
  return { totalStrokes, layerCounts, oversizedDigest: bytesToHex(digest.digest()) };
}

function assertChunkManifestEntry(header: ChunkHeader, entry: ChunkManifestEntry): void {
  if (header.contentHash !== entry.contentHash || header.liveCount !== entry.liveCount || header.bytes !== entry.bytes) {
    throw new Error(`Chunk blob does not match manifest ${header.cx},${header.cy}`);
  }
}

function chunkRows({ live }: ChunkSnapshot, layerIds?: readonly string[]): Stroke[] {
  const strokes: Stroke[] = [];
  for (let row = 0; row < live.header.rowCount; row++) {
    const metadata = readFchkRow(live, row);
    if (!layerIds || layerIds.includes(metadata.stroke.layerId)) strokes.push(decodeFchkRow(live, row, metadata));
  }
  return strokes;
}

function snapshotBytes({ live, tombstones }: ChunkSnapshot): number {
  return live.buffer.byteLength + (tombstones ? tombstones.chunk.buffer.byteLength + tombstones.deletedAt.byteLength : 0);
}

function homeKey(stroke: Stroke): string {
  const first = stroke.points[0];
  const cx = Math.floor((first?.x ?? 0) / CELL);
  const cy = Math.floor((first?.y ?? 0) / CELL);
  if (cx < -0x80000000 || cx > 0x7fffffff || cy < -0x80000000 || cy > 0x7fffffff) {
    throw new RangeError('Stroke home cell is outside the FCHK grid');
  }
  return `${cx},${cy}`;
}

function isOversized(bbox: BBox, cx: number, cy: number): boolean {
  return bbox.minX < cx * CELL - HALO || bbox.minY < cy * CELL - HALO
    || bbox.maxX > (cx + 1) * CELL + HALO || bbox.maxY > (cy + 1) * CELL + HALO;
}

function intersects(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function contains(a: BBox, b: BBox): boolean {
  return a.minX <= b.minX && a.minY <= b.minY && a.maxX >= b.maxX && a.maxY >= b.maxY;
}

function union(a: BBox, b: BBox): BBox {
  return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) };
}

function indexEntry(stroke: Stroke, key: string): OversizedEntry {
  let hash = 2166136261;
  for (const char of stroke.id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return { bbox: { ...stroke.bbox }, chunkKey: key, chunkId: key, rid: hash >>> 0, zOrder: stroke.createdAt, strokeId: stroke.id, layerId: stroke.layerId };
}

function orderStrokes(a: Stroke, b: Stroke): number {
  return a.layerId.localeCompare(b.layerId) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}
