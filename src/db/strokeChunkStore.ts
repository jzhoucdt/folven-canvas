import type { WorkspaceContentScope } from './workspaceContent';
import { workspaceContainsTarget } from './workspaceContent';
import type { InkOSDB } from './inkDb';
import { enqueueLegacyStrokeIdsForCleanup } from './legacyStrokeCleanup';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, Stroke, StrokePoint } from '../types/ink';

/** World-unit width and height of each spatial stroke chunk cell. */
export const STROKE_CHUNK_SIZE = 2048;

/** Key prefix in `db.kv` storing each target's chunk-bounds manifest. */
export const STROKE_CHUNK_MANIFEST_PREFIX = 'stroke-chunk-manifest:';

const FLOATS_PER_POINT = 6; // x, y, pressure, tiltX, tiltY, timestampDelta
const QUERY_CONCURRENCY = 12;
const DEFAULT_MIGRATION_BATCH_SIZE = 2000;

export interface PackedStrokeMeta {
  meta: Omit<Stroke, 'points'>;
  pointOffset: number;
  pointCount: number;
  baseTimestamp: number;
  omitPoints?: boolean;
}

export interface StrokeChunkRecord {
  targetId: CanvasTargetId;
  chunkX: number;
  chunkY: number;
  pointsBuffer: ArrayBuffer;
  strokesMeta: PackedStrokeMeta[];
  bounds: BBox;
  strokeCount: number;
  byteSize: number;
  lastAccessedAt: number;
  updatedAt: number;
}

export interface ChunkManifestEntry {
  chunkX: number;
  chunkY: number;
  bounds: BBox;
  strokeCount: number;
  byteSize: number;
}

export interface TargetChunkManifest {
  version: 1;
  targetId: CanvasTargetId;
  migrated: boolean;
  totalStrokes: number;
  totalBytes: number;
  chunks: Record<string, ChunkManifestEntry>;
  updatedAt: number;
}

export interface StrokeChunkLocation {
  targetId: CanvasTargetId;
  chunkX: number;
  chunkY: number;
}

export function chunkCoordKey(chunkX: number, chunkY: number): string {
  return `${chunkX},${chunkY}`;
}

export function parseChunkCoordKey(key: string): { chunkX: number; chunkY: number } {
  const comma = key.indexOf(',');
  return {
    chunkX: Number(key.slice(0, comma)),
    chunkY: Number(key.slice(comma + 1)),
  };
}

export function manifestKey(targetId: CanvasTargetId): string {
  return `${STROKE_CHUNK_MANIFEST_PREFIX}${targetId}`;
}

export function strokeChunkCoords(bbox: BBox): { chunkX: number; chunkY: number } {
  const x = Number.isFinite(bbox?.minX) ? bbox.minX : 0;
  const y = Number.isFinite(bbox?.minY) ? bbox.minY : 0;
  return {
    chunkX: Math.floor(x / STROKE_CHUNK_SIZE),
    chunkY: Math.floor(y / STROKE_CHUNK_SIZE),
  };
}

export function strokeChunkLocation(stroke: Pick<Stroke, 'targetId' | 'bbox'>): StrokeChunkLocation {
  const { chunkX, chunkY } = strokeChunkCoords(stroke.bbox);
  return { targetId: stroke.targetId, chunkX, chunkY };
}

