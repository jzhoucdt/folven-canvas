import type { Table } from 'dexie';
import { inkDb } from '../db/inkDb';
import { readEntitySyncTimestamps, syncEntityKey } from '../sync/entitySyncTimestamps';
import { stripSyncOperationLegacyPayload } from '../sync/legacySyncPayload';
import { documentIdForTarget, type SyncOperation } from '../sync/syncClient';
import { putCoalescedSyncOps } from '../sync/pendingSyncOps';
import { decodeStrokeFromWire } from '../sync/strokeCompactCodec';
import { mergeStrokeMetadata } from '../sync/strokeMetadataPatch';
import { toPlainStroke } from '../engine/compactStrokeStore';
import type { CanvasImage, CanvasPageFrame, CanvasTargetId, DocRefCard, MarkdownNote, PdfClipCard, SpatialLink, Stroke, ToolSet } from '../types/ink';

export interface PopoutInkCheckpoint {
  winId: string;
  writerId: string;
  revision: number;
}

export interface CheckpointBatch {
  revision: number;
  ops: SyncOperation[];
  targetIds: CanvasTargetId[];
}

type CheckpointEntity = CanvasImage | CanvasPageFrame | DocRefCard | MarkdownNote | PdfClipCard | SpatialLink | Stroke | ToolSet;
const checkpointCollections = ['strokes', 'notes', 'clips', 'docRefs', 'pageFrames', 'images', 'spatialLinks', 'toolPresets'] as const;
type CheckpointCollection = typeof checkpointCollections[number];
const storageKey = (winId: string) => `inkos:popout-ink:${winId}`;

function opTable(collection: CheckpointCollection): Table<CheckpointEntity, string> {
  return inkDb[collection === 'toolPresets' ? 'toolSets' : collection] as Table<CheckpointEntity, string>;
}

function isCheckpointOperation(op: SyncOperation): op is SyncOperation & { collection: CheckpointCollection } {
  return op !== null && typeof op === 'object' && typeof op.opId === 'string' && typeof op.documentId === 'string'
    && typeof op.entityId === 'string' && Number.isFinite(op.timestamp)
    && checkpointCollections.some((collection) => collection === op.collection)
    && (op.action === 'delete' || (op.action === 'patch' && op.collection === 'strokes') ||
      (op.action === 'put' && typeof op.value === 'object' && op.value !== null
      && 'id' in op.value && op.value.id === op.entityId));
}

export async function isPopoutBatchCommitted(checkpoint: PopoutInkCheckpoint): Promise<boolean> {
  const marker = (await inkDb.kv.get(storageKey(checkpoint.winId)))?.value as PopoutInkCheckpoint | undefined;
  return marker?.writerId === checkpoint.writerId && marker.revision >= checkpoint.revision;
}

export function markPopoutBatchCommitted(checkpoint: PopoutInkCheckpoint): Promise<string> {
  return inkDb.kv.put({ key: storageKey(checkpoint.winId), value: checkpoint });
}

export function writePopoutInkCheckpoint(checkpoint: PopoutInkCheckpoint, batches: CheckpointBatch[]): void {
  try {
    localStorage.setItem(storageKey(checkpoint.winId), JSON.stringify({ writerId: checkpoint.writerId, batches }));
  } catch {
    // Closing still starts the normal IndexedDB flush when storage is full or unavailable.
  }
}

export async function readPopoutInkCheckpoint(winId: string): Promise<{
  targets: Map<CanvasTargetId, string>;
  workspaceIds: Set<string>;
}> {
  const targets = new Map<CanvasTargetId, string>();
  const workspaceIds = new Set<string>();
  const key = storageKey(winId);
  let serialized: string | null;
  try { serialized = localStorage.getItem(key); } catch { return { targets, workspaceIds }; }
  if (!serialized) {
    await inkDb.kv.delete(key);
    return { targets, workspaceIds };
  }
  let journal: { writerId?: unknown; batches?: unknown } | null;
  try { journal = JSON.parse(serialized) as typeof journal; } catch { journal = null; }
  const { writerId, batches } = journal ?? {};
  if (typeof writerId !== 'string' || !Array.isArray(batches)) return { targets, workspaceIds };
  await inkDb.transaction('rw', [inkDb.kv, inkDb.syncOps, inkDb.syncVersions, ...checkpointCollections.map(opTable)], async () => {
    const operations = (batches as CheckpointBatch[]).flatMap((batch) => Array.isArray(batch?.ops)
      ? batch.ops.filter((op) => isCheckpointOperation(op) && op.collection !== 'toolPresets') : []);
    const timestamps = await readEntitySyncTimestamps(inkDb, operations);
    for (const batch of batches as CheckpointBatch[]) {
      if (!Number.isSafeInteger(batch?.revision) || !Array.isArray(batch.ops)) continue;
      for (const target of batch.targetIds ?? []) if (typeof target === 'string') targets.set(target, documentIdForTarget(target));
      const checkpoint = { winId, writerId, revision: batch.revision };
      const committed = await isPopoutBatchCommitted(checkpoint);
      for (const op of batch.ops) {
        if (!isCheckpointOperation(op)) continue;
        let cleanOp = stripSyncOperationLegacyPayload(op);
        const table = opTable(cleanOp.collection);
        let value = cleanOp.action === 'put'
          ? cleanOp.collection === 'strokes' ? decodeStrokeFromWire(cleanOp.value as Record<string, unknown>) as CheckpointEntity
            : cleanOp.value as CheckpointEntity
          : await table.get(cleanOp.entityId);
        if (value && 'targetId' in value) targets.set(value.targetId, cleanOp.documentId);
        if (cleanOp.collection === 'spatialLinks') workspaceIds.add(cleanOp.documentId);
        if (committed) continue;
        if (cleanOp.collection !== 'toolPresets') {
          const key = syncEntityKey(cleanOp);
          const previous = cleanOp.action === 'put' ? await table.get(cleanOp.entityId) : value;
          const previousAt = previous && 'updatedAt' in previous ? previous.updatedAt ?? previous.createdAt : previous?.createdAt;
          const prepared = cleanOp.value as { updatedAt?: number; createdAt?: number } | undefined;
          const stamp = Math.max(cleanOp.timestamp, prepared?.updatedAt ?? prepared?.createdAt ?? 0);
          if (stamp <= (timestamps.get(key) ?? -1) || stamp < (previousAt ?? -1)) continue;
          const updatedAt = Math.max(stamp, (previousAt ?? -1) + 1);
          cleanOp = cleanOp.action === 'delete' ? { ...cleanOp, timestamp: updatedAt }
            : { ...cleanOp, timestamp: updatedAt, value: { ...prepared, updatedAt } };
          if (cleanOp.action === 'put' && value) value = { ...value, updatedAt };
          timestamps.set(key, updatedAt);
        }
        if (cleanOp.action === 'delete') await table.delete(cleanOp.entityId);
        else if (cleanOp.action === 'patch' && cleanOp.collection === 'strokes' && value) {
          await inkDb.strokes.put(toPlainStroke(mergeStrokeMetadata(value as Stroke, cleanOp.value as Record<string, unknown>)));
        }
        else if (value) await table.put(cleanOp.collection === 'strokes' ? toPlainStroke(value as Stroke) : value);
        await putCoalescedSyncOps([cleanOp], inkDb.syncOps);
      }
      if (!committed) await markPopoutBatchCommitted(checkpoint);
    }
  });
  try {
    if (localStorage.getItem(key) === serialized) localStorage.removeItem(key);
  } catch {
    // Ignore cleanup errors after the IndexedDB transaction has committed.
  }
  return { targets, workspaceIds };
}
