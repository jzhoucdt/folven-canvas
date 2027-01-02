import { blake3 } from '@noble/hashes/blake3';
import type { InkOSDB } from '../db/inkDb';
import type { CanvasTargetId, Stroke } from '../types/ink';
import { decodeFchkChunk, encodeFchkChunk, FCHK_CHUNK_SIZE } from './fchkCodec';

export interface BoardMetaV13 {
  targetId: CanvasTargetId;
  workspaceIds: string[];
  migrationStatus: 'migrating' | 'chunked';
  strokeCount: number;
  canonicalHash: string;
  layerHist: number[];
  updatedAt: number;
}

export interface ChunkDirectoryRow {
  targetId: CanvasTargetId;
  cx: number;
  cy: number;
  dirtyLsn: number;
  contentHash: string;
  rowCount: number;
  liveCount: number;
  tombstoneCount: number;
  layerHist: number[];
  tightBbox: Stroke['bbox'];
  byteLength: number;
  createdAt: number;
}

export interface ChunkBlobRow {
  contentHash: string;
  data: ArrayBuffer;
  createdAt: number;
}

export interface TargetBackfillResult {
  targetId: CanvasTargetId;
  strokeCount: number;
  chunkCount: number;
  canonicalHash: string;
  layerHist: number[];
}

const encoder = new TextEncoder();

/** Hashes persisted legacy stroke fields in primary-key order for migration parity checks. */
export function canonicalStrokeHash(strokes: readonly Stroke[]): string {
  const canonical = [...strokes].sort((a, b) => a.id.localeCompare(b.id)).map(sortObjectKeys);
  const bytes = encoder.encode(JSON.stringify(canonical));
  return [...blake3(bytes, { dkLen: 32 })].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sortObjectKeys(item)]));
  }
  return value;
}

/** Hashes canonical stroke rows in stable primary-key order. */
export const hashCanonicalStrokes = canonicalStrokeHash;

/** Streams one legacy target, publishes immutable FCHK blobs, then marks the target migrated. */
export async function backfillTargetToFchkV2(db: InkOSDB, targetId: CanvasTargetId): Promise<TargetBackfillResult> {
  const byCell = new Map<string, { cx: number; cy: number; strokes: Stroke[] }>();
  const layerCounts = new Map<string, number>();
  const sourceStrokes: Stroke[] = [];
  await db.strokes.where('targetId').equals(targetId).each((stroke) => {
    sourceStrokes.push(stroke);
    layerCounts.set(stroke.layerId, (layerCounts.get(stroke.layerId) ?? 0) + 1);
    const first = stroke.points[0];
    const qX0 = Math.round((first?.x ?? 0) * 100);
    const qY0 = Math.round((first?.y ?? 0) * 100);
    const cx = Math.floor(qX0 / (100 * FCHK_CHUNK_SIZE));
    const cy = Math.floor(qY0 / (100 * FCHK_CHUNK_SIZE));
    const key = `${cx},${cy}`;
    const group = byCell.get(key) ?? { cx, cy, strokes: [] };
    group.strokes.push(stroke);
    byCell.set(key, group);
  });

  sourceStrokes.sort((a, b) => a.id.localeCompare(b.id));
  const sourceHash = hashCanonicalStrokes(sourceStrokes);
  const canonicalHash = sourceHash;
  const layerHist = [...layerCounts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, count]) => count);
  const createdAt = Date.now();
  const chunks: ChunkDirectoryRow[] = [];
  const blobs: ChunkBlobRow[] = [];
  const dirShards: Array<{ targetId: CanvasTargetId; shardId: number; cx: number; cy: number; contentHash: string }> = [];

  for (const group of byCell.values()) {
    const shardId = chunks.length;
    const encoded = encodeFchkChunk(group.strokes, { cx: group.cx, cy: group.cy, shardId, lsn: 0, chunkEpochMs: createdAt });
    const contentHash = [...encoded.header.hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    chunks.push({ targetId, cx: group.cx, cy: group.cy, dirtyLsn: 0, contentHash, rowCount: group.strokes.length,
      liveCount: group.strokes.length, tombstoneCount: 0, layerHist: encoded.header.layerHist, tightBbox: encoded.header.tightBbox,
      byteLength: encoded.buffer.byteLength, createdAt });
    blobs.push({ contentHash, data: encoded.buffer, createdAt });
    dirShards.push({ targetId, shardId, cx: group.cx, cy: group.cy, contentHash });
  }

  const meta: BoardMetaV13 = { targetId, workspaceIds: [], migrationStatus: 'migrating', strokeCount: sourceStrokes.length,
    canonicalHash, layerHist, updatedAt: createdAt };
  await db.transaction('rw', db.boardMeta, db.chunks, db.chunkBlobs, db.dirShards, db.strokes, async () => {
    await db.boardMeta.put(meta);
    const previousChunks = await db.chunks.where('targetId').equals(targetId).toArray();
    if (previousChunks.length) await db.chunks.bulkDelete(previousChunks.map(({ targetId: id, cx, cy }) => [id, cx, cy]));
    const previousShards = (await db.dirShards.toArray()).filter((row) => row.targetId === targetId);
    if (previousShards.length) await db.dirShards.bulkDelete(previousShards.map(({ targetId: id, shardId }) => [id, shardId]));
    await db.chunkBlobs.bulkPut(blobs);
    await db.chunks.bulkPut(chunks);
    await db.dirShards.bulkPut(dirShards);
    const decodedFchkStrokes: Stroke[] = [];
    for (const chunk of chunks) {
      const blob = await db.chunkBlobs.get(chunk.contentHash);
      if (!blob) throw new Error(`Missing FCHK blob ${chunk.contentHash} during backfill verification`);
      decodedFchkStrokes.push(...decodeFchkChunk(blob.data).strokes);
    }
    const migratedHash = hashCanonicalStrokes(decodedFchkStrokes);
    const verifiedLayers = new Map<string, number>();
    for (const stroke of decodedFchkStrokes) verifiedLayers.set(stroke.layerId, (verifiedLayers.get(stroke.layerId) ?? 0) + 1);
    const sourceLayers = [...layerCounts.entries()].sort(([a], [b]) => a.localeCompare(b));
    const verifiedLayerEntries = [...verifiedLayers.entries()].sort(([a], [b]) => a.localeCompare(b));
    if (migratedHash !== sourceHash || JSON.stringify(sourceLayers) !== JSON.stringify(verifiedLayerEntries)) {
      throw new Error(`FCHK v2 decoded backfill parity check failed for ${targetId}`);
    }
    await db.boardMeta.put({ ...meta, migrationStatus: 'chunked', updatedAt: Date.now() });
  });

  return { targetId, strokeCount: sourceStrokes.length, chunkCount: chunks.length, canonicalHash, layerHist };
}

/** Reads legacy v12 rows until the v13 metadata commit is complete. */
export async function readTargetStrokes(db: InkOSDB, targetId: CanvasTargetId): Promise<Stroke[]> {
  const meta = await db.boardMeta.get(targetId);
  if (meta?.migrationStatus !== 'chunked') return db.strokes.where('targetId').equals(targetId).toArray();
  const rows = await db.chunks.where('targetId').equals(targetId).toArray();
  const strokes: Stroke[] = [];
  for (const row of rows) {
    const blob = await db.chunkBlobs.get(row.contentHash);
    if (!blob) throw new Error(`Missing FCHK blob ${row.contentHash}`);
    strokes.push(...decodeFchkChunk(blob.data).strokes);
  }
  return strokes;
}