export function boxesIntersect(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function finiteBBox(bbox: BBox | undefined): BBox {
  if (!bbox || !Number.isFinite(bbox.minX) || !Number.isFinite(bbox.minY)
    || !Number.isFinite(bbox.maxX) || !Number.isFinite(bbox.maxY)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  return { minX: bbox.minX, minY: bbox.minY, maxX: bbox.maxX, maxY: bbox.maxY };
}

function unionBounds(a: BBox | null, b: BBox): BBox {
  if (!a) return { ...b };
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

/** Packs strokes into a compact binary Float32Array chunk record. */
export function packStrokesToChunk(
  targetId: CanvasTargetId,
  chunkX: number,
  chunkY: number,
  strokes: readonly Stroke[],
  now = Date.now(),
): StrokeChunkRecord {
  let totalPoints = 0;
  for (let i = 0; i < strokes.length; i++) {
    const pts = strokes[i].points;
    if (Array.isArray(pts)) totalPoints += pts.length;
  }
  const f32 = new Float32Array(totalPoints * FLOATS_PER_POINT);
  const strokesMeta = new Array<PackedStrokeMeta>(strokes.length);
  let bounds: BBox | null = null;
  let pointOffset = 0;

  for (let i = 0; i < strokes.length; i++) {
    const clean = stripLegacyTranscriptionStrokeIds(strokes[i]);
    const { points, ...meta } = clean;
    const hasPoints = Array.isArray(points);
    const count = hasPoints ? points.length : 0;
    const baseTimestamp = count > 0 && Number.isFinite(points[0].timestamp) ? points[0].timestamp : 0;
    let cursor = pointOffset * FLOATS_PER_POINT;
    for (let j = 0; j < count; j++) {
      const pt = points[j];
      f32[cursor] = pt.x;
      f32[cursor + 1] = pt.y;
      f32[cursor + 2] = pt.pressure;
      f32[cursor + 3] = pt.tiltX;
      f32[cursor + 4] = pt.tiltY;
      f32[cursor + 5] = pt.timestamp - baseTimestamp;
      cursor += FLOATS_PER_POINT;
    }
    strokesMeta[i] = hasPoints
      ? { meta, pointOffset, pointCount: count, baseTimestamp }
      : { meta, pointOffset, pointCount: 0, baseTimestamp: 0, omitPoints: true };
    bounds = unionBounds(bounds, finiteBBox(clean.bbox));
    pointOffset += count;
  }

  // Approximate byte size: raw Float32 buffer + estimated per-stroke metadata overhead (~220B).
  const byteSize = f32.byteLength + strokes.length * 220;
  return {
    targetId,
    chunkX,
    chunkY,
    pointsBuffer: f32.buffer,
    strokesMeta,
    bounds: bounds ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    strokeCount: strokes.length,
    byteSize,
    lastAccessedAt: now,
    updatedAt: now,
  };
}

/** Unpacks a compact binary chunk record back into Stroke objects. */
export function unpackStrokesFromChunk(record: StrokeChunkRecord): Stroke[] {
  const f32 = new Float32Array(record.pointsBuffer);
  const metas = record.strokesMeta;
  const result = new Array<Stroke>(metas.length);
  for (let i = 0; i < metas.length; i++) {
    const { meta, pointOffset, pointCount, baseTimestamp, omitPoints } = metas[i];
    if (omitPoints) {
      result[i] = { ...meta } as Stroke;
      continue;
    }
    const points = new Array<StrokePoint>(pointCount);
    let cursor = pointOffset * FLOATS_PER_POINT;
    for (let j = 0; j < pointCount; j++) {
      points[j] = {
        x: f32[cursor],
        y: f32[cursor + 1],
        timestamp: baseTimestamp + f32[cursor + 5],
        pressure: Math.round(f32[cursor + 2] * 1e5) / 1e5,
        tiltX: f32[cursor + 3],
        tiltY: f32[cursor + 4],
      };
      cursor += FLOATS_PER_POINT;
    }
    result[i] = { ...meta, points };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Per-DB O(1) stroke-ID -> chunk location index
// ---------------------------------------------------------------------------

const strokeLocationIndexByDb = new WeakMap<InkOSDB, Map<string, StrokeChunkLocation>>();

function locationIndexFor(db: InkOSDB): Map<string, StrokeChunkLocation> {
  let index = strokeLocationIndexByDb.get(db);
  if (!index) {
    index = new Map();
    strokeLocationIndexByDb.set(db, index);
  }
  return index;
}

export function indexStrokeLocation(db: InkOSDB, strokeId: string, location: StrokeChunkLocation): void {
  locationIndexFor(db).set(strokeId, location);
}

export function getIndexedStrokeLocation(db: InkOSDB, strokeId: string): StrokeChunkLocation | undefined {
  return locationIndexFor(db).get(strokeId);
}

export function clearStrokeLocationIndex(db: InkOSDB, targetId?: CanvasTargetId): void {
  const index = strokeLocationIndexByDb.get(db);
  if (!index) return;
  if (!targetId) {
    index.clear();
    return;
  }
  for (const [id, loc] of index) {
    if (loc.targetId === targetId) index.delete(id);
  }
}

function indexChunkRecord(db: InkOSDB, record: StrokeChunkRecord): void {
  const index = locationIndexFor(db);
  const loc: StrokeChunkLocation = { targetId: record.targetId, chunkX: record.chunkX, chunkY: record.chunkY };
  for (const entry of record.strokesMeta) {
    index.set(entry.meta.id, loc);
  }
}

// ---------------------------------------------------------------------------
// Manifest helpers
// ---------------------------------------------------------------------------

function parseManifest(value: unknown): TargetChunkManifest | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Partial<TargetChunkManifest>;
  if (candidate.version !== 1 || typeof candidate.targetId !== 'string' || !candidate.chunks || typeof candidate.chunks !== 'object') {
    return undefined;
  }
  return candidate as TargetChunkManifest;
}

export function emptyTargetManifest(targetId: CanvasTargetId, migrated: boolean, now = Date.now()): TargetChunkManifest {
  return {
    version: 1,
    targetId,
    migrated,
    totalStrokes: 0,
    totalBytes: 0,
    chunks: {},
    updatedAt: now,
  };
}

function recomputeManifestTotals(manifest: TargetChunkManifest, now = Date.now()): TargetChunkManifest {
  let totalStrokes = 0;
  let totalBytes = 0;
  for (const entry of Object.values(manifest.chunks)) {
    totalStrokes += entry.strokeCount;
    totalBytes += entry.byteSize;
  }
  manifest.totalStrokes = totalStrokes;
  manifest.totalBytes = totalBytes;
  manifest.updatedAt = now;
  return manifest;
}

export async function readTargetChunkManifest(db: InkOSDB, targetId: CanvasTargetId): Promise<TargetChunkManifest | undefined> {
  const row = await db.kv.get(manifestKey(targetId));
  return parseManifest(row?.value);
}

export async function readTargetChunkManifests(
  db: InkOSDB,
  targetIds: readonly CanvasTargetId[],
): Promise<Map<CanvasTargetId, TargetChunkManifest>> {
  const result = new Map<CanvasTargetId, TargetChunkManifest>();
  if (!targetIds.length) return result;
  const rows = await db.kv.bulkGet(targetIds.map(manifestKey));
  for (let i = 0; i < targetIds.length; i++) {
    const parsed = parseManifest(rows[i]?.value);
    if (parsed) result.set(targetIds[i], parsed);
  }
  return result;
}

/**
 * Returns all chunk coordinates in `manifest` whose stored union bounds intersect `viewport`
 * (optionally expanded by `ringChunks * STROKE_CHUNK_SIZE`).
 * Because each manifest entry stores the union bbox of all strokes in that chunk,
 * large strokes spanning multiple chunk boundaries are always included accurately.
 */
export function selectManifestChunksForViewport(
  manifest: TargetChunkManifest,
  viewport: BBox,
  ringChunks = 0,
): ChunkManifestEntry[] {
  const pad = Math.max(0, ringChunks) * STROKE_CHUNK_SIZE;
  const expanded: BBox = {
    minX: viewport.minX - pad,
    minY: viewport.minY - pad,
    maxX: viewport.maxX + pad,
    maxY: viewport.maxY + pad,
  };
  const hits: ChunkManifestEntry[] = [];
  for (const entry of Object.values(manifest.chunks)) {
    if (entry.strokeCount > 0 && boxesIntersect(entry.bounds, expanded)) {
      hits.push(entry);
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Viewport & on-demand chunk reads
// ---------------------------------------------------------------------------

export interface ViewportChunkReadResult {
  targetId: CanvasTargetId;
  migrated: boolean;
  manifest?: TargetChunkManifest;
  strokes: Stroke[];
  loadedChunks: Map<string, { strokes: Stroke[]; byteSize: number; bounds: BBox }>;
}

/** Reads only the chunks intersecting `viewport` for a migrated target. */
export async function readViewportStrokes(
  db: InkOSDB,
  targetId: CanvasTargetId,
  viewport: BBox,
  options?: { ringChunks?: number },
): Promise<ViewportChunkReadResult> {
  const manifest = await readTargetChunkManifest(db, targetId);
  const loadedChunks = new Map<string, { strokes: Stroke[]; byteSize: number; bounds: BBox }>();
  if (!manifest?.migrated) {
    return { targetId, migrated: false, manifest, strokes: [], loadedChunks };
  }
  const entries = selectManifestChunksForViewport(manifest, viewport, options?.ringChunks ?? 0);
  if (!entries.length) {
    return { targetId, migrated: true, manifest, strokes: [], loadedChunks };
  }
  const keys: [CanvasTargetId, number, number][] = entries.map((e) => [targetId, e.chunkX, e.chunkY]);
  const records = await db.stroke_chunks.bulkGet(keys);
  const strokes: Stroke[] = [];
  for (const record of records) {
    if (!record) continue;
    indexChunkRecord(db, record);
    const unpacked = unpackStrokesFromChunk(record);
    loadedChunks.set(chunkCoordKey(record.chunkX, record.chunkY), {
      strokes: unpacked,
      byteSize: record.byteSize,
      bounds: record.bounds,
    });
    for (let i = 0; i < unpacked.length; i++) strokes.push(unpacked[i]);
  }
  return { targetId, migrated: true, manifest, strokes, loadedChunks };
}

/** Reads specific chunk coordinates for a target on demand (pan, zoom, or idle prefetch). */
export async function readTargetChunks(
  db: InkOSDB,
  targetId: CanvasTargetId,
  coords: readonly { chunkX: number; chunkY: number }[],
): Promise<Map<string, { strokes: Stroke[]; byteSize: number; bounds: BBox }>> {
  const result = new Map<string, { strokes: Stroke[]; byteSize: number; bounds: BBox }>();
  if (!coords.length) return result;
  const keys: [CanvasTargetId, number, number][] = coords.map((c) => [targetId, c.chunkX, c.chunkY]);
  const records = await db.stroke_chunks.bulkGet(keys);
  for (const record of records) {
    if (!record) continue;
    indexChunkRecord(db, record);
    result.set(chunkCoordKey(record.chunkX, record.chunkY), {
      strokes: unpackStrokesFromChunk(record),
      byteSize: record.byteSize,
      bounds: record.bounds,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Point lookup, dirty-chunk writes, and metadata patching
// ---------------------------------------------------------------------------

async function findStrokeLocationInDb(
  db: InkOSDB,
  strokeId: string,
  hintTargetId?: CanvasTargetId,
  hintDocumentId?: string,
): Promise<{ location: StrokeChunkLocation; record: StrokeChunkRecord } | null> {
  const indexed = locationIndexFor(db).get(strokeId);
  if (indexed) {
    const record = await db.stroke_chunks.get([indexed.targetId, indexed.chunkX, indexed.chunkY]);
    if (record?.strokesMeta.some((m) => m.meta.id === strokeId)) {
      return { location: indexed, record };
    }
    locationIndexFor(db).delete(strokeId);
  }

  let match: { location: StrokeChunkLocation; record: StrokeChunkRecord } | null = null;
  const inspect = (record: StrokeChunkRecord) => {
    if (match) return;
    for (const entry of record.strokesMeta) {
      if (entry.meta.id === strokeId) {
        const location: StrokeChunkLocation = { targetId: record.targetId, chunkX: record.chunkX, chunkY: record.chunkY };
        locationIndexFor(db).set(strokeId, location);
        match = { location, record };
        return;
      }
    }
  };

  if (hintTargetId) {
    await db.stroke_chunks.where('targetId').equals(hintTargetId).each(inspect);
    if (match) return match;
  }

  if (hintDocumentId) {
    await db.stroke_chunks.each((record) => {
      if (match) return;
      if (documentIdForTarget(record.targetId) === hintDocumentId) inspect(record);
    });
    if (match) return match;
  }

  await db.stroke_chunks.each(inspect);
  return match;
}

/** O(1) lookup (when indexed) with transparent fallback to `stroke_chunks` and legacy `db.strokes`. */
export async function getStrokeById(
  db: InkOSDB,
  strokeId: string,
  hintTargetId?: CanvasTargetId,
  hintDocumentId?: string,
): Promise<Stroke | undefined> {
  const found = await findStrokeLocationInDb(db, strokeId, hintTargetId, hintDocumentId);
  if (found) {
    const strokes = unpackStrokesFromChunk(found.record);
    return strokes.find((s) => s.id === strokeId);
  }
  const legacy = await db.strokes.get(strokeId);
  if (!legacy) return undefined;
  return stripLegacyTranscriptionStrokeIds(legacy);
}

/**
 * Applies a batch of stroke puts (`Stroke`) and deletes (`null`) by rewriting ONLY the
 * affected dirty chunks in `db.stroke_chunks`, updating manifests in `db.kv`, and removing
 * touched IDs from legacy `db.strokes` when a target is not yet migrated.
 *
 * Caller must include `[db.stroke_chunks, db.strokes, db.kv]` if calling inside a Dexie transaction.
 */
export async function applyStrokeChanges(
  db: InkOSDB,
  changes: ReadonlyMap<string, Stroke | null>,
  knownLocations?: ReadonlyMap<string, StrokeChunkLocation>,
): Promise<Set<string>> {
  const dirtyChunkKeys = new Set<string>();
  if (!changes.size) return dirtyChunkKeys;

  const index = locationIndexFor(db);
  const now = Date.now();

  // Map: `${targetId}\0${chunkX},${chunkY}` -> { targetId, chunkX, chunkY, puts: Map<id, Stroke>, deletes: Set<id> }
  type ChunkDelta = {
    targetId: CanvasTargetId;
    chunkX: number;
    chunkY: number;
    puts: Map<string, Stroke>;
    deletes: Set<string>;
  };
  const deltas = new Map<string, ChunkDelta>();
  const affectedTargets = new Set<CanvasTargetId>();
  const touchedLegacyIds: string[] = [];

  const deltaKey = (targetId: CanvasTargetId, chunkX: number, chunkY: number) => `${targetId}\0${chunkX},${chunkY}`;
  const getDelta = (targetId: CanvasTargetId, chunkX: number, chunkY: number): ChunkDelta => {
    const key = deltaKey(targetId, chunkX, chunkY);
    let delta = deltas.get(key);
    if (!delta) {
      delta = { targetId, chunkX, chunkY, puts: new Map(), deletes: new Set() };
      deltas.set(key, delta);
    }
    affectedTargets.add(targetId);
    return delta;
  };

  for (const [id, rawStroke] of changes) {
    const prevLoc = knownLocations?.get(id) ?? index.get(id);
    if (rawStroke === null) {
      touchedLegacyIds.push(id);
      if (prevLoc) {
        getDelta(prevLoc.targetId, prevLoc.chunkX, prevLoc.chunkY).deletes.add(id);
      } else {
        const located = await findStrokeLocationInDb(db, id);
        if (located) {
          getDelta(located.location.targetId, located.location.chunkX, located.location.chunkY).deletes.add(id);
        }
      }
      continue;
    }

    const stroke = stripLegacyTranscriptionStrokeIds(rawStroke);
    touchedLegacyIds.push(id);
    const nextLoc = strokeChunkLocation(stroke);
    if (prevLoc && (prevLoc.targetId !== nextLoc.targetId || prevLoc.chunkX !== nextLoc.chunkX || prevLoc.chunkY !== nextLoc.chunkY)) {
      getDelta(prevLoc.targetId, prevLoc.chunkX, prevLoc.chunkY).deletes.add(id);
    }
    getDelta(nextLoc.targetId, nextLoc.chunkX, nextLoc.chunkY).puts.set(id, stroke);
  }

  if (!deltas.size) {
    if (touchedLegacyIds.length) await db.strokes.bulkDelete(touchedLegacyIds);
    return dirtyChunkKeys;
  }

  // Load manifests for affected targets
  const targetList = [...affectedTargets];
  const existingManifests = await readTargetChunkManifests(db, targetList);
  const manifests = new Map<CanvasTargetId, TargetChunkManifest>();
  for (const targetId of targetList) {
    let manifest = existingManifests.get(targetId);
    if (!manifest) {
      const legacyCount = await db.strokes.where('targetId').equals(targetId).limit(1).count();
      manifest = emptyTargetManifest(targetId, legacyCount === 0, now);
    } else {
      manifest = { ...manifest, chunks: { ...manifest.chunks } };
    }
    manifests.set(targetId, manifest);
  }

  // Bulk-read only the dirty chunks
  const deltaList = [...deltas.values()];
  const existingChunks = await db.stroke_chunks.bulkGet(
    deltaList.map((d) => [d.targetId, d.chunkX, d.chunkY] as [CanvasTargetId, number, number]),
  );

  const chunksToPut: StrokeChunkRecord[] = [];
  const chunksToDelete: [CanvasTargetId, number, number][] = [];

  for (let i = 0; i < deltaList.length; i++) {
    const delta = deltaList[i];
    const existing = existingChunks[i];
    const map = new Map<string, Stroke>();
    if (existing) {
      for (const stroke of unpackStrokesFromChunk(existing)) {
        map.set(stroke.id, stroke);
      }
    }
    for (const delId of delta.deletes) {
      map.delete(delId);
      const currentIndexed = index.get(delId);
      if (currentIndexed && currentIndexed.targetId === delta.targetId
        && currentIndexed.chunkX === delta.chunkX && currentIndexed.chunkY === delta.chunkY) {
        index.delete(delId);
      }
    }
    const loc: StrokeChunkLocation = { targetId: delta.targetId, chunkX: delta.chunkX, chunkY: delta.chunkY };
    for (const [id, stroke] of delta.puts) {
      map.set(id, stroke);
      index.set(id, loc);
    }

    const coordKey = chunkCoordKey(delta.chunkX, delta.chunkY);
    const manifest = manifests.get(delta.targetId)!;
    dirtyChunkKeys.add(`${delta.targetId}:${coordKey}`);

    if (map.size === 0) {
      chunksToDelete.push([delta.targetId, delta.chunkX, delta.chunkY]);
      delete manifest.chunks[coordKey];
    } else {
      const packed = packStrokesToChunk(delta.targetId, delta.chunkX, delta.chunkY, [...map.values()], now);
      chunksToPut.push(packed);
      manifest.chunks[coordKey] = {
        chunkX: delta.chunkX,
        chunkY: delta.chunkY,
        bounds: packed.bounds,
        strokeCount: packed.strokeCount,
        byteSize: packed.byteSize,
      };
    }
  }

  const kvManifestRows = [...manifests.values()].map((manifest) => ({
    key: manifestKey(manifest.targetId),
    value: recomputeManifestTotals(manifest, now),
  }));

  const writes: PromiseLike<unknown>[] = [];
  if (chunksToPut.length) writes.push(db.stroke_chunks.bulkPut(chunksToPut));
  if (chunksToDelete.length) writes.push(db.stroke_chunks.bulkDelete(chunksToDelete));
  if (kvManifestRows.length) writes.push(db.kv.bulkPut(kvManifestRows));

  // Remove touched IDs from legacy db.strokes so dual-read never resurrects stale/deleted strokes
  const unmigratedTouchIds = touchedLegacyIds.filter((id) => {
    const stroke = changes.get(id);
    if (!stroke) return true;
    return !manifests.get(stroke.targetId)?.migrated;
  });
  if (unmigratedTouchIds.length) {
    writes.push(db.strokes.bulkDelete(unmigratedTouchIds));
  }

  await Promise.all(writes);
  return dirtyChunkKeys;
}

/** Convenience helper to put a single stroke into its spatial chunk. */
export async function putStrokeToChunks(db: InkOSDB, stroke: Stroke): Promise<void> {
  await applyStrokeChanges(db, new Map([[stroke.id, stroke]]));
}

/** Convenience helper to bulk-put strokes into their spatial chunks. */
export async function bulkPutStrokesToChunks(db: InkOSDB, strokes: readonly Stroke[]): Promise<void> {
  if (!strokes.length) return;
  const changes = new Map<string, Stroke | null>();
  for (const stroke of strokes) changes.set(stroke.id, stroke);
  await applyStrokeChanges(db, changes);
}

/** Convenience helper to delete a single stroke by ID from its spatial chunk (and legacy table). */
export async function deleteStrokeFromChunks(
  db: InkOSDB,
  strokeId: string,
  hintTargetId?: CanvasTargetId,
  hintDocumentId?: string,
): Promise<void> {
  const known = new Map<string, StrokeChunkLocation>();
  const found = await findStrokeLocationInDb(db, strokeId, hintTargetId, hintDocumentId);
  if (found) known.set(strokeId, found.location);
  await applyStrokeChanges(db, new Map([[strokeId, null]]), known);
}

/** Finds a stroke by ID, applies `merge` to it, and rewrites only its chunk. */
export async function patchStrokeInChunks(
  db: InkOSDB,
  strokeId: string,
  merge: (current: Stroke) => Stroke | null,
  hintTargetId?: CanvasTargetId,
  hintDocumentId?: string,
): Promise<Stroke | null> {
  const current = await getStrokeById(db, strokeId, hintTargetId, hintDocumentId);
  if (!current) return null;
  const updated = merge(current);
  if (!updated) return null;
  await applyStrokeChanges(db, new Map([[updated.id, updated]]));
  return updated;
}

// ---------------------------------------------------------------------------
// Streaming full-board readers (FTS, Time Machine, Export, Sync Seeding)
// ---------------------------------------------------------------------------

/** Streams every stroke for a single target from `stroke_chunks` plus any unmigrated `db.strokes`. */
export async function streamTargetStrokes(
  db: InkOSDB,
  targetId: CanvasTargetId,
  visit: (stroke: Stroke) => void,
): Promise<void> {
  const seen = new Set<string>();
  await db.stroke_chunks.where('targetId').equals(targetId).each((record) => {
    indexChunkRecord(db, record);
    for (const stroke of unpackStrokesFromChunk(record)) {
      if (seen.has(stroke.id)) continue;
      seen.add(stroke.id);
      visit(stroke);
    }
  });
  const manifest = await readTargetChunkManifest(db, targetId);
  if (!manifest?.migrated) {
    const legacyIds: string[] = [];
    await db.strokes.where('targetId').equals(targetId).each((stroke) => {
      if (seen.has(stroke.id)) return;
      seen.add(stroke.id);
      if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
      visit(stripLegacyTranscriptionStrokeIds(stroke));
    });
    if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(db, legacyIds);
  }
}

/** Streams every stroke belonging to `scope` across `stroke_chunks` and unmigrated `db.strokes`. */
export async function streamScopeStrokes(
  db: InkOSDB,
  scope: WorkspaceContentScope,
  visit: (stroke: Stroke) => void,
): Promise<void> {
  const prefixes: string[] = [];
  for (const prefix of [...scope.prefixes].sort()) {
    const previous = prefixes.at(-1);
    if (previous === undefined || !prefix.startsWith(previous)) prefixes.push(prefix);
  }
  const exactTargets = [...scope.exactTargets].filter((target) => !prefixes.some((prefix) => target.startsWith(prefix)));

  const seen = new Set<string>();
  const acceptChunk = (record: StrokeChunkRecord) => {
    if (!workspaceContainsTarget(scope, record.targetId)) return;
    indexChunkRecord(db, record);
    for (const stroke of unpackStrokesFromChunk(record)) {
      if (seen.has(stroke.id)) continue;
      seen.add(stroke.id);
      visit(stroke);
    }
  };

  if (exactTargets.length) {
    await db.stroke_chunks.where('targetId').anyOf(exactTargets).each(acceptChunk);
  }
  for (let i = 0; i < prefixes.length; i += QUERY_CONCURRENCY) {
    await Promise.all(
      prefixes.slice(i, i + QUERY_CONCURRENCY).map((prefix) =>
        db.stroke_chunks.where('targetId').between(prefix, `${prefix}\uffff`, true, true).each(acceptChunk),
      ),
    );
  }

  // Also check legacy db.strokes for any unmigrated targets in scope
  const legacyIds: string[] = [];
  const acceptLegacy = (stroke: Stroke) => {
    if (!workspaceContainsTarget(scope, stroke.targetId) || seen.has(stroke.id)) return;
    seen.add(stroke.id);
    if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
    visit(stripLegacyTranscriptionStrokeIds(stroke));
  };

  if (exactTargets.length) {
    await db.strokes.where('targetId').anyOf(exactTargets).each(acceptLegacy);
  }
  for (let i = 0; i < prefixes.length; i += QUERY_CONCURRENCY) {
    await Promise.all(
      prefixes.slice(i, i + QUERY_CONCURRENCY).map((prefix) =>
        db.strokes.where('targetId').between(prefix, `${prefix}\uffff`, true, true).each(acceptLegacy),
      ),
    );
  }
  if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(db, legacyIds);
}

/** Streams all strokes across the entire DB (chunks first, then any remaining legacy rows). */
export async function streamAllStrokes(
  db: InkOSDB,
  visit: (stroke: Stroke) => void,
): Promise<void> {
  const seen = new Set<string>();
  await db.stroke_chunks.each((record) => {
    indexChunkRecord(db, record);
    for (const stroke of unpackStrokesFromChunk(record)) {
      if (seen.has(stroke.id)) continue;
      seen.add(stroke.id);
      visit(stroke);
    }
  });
  await db.strokes.each((stroke) => {
    if (seen.has(stroke.id)) return;
    seen.add(stroke.id);
    visit(stripLegacyTranscriptionStrokeIds(stroke));
  });
}

/** Collects all strokes for a single target across `stroke_chunks` and legacy `db.strokes`. */
export async function collectTargetStrokes(db: InkOSDB, targetId: CanvasTargetId): Promise<Stroke[]> {
  const strokes: Stroke[] = [];
  await streamTargetStrokes(db, targetId, (stroke) => strokes.push(stroke));
  return strokes;
}

/** Collects all strokes across the entire DB (`stroke_chunks` + legacy `db.strokes`). */
export async function collectAllStrokes(db: InkOSDB): Promise<Stroke[]> {
  const strokes: Stroke[] = [];
  await streamAllStrokes(db, (stroke) => strokes.push(stroke));
  return strokes;
}

/** Looks up multiple strokes by ID across `stroke_chunks` and legacy `db.strokes`. */
export async function bulkGetStrokesById(db: InkOSDB, ids: readonly string[]): Promise<(Stroke | undefined)[]> {
  return Promise.all(ids.map((id) => getStrokeById(db, id)));
}

/** Counts total strokes across `stroke_chunks` and legacy `db.strokes` for a list of target IDs or scope. */
export async function countStrokesForTargets(
  db: InkOSDB,
  targetIds: readonly CanvasTargetId[],
): Promise<number> {
  if (!targetIds.length) return 0;
  const manifests = await readTargetChunkManifests(db, targetIds);
  let total = 0;
  const unmigrated: CanvasTargetId[] = [];
  for (const targetId of targetIds) {
    const manifest = manifests.get(targetId);
    if (manifest?.migrated) {
      total += manifest.totalStrokes;
    } else {
      unmigrated.push(targetId);
    }
  }
  if (unmigrated.length) {
    const seen = new Set<string>();
    await db.stroke_chunks.where('targetId').anyOf(unmigrated).each((record) => {
      for (const meta of record.strokesMeta) seen.add(meta.meta.id);
    });
    await db.strokes.where('targetId').anyOf(unmigrated).each((stroke) => {
      seen.add(stroke.id);
    });
    total += seen.size;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Deletion helpers
// ---------------------------------------------------------------------------

/** Deletes all stroke chunks, manifests, and index entries for the specified targets. */
export async function deleteTargetStrokeChunks(db: InkOSDB, targetIds: readonly CanvasTargetId[]): Promise<void> {
  if (!targetIds.length) return;
  await Promise.all([
    db.stroke_chunks.where('targetId').anyOf([...targetIds]).delete(),
    db.kv.bulkDelete(targetIds.map(manifestKey)),
  ]);
  for (const targetId of targetIds) clearStrokeLocationIndex(db, targetId);
}

/** Deletes all stroke chunks and manifests whose target matches `predicate`. */
export async function deleteStrokeChunksWhere(
  db: InkOSDB,
  predicate: (targetId: CanvasTargetId) => boolean,
): Promise<void> {
  const removedTargets = new Set<CanvasTargetId>();
  await db.stroke_chunks.filter((record) => {
    if (!predicate(record.targetId)) return false;
    removedTargets.add(record.targetId);
    return true;
  }).delete();
  const kvKeys: string[] = [];
  await db.kv.where('key').startsWith(STROKE_CHUNK_MANIFEST_PREFIX).each((row) => {
    const targetId = row.key.slice(STROKE_CHUNK_MANIFEST_PREFIX.length) as CanvasTargetId;
    if (predicate(targetId)) {
      removedTargets.add(targetId);
      kvKeys.push(row.key);
    }
  });
  if (kvKeys.length) await db.kv.bulkDelete(kvKeys);
  for (const targetId of removedTargets) clearStrokeLocationIndex(db, targetId);
}

// ---------------------------------------------------------------------------
// Transparent background migration for legacy `db.strokes` rows
// ---------------------------------------------------------------------------

const activeMigrationsByDb = new WeakMap<InkOSDB, Map<CanvasTargetId, Promise<MigrationResult>>>();
const scheduledMigrationsByDb = new WeakMap<InkOSDB, Set<CanvasTargetId>>();

export interface MigrationResult {
  targetId: CanvasTargetId;
  migratedCount: number;
  chunkCount: number;
  alreadyMigrated: boolean;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Migrates all legacy `db.strokes` rows for `targetId` into `db.stroke_chunks` in batches.
 * Preserves zero data loss: legacy rows are deleted ONLY inside the atomic commit transaction
 * after verifying that every legacy stroke is accounted for in the packed chunks.
 */
export function migrateTargetStrokesToChunks(
  db: InkOSDB,
  targetId: CanvasTargetId,
  options?: { batchSize?: number },
): Promise<MigrationResult> {
  let active = activeMigrationsByDb.get(db);
  if (!active) {
    active = new Map();
    activeMigrationsByDb.set(db, active);
  }
  const existing = active.get(targetId);
  if (existing) return existing;

  const batchSize = Math.max(100, options?.batchSize ?? DEFAULT_MIGRATION_BATCH_SIZE);
  const task = (async (): Promise<MigrationResult> => {
    const currentManifest = await readTargetChunkManifest(db, targetId);
    if (currentManifest?.migrated) {
      return {
        targetId,
        migratedCount: 0,
        chunkCount: Object.keys(currentManifest.chunks).length,
        alreadyMigrated: true,
      };
    }

    // Stream legacy rows in batches so we never block the main thread on large boards.
    const legacyRows: Stroke[] = [];
    const legacyIds: string[] = [];
    let offset = 0;
    while (true) {
      const batch = await db.strokes.where('targetId').equals(targetId).offset(offset).limit(batchSize).toArray();
      if (!batch.length) break;
      for (let i = 0; i < batch.length; i++) {
        const clean = stripLegacyTranscriptionStrokeIds(batch[i]);
        legacyRows.push(clean);
        legacyIds.push(clean.id);
      }
      offset += batch.length;
      if (batch.length < batchSize) break;
      await yieldToEventLoop();
    }

    // Group legacy strokes by deterministic 2048x2048 chunk.
    const grouped = new Map<string, { chunkX: number; chunkY: number; strokes: Stroke[] }>();
    for (let i = 0; i < legacyRows.length; i++) {
      const stroke = legacyRows[i];
      const { chunkX, chunkY } = strokeChunkCoords(stroke.bbox);
      const key = chunkCoordKey(chunkX, chunkY);
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { chunkX, chunkY, strokes: [] };
        grouped.set(key, bucket);
      }
      bucket.strokes.push(stroke);
    }

    let finalChunkCount = 0;
    await db.transaction('rw', [db.stroke_chunks, db.strokes, db.kv], async () => {
      const now = Date.now();
      const latestManifest = await readTargetChunkManifest(db, targetId);
      if (latestManifest?.migrated) {
        finalChunkCount = Object.keys(latestManifest.chunks).length;
        return;
      }

      // Read any existing chunks for this target (e.g., if user edited strokes before migration ran).
      const existingChunks = await db.stroke_chunks.where('targetId').equals(targetId).toArray();
      const existingByCoord = new Map<string, StrokeChunkRecord>();
      const alreadyInChunks = new Set<string>();
      for (const chunk of existingChunks) {
        existingByCoord.set(chunkCoordKey(chunk.chunkX, chunk.chunkY), chunk);
        for (const meta of chunk.strokesMeta) alreadyInChunks.add(meta.meta.id);
      }

      const manifest = latestManifest
        ? { ...latestManifest, migrated: true, chunks: { ...latestManifest.chunks } }
        : emptyTargetManifest(targetId, true, now);

      const chunksToPut: StrokeChunkRecord[] = [];
      let accountedLegacyCount = 0;

      for (const [key, bucket] of grouped) {
        const merged = new Map<string, Stroke>();
        const existingChunk = existingByCoord.get(key);
        if (existingChunk) {
          for (const stroke of unpackStrokesFromChunk(existingChunk)) {
            merged.set(stroke.id, stroke);
          }
        }
        for (const stroke of bucket.strokes) {
          // Existing chunk rows win if the stroke was already edited in chunks.
          if (!merged.has(stroke.id) && !alreadyInChunks.has(stroke.id)) {
            merged.set(stroke.id, stroke);
          }
          accountedLegacyCount++;
        }
        const packed = packStrokesToChunk(targetId, bucket.chunkX, bucket.chunkY, [...merged.values()], now);
        chunksToPut.push(packed);
        manifest.chunks[key] = {
          chunkX: bucket.chunkX,
          chunkY: bucket.chunkY,
          bounds: packed.bounds,
          strokeCount: packed.strokeCount,
          byteSize: packed.byteSize,
        };
      }

      // Guardrail: verify every legacy row is accounted for before deleting from db.strokes.
      if (accountedLegacyCount !== legacyIds.length) {
        throw new Error(`Stroke chunk migration verification failed for ${targetId}: expected ${legacyIds.length}, got ${accountedLegacyCount}`);
      }

      if (chunksToPut.length) {
        await db.stroke_chunks.bulkPut(chunksToPut);
      }
      recomputeManifestTotals(manifest, now);
      manifest.migrated = true;
      await db.kv.put({ key: manifestKey(targetId), value: manifest });

      // Only delete legacy rows after chunks + verified manifest have been written in this atomic tx.
      if (legacyIds.length) {
        await db.strokes.bulkDelete(legacyIds);
      }

      for (const chunk of chunksToPut) indexChunkRecord(db, chunk);
      finalChunkCount = Object.keys(manifest.chunks).length;
    });

    return {
      targetId,
      migratedCount: legacyIds.length,
      chunkCount: finalChunkCount,
      alreadyMigrated: false,
    };
  })().finally(() => {
    activeMigrationsByDb.get(db)?.delete(targetId);
    scheduledMigrationsByDb.get(db)?.delete(targetId);
  });

  active.set(targetId, task);
  return task;
}

/** Schedules non-blocking idle background migration for a legacy target. */
export function scheduleTargetStrokeMigration(db: InkOSDB, targetId: CanvasTargetId): void {
  let scheduled = scheduledMigrationsByDb.get(db);
  if (!scheduled) {
    scheduled = new Set();
    scheduledMigrationsByDb.set(db, scheduled);
  }
  if (scheduled.has(targetId) || activeMigrationsByDb.get(db)?.has(targetId)) return;
  scheduled.add(targetId);

  const run = () => {
    if (!db.isOpen()) {
      scheduledMigrationsByDb.get(db)?.delete(targetId);
      return;
    }
    void migrateTargetStrokesToChunks(db, targetId).catch((error) => {
      // Non-fatal: legacy rows remain intact and will retry on next open.
      console.warn('[strokeChunkStore] background migration deferred:', error);
    });
  };

  if (typeof globalThis.requestIdleCallback === 'function') {
    globalThis.requestIdleCallback(run, { timeout: 2000 });
  } else {
    setTimeout(run, 500);
  }
}
