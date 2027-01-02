import type { BBox, Stroke } from '../types/ink';
import type { ClientChunkStoreEngine } from './chunkClientBridge';
import { queryChunkRect } from './chunkHitTest';
import { getChunkSnapshotContentHash, readChunkSnapshot } from './chunkSnapshot';
import type { ChunkManifest } from './chunkStoreEngine';

export interface ChunkSnapshotBlobStore {
  has(contentHash: string): Promise<boolean>;
  read(contentHash: string): Promise<Uint8Array | undefined>;
  write(contentHash: string, bytes: Uint8Array): Promise<void>;
}

export const chunkSnapshotBlobPrefix = 'chunk-snapshot:';

export function workspaceChunkSnapshotBlobPrefix(workspaceId: string): string {
  return `${chunkSnapshotBlobPrefix}${encodeURIComponent(workspaceId)}:`;
}

type CaptureEngine = Pick<ClientChunkStoreEngine, 'pinChunkManifest' | 'iterateChunkBlobs'>;
type RestoreEngine = Pick<ClientChunkStoreEngine, 'getChunkManifest' | 'restoreChunkManifest'>;

/** Save each new content-addressed chunk once, even after the resident cache is evicted. */
export async function captureChunkSnapshot(engine: CaptureEngine, blobStore: ChunkSnapshotBlobStore): Promise<ChunkManifest> {
  const pin = await engine.pinChunkManifest();
  try {
    const keys: string[] = [];
    for (const [key, { contentHash }] of Object.entries(pin.manifest.chunks)) {
      if (!await blobStore.has(contentHash)) keys.push(key);
    }
    for await (const { contentHash, bytes } of engine.iterateChunkBlobs({ pin, keys })) {
      await blobStore.write(contentHash, bytes);
    }
    return pin.manifest;
  } finally {
    await pin.release();
  }
}

export interface ChunkSnapshotDiff {
  added: string[];
  removed: string[];
  modified: string[];
  addedStrokes: number;
  removedStrokes: number;
  modifiedStrokesDelta: number;
  totalStrokesDelta: number;
  layerDeltas: Record<string, number>;
  oversizedChanged: boolean;
}

/** Describe the transition from a to b using only their manifests. */
export function diffChunkSnapshots(a: ChunkManifest, b: ChunkManifest): ChunkSnapshotDiff {
  if (a.targetId !== b.targetId) throw new Error('Chunk snapshots refer to different targets');
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  let addedStrokes = 0;
  let removedStrokes = 0;
  let modifiedStrokesDelta = 0;
  for (const [key, previous] of Object.entries(a.chunks)) {
    const current = b.chunks[key];
    if (!current) {
      removed.push(key);
      removedStrokes += previous.liveCount;
    } else if (previous.contentHash !== current.contentHash) {
      modified.push(key);
      modifiedStrokesDelta += current.liveCount - previous.liveCount;
    }
  }
  for (const [key, current] of Object.entries(b.chunks)) {
    if (!a.chunks[key]) {
      added.push(key);
      addedStrokes += current.liveCount;
    }
  }
  const layers = new Set([...Object.keys(a.layerCounts), ...Object.keys(b.layerCounts)]);
  const layerDeltas = Object.fromEntries([...layers].flatMap((layer) => {
    const delta = (b.layerCounts[layer] ?? 0) - (a.layerCounts[layer] ?? 0);
    return delta ? [[layer, delta]] : [];
  }));
  return {
    added: added.sort(), removed: removed.sort(), modified: modified.sort(), addedStrokes, removedStrokes,
    modifiedStrokesDelta, totalStrokesDelta: b.totalStrokes - a.totalStrokes, layerDeltas,
    oversizedChanged: a.oversizedDigest !== b.oversizedDigest,
  };
}

export async function restoreChunkSnapshot(
  engine: RestoreEngine, snapshot: ChunkManifest, blobStore: Pick<ChunkSnapshotBlobStore, 'read'>,
  expectedRev = engine.getChunkManifest().committedRev,
): Promise<ChunkSnapshotDiff> {
  const diff = diffChunkSnapshots(engine.getChunkManifest(), snapshot);
  await engine.restoreChunkManifest(expectedRev, snapshot, (hash) => blobStore.read(hash));
  return diff;
}

export function* chunkSnapshotEntriesInBounds(snapshot: ChunkManifest, bounds: BBox, layers?: readonly string[]) {
  const intersects = (bbox: BBox) => bbox.minX <= bounds.maxX && bbox.maxX >= bounds.minX &&
    bbox.minY <= bounds.maxY && bbox.maxY >= bounds.minY;
  for (const key in snapshot.chunks) {
    if (!Object.hasOwn(snapshot.chunks, key)) continue;
    const entry = snapshot.chunks[key];
    if (!entry.tightBbox || !intersects(entry.tightBbox) || (layers && !layers.some((id) =>
      Object.hasOwn(entry.layerBounds, id) && intersects(entry.layerBounds[id])))) continue;
    yield [key, entry] as const;
  }
}

export async function readChunkSnapshotTile(
  snapshot: ChunkManifest, bounds: BBox, blobStore: Pick<ChunkSnapshotBlobStore, 'read'>, layers?: readonly string[],
  includeChunk?: (key: string) => boolean, signal?: AbortSignal,
): Promise<Stroke[]> {
  const strokes: Stroke[] = [];
  for (const [key, entry] of chunkSnapshotEntriesInBounds(snapshot, bounds, layers)) {
    if (includeChunk && !includeChunk(key)) continue;
    signal?.throwIfAborted();
    const bytes = await blobStore.read(entry.contentHash);
    if (!bytes || bytes.byteLength !== entry.bytes) throw new Error(`Missing snapshot chunk ${key}`);
    const chunk = readChunkSnapshot(bytes);
    if (getChunkSnapshotContentHash(chunk) !== entry.contentHash) throw new Error(`Invalid snapshot chunk ${key}`);
    for (const stroke of queryChunkRect(chunk.live, bounds, layers)) strokes.push(stroke);
  }
  signal?.throwIfAborted();
  return strokes.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}
