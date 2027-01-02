import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InkOSDB } from '../../db/inkDb';
import { compactPendingSyncOps, MAX_PENDING_SYNC_OPS, putCoalescedSyncOps, readLatestPendingSyncOps } from '../pendingSyncOps';
import { coalesceSyncOperation, createSyncOperation, createSyncPatchOperation, foldSyncOperation } from '../syncClient';

let db: InkOSDB | undefined;

afterEach(async () => {
  if (!db) return;
  vi.restoreAllMocks();
  db.close();
  await db.delete();
  db = undefined;
});

describe('pending sync operation coalescing', () => {
  it('uses the collection/entity compound index and keeps the newest operation', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    expect(db.syncOps.schema.idxByName['[collection+entityId]']).toBeDefined();

    const oldStroke = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1' }, 1);
    const unrelatedStroke = createSyncOperation('strokes', 'doc-1', 'stroke-2', { id: 'stroke-2' }, 100);
    const movedStroke = createSyncOperation('strokes', 'doc-2', 'stroke-1', { id: 'stroke-1' }, 3);
    const staleDuplicate = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1' }, 0);
    await db.syncOps.bulkPut([oldStroke, unrelatedStroke, movedStroke, staleDuplicate]);
    const where = vi.spyOn(db.syncOps, 'where');

    const newerStroke = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1', x: 2 }, 2);
    const winners = await putCoalescedSyncOps([newerStroke], db.syncOps);

    expect(where.mock.calls).toEqual([['[collection+entityId]']]);
    expect(winners).toEqual([]);
    expect(await db.syncOps.toArray()).toEqual([unrelatedStroke, movedStroke]);

    const latestStroke = createSyncOperation('strokes', 'doc-2', 'stroke-1', { id: 'stroke-1', x: 4 }, 4);
    await expect(putCoalescedSyncOps([latestStroke], db.syncOps)).resolves.toEqual([latestStroke]);
    expect(await db.syncOps.toArray()).toEqual([unrelatedStroke, latestStroke]);
  });

  it('keeps the newest batch on overflow and records a replay boundary instead of clearing', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    const older = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1' }, 1);
    const newer = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1', text: 'x' }, 2);
    const other = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1' }, 3);
    await db.syncOps.bulkPut([older, newer, other]);
    const state = { cursor: 19, dirtySnapshots: { 'doc-1': 'operation' }, snapshotDates: { 'doc-1': 100 } };
    await db.kv.bulkPut([
      { key: 'workspace-sync:first', value: state },
      { key: 'workspace-sync:second', value: { cursor: 2 } },
    ]);
    vi.spyOn(db.syncOps, 'count').mockResolvedValue(10_003);
    const clear = vi.spyOn(db.syncOps, 'clear');

    const removed = await compactPendingSyncOps(db.syncOps, db.kv);

    // 队列不再被整体清空：同实体旧条目被顶替，最新一批保留。
    expect(clear).not.toHaveBeenCalled();
    expect(await db.syncOps.toArray()).toEqual([newer, other]);
    expect(removed).toBe(10_001);
    const first = (await db.kv.get('workspace-sync:first'))!.value as Record<string, unknown>;
    expect(first).toMatchObject({
      seeded: false, needsReplay: true, overflowCount: 10_001, overflowFromCursor: 2,
    });
    const second = (await db.kv.get('workspace-sync:second'))!.value as Record<string, unknown>;
    expect(second).toMatchObject({ seeded: false, needsReplay: true, overflowCount: 10_001 });
  });

  it('compacts stale operations and workspace snapshots in chunks', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    const older = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1' }, 1);
    const unrelated = Array.from({ length: 499 }, (_, index) =>
      createSyncOperation('notes', 'doc-1', `other-${index}`, { id: `other-${index}` }, 1));
    const newer = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1', text: 'new' }, 2);
    const snapshot = createSyncOperation('workspaceSnapshots', 'workspace-1', 'snapshot-1', { id: 'snapshot-1' }, 3);
    await db.syncOps.bulkPut([older, ...unrelated, newer, snapshot]);

    await expect(compactPendingSyncOps(db.syncOps)).resolves.toBe(2);
    expect(await db.syncOps.toArray()).toEqual([...unrelated, newer]);
  });

  it('skips the queue scan after a clean pass and scans again after a new write', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    await db.syncOps.put(createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1' }, 1));
    const count = vi.spyOn(db.syncOps, 'count');
    const orderBy = vi.spyOn(db.syncOps, 'orderBy');

    await compactPendingSyncOps(db.syncOps, db.kv);
    expect(count).toHaveBeenCalledTimes(1);
    expect(orderBy).toHaveBeenCalledTimes(1);

    await compactPendingSyncOps(db.syncOps, db.kv);
    expect(count).toHaveBeenCalledTimes(1);
    expect(orderBy).toHaveBeenCalledTimes(1);

    await db.syncOps.put(createSyncOperation('notes', 'doc-1', 'note-2', { id: 'note-2' }, 2));
    await compactPendingSyncOps(db.syncOps, db.kv);
    expect(count).toHaveBeenCalledTimes(2);
    expect(orderBy).toHaveBeenCalledTimes(2);
  });
});

it('retains old delete tombstones before newer puts on overflow', async () => {
  db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
  await db.open();
  const tombstone = createSyncOperation('strokes', 'doc', 'deleted', undefined, 1);
  const puts = Array.from({ length: MAX_PENDING_SYNC_OPS }, (_, index) =>
    createSyncOperation('strokes', 'doc', `put-${index}`, { id: `put-${index}` }, index + 2));
  await db.syncOps.bulkPut([tombstone, ...puts]);
  await compactPendingSyncOps(db.syncOps, db.kv);
  expect(await db.syncOps.count()).toBe(MAX_PENDING_SYNC_OPS);
  expect(await db.syncOps.get(tombstone.opId)).toEqual(tombstone);
  expect(await db.syncOps.get(puts[0].opId)).toBeUndefined();
});

describe('put + patch coalescing invariants (P0 regression)', () => {
  it('handles every coalesceSyncOperation and foldSyncOperation combination without dropping geometry or resurrecting deletes', () => {
    const movedPut = createSyncOperation('strokes', 'doc-1', 'stroke-1', {
      id: 'stroke-1', targetId: 'board:doc-1', points: [{ x: 260, y: -3570, p: 0.5 }], updatedAt: 100,
    }, 100);
    const ocrPatch1 = createSyncPatchOperation('strokes', 'doc-1', 'stroke-1', {
      id: 'stroke-1', cluster_id: 'c-1', transcription: { text: 'Ax=b' }, updatedAt: 200,
    }, 200);
    const ocrPatch2 = createSyncPatchOperation('strokes', 'doc-1', 'stroke-1', {
      id: 'stroke-1', dirty: false, transcription: { text: 'Ax=b', confidence: 0.99 }, updatedAt: 250,
    }, 250);
    const newerPut = createSyncOperation('strokes', 'doc-1', 'stroke-1', {
      id: 'stroke-1', targetId: 'board:doc-1', points: [{ x: 500, y: -100, p: 0.5 }], updatedAt: 300,
    }, 300);
    const tombstone = createSyncOperation('strokes', 'doc-1', 'stroke-1', undefined, 400);
    const latePatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-1', {
      id: 'stroke-1', transcription: { text: 'ghost' }, updatedAt: 500,
    }, 500);
    const recreatePut = createSyncOperation('strokes', 'doc-1', 'stroke-1', {
      id: 'stroke-1', targetId: 'board:doc-1', points: [{ x: 1, y: 2, p: 0.5 }], updatedAt: 600,
    }, 600);

    // put(old) + patch(new) -> merged put
    const mergedPut = coalesceSyncOperation(movedPut, ocrPatch1);
    expect(mergedPut.action).toBe('put');
    expect(mergedPut.timestamp).toBe(200);
    expect(mergedPut.value).toMatchObject({
      ...(movedPut.value as Record<string, unknown>),
      cluster_id: 'c-1',
      transcription: { text: 'Ax=b' },
      updatedAt: 200,
    });
    // Order-independent foldSyncOperation
    expect(foldSyncOperation(ocrPatch1, movedPut)).toEqual(mergedPut);

    // patch(old) + put(new) -> put
    expect(coalesceSyncOperation(ocrPatch1, newerPut)).toEqual(newerPut);
    expect(foldSyncOperation(newerPut, ocrPatch1)).toEqual(newerPut);

    // patch(old) + patch(new) -> merged patch
    const mergedPatch = coalesceSyncOperation(ocrPatch1, ocrPatch2);
    expect(mergedPatch.action).toBe('patch');
    expect(mergedPatch.value).toMatchObject({
      cluster_id: 'c-1',
      dirty: false,
      transcription: { text: 'Ax=b', confidence: 0.99 },
      updatedAt: 250,
    });

    // put/patch(old) + delete(new) -> delete
    expect(coalesceSyncOperation(newerPut, tombstone)).toEqual(tombstone);
    expect(coalesceSyncOperation(ocrPatch2, tombstone)).toEqual(tombstone);

    // delete(old) + patch(new) -> delete (never resurrect!)
    expect(coalesceSyncOperation(tombstone, latePatch)).toEqual(tombstone);
    expect(foldSyncOperation(latePatch, tombstone)).toEqual(tombstone);

    // delete(old) + put(new) -> put
    expect(coalesceSyncOperation(tombstone, recreatePut)).toEqual(recreatePut);
  });

  it('putCoalescedSyncOps preserves moved stroke put when newer OCR patch arrives (and vice versa)', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();

    const movedPut = createSyncOperation('strokes', 'doc-1', 'stroke-moved', {
      id: 'stroke-moved', targetId: 'board:doc-1', color: '#000', points: [{ x: 260, y: -3570, p: 0.5 }], updatedAt: 100,
    }, 100);
    await putCoalescedSyncOps([movedPut], db.syncOps);

    const ocrPatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-moved', {
      id: 'stroke-moved', cluster_id: 'c-42', transcription: { text: 'det(A)' }, updatedAt: 200,
    }, 200);
    const winners = await putCoalescedSyncOps([ocrPatch], db.syncOps);

    expect(winners).toHaveLength(1);
    expect(winners[0].action).toBe('put');
    const stored = await db.syncOps.toArray();
    expect(stored).toHaveLength(1);
    expect(stored[0].action).toBe('put');
    expect(stored[0].timestamp).toBe(200);
    expect(stored[0].value).toMatchObject({
      ...(movedPut.value as Record<string, unknown>),
      cluster_id: 'c-42',
      transcription: { text: 'det(A)' },
      updatedAt: 200,
    });

    // Reverse arrival order: patch already in DB, older put arrives later -> coalesced into put
    const earlyPatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-reverse', {
      id: 'stroke-reverse', cluster_id: 'c-99', updatedAt: 500,
    }, 500);
    await putCoalescedSyncOps([earlyPatch], db.syncOps);
    const delayedPut = createSyncOperation('strokes', 'doc-1', 'stroke-reverse', {
      id: 'stroke-reverse', targetId: 'board:doc-1', points: [{ x: 10, y: 20, p: 0.5 }], updatedAt: 400,
    }, 400);
    const reverseWinners = await putCoalescedSyncOps([delayedPut], db.syncOps);
    expect(reverseWinners).toHaveLength(1);
    expect(reverseWinners[0].action).toBe('put');
    expect(reverseWinners[0].opId).toBe(earlyPatch.opId);
    const storedReverse = await db.syncOps.get(earlyPatch.opId);
    expect(storedReverse?.action).toBe('put');
    expect(storedReverse?.value).toMatchObject({
      ...(delayedPut.value as Record<string, unknown>),
      cluster_id: 'c-99',
      updatedAt: 500,
    });

    // Same-batch out-of-order [patch(new), put(old)] -> coalesced put
    const batchPatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-batch', {
      id: 'stroke-batch', dirty: false, updatedAt: 700,
    }, 700);
    const batchPut = createSyncOperation('strokes', 'doc-1', 'stroke-batch', {
      id: 'stroke-batch', targetId: 'board:doc-1', points: [{ x: 7, y: 8, p: 0.5 }], updatedAt: 600,
    }, 600);
    const batchWinners = await putCoalescedSyncOps([batchPatch, batchPut], db.syncOps);
    expect(batchWinners).toHaveLength(1);
    expect(batchWinners[0].action).toBe('put');
    expect(batchWinners[0].value).toMatchObject({
      ...(batchPut.value as Record<string, unknown>),
      dirty: false,
      updatedAt: 700,
    });

    // Queued delete + newer patch -> stays delete
    const delOp = createSyncOperation('strokes', 'doc-1', 'stroke-deleted', undefined, 800);
    await putCoalescedSyncOps([delOp], db.syncOps);
    const zombiePatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-deleted', {
      id: 'stroke-deleted', transcription: { text: 'zombie' }, updatedAt: 900,
    }, 900);
    expect(await putCoalescedSyncOps([zombiePatch], db.syncOps)).toEqual([]);
    expect(await db.syncOps.get(delOp.opId)).toEqual(delOp);
  });

  it('compactPendingSyncOps normal branch coalesces put + patch within and across chunks without losing puts', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();

    const sameChunkPut = createSyncOperation('strokes', 'doc-1', 'stroke-same', {
      id: 'stroke-same', targetId: 'board:doc-1', points: [{ x: 11, y: 22, p: 0.5 }], updatedAt: 100,
    }, 100);
    const sameChunkPatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-same', {
      id: 'stroke-same', cluster_id: 'same-c', updatedAt: 200,
    }, 200);
    // Force opId ordering across the 500-row chunk boundary
    const crossChunkPut = {
      ...createSyncOperation('strokes', 'doc-1', 'stroke-cross', {
        id: 'stroke-cross', targetId: 'board:doc-1', points: [{ x: 33, y: 44, p: 0.5 }], updatedAt: 100,
      }, 100),
      opId: '0000-cross-put',
    };
    const crossChunkPatch = {
      ...createSyncPatchOperation('strokes', 'doc-1', 'stroke-cross', {
        id: 'stroke-cross', cluster_id: 'cross-c', updatedAt: 200,
      }, 200),
      opId: 'zzzz-cross-patch',
    };
    const filler = Array.from({ length: 510 }, (_, index) => ({
      ...createSyncOperation('notes', 'doc-1', `filler-${index}`, { id: `filler-${index}` }, 10),
      opId: `5555-filler-${String(index).padStart(4, '0')}`,
    }));
    await db.syncOps.bulkPut([sameChunkPut, sameChunkPatch, crossChunkPut, ...filler, crossChunkPatch]);

    const removed = await compactPendingSyncOps(db.syncOps, db.kv);
    expect(removed).toBe(2);

    const sameRow = await db.syncOps.where('[collection+entityId]').equals(['strokes', 'stroke-same']).toArray();
    expect(sameRow).toHaveLength(1);
    expect(sameRow[0].action).toBe('put');
    expect(sameRow[0].value).toMatchObject({
      ...(sameChunkPut.value as Record<string, unknown>),
      cluster_id: 'same-c',
      updatedAt: 200,
    });

    const crossRow = await db.syncOps.where('[collection+entityId]').equals(['strokes', 'stroke-cross']).toArray();
    expect(crossRow).toHaveLength(1);
    expect(crossRow[0].action).toBe('put');
    expect(crossRow[0].value).toMatchObject({
      ...(crossChunkPut.value as Record<string, unknown>),
      cluster_id: 'cross-c',
      updatedAt: 200,
    });
  });

  it('compactPendingSyncOps overflow branch coalesces put + patch into merged put instead of dropping put', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();

    const movedPut = createSyncOperation('strokes', 'doc-1', 'stroke-overflow', {
      id: 'stroke-overflow', targetId: 'board:doc-1', points: [{ x: 260, y: -3570, p: 0.5 }], updatedAt: 100,
    }, 100);
    const ocrPatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-overflow', {
      id: 'stroke-overflow', cluster_id: 'ov-c', transcription: { text: 'rank(A)' }, updatedAt: 200,
    }, 200);
    await db.syncOps.bulkPut([movedPut, ocrPatch]);
    await db.kv.put({ key: 'workspace-sync:test', value: { cursor: 5, dirtySnapshots: {}, snapshotDates: {} } });
    vi.spyOn(db.syncOps, 'count').mockResolvedValue(MAX_PENDING_SYNC_OPS + 5);

    await compactPendingSyncOps(db.syncOps, db.kv);

    const rows = await db.syncOps.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe('put');
    expect(rows[0].opId).toBe(ocrPatch.opId);
    expect(rows[0].value).toMatchObject({
      ...(movedPut.value as Record<string, unknown>),
      cluster_id: 'ov-c',
      transcription: { text: 'rank(A)' },
      updatedAt: 200,
    });
  });

  it('readLatestPendingSyncOps folds queued put + newer patch into a single put with both geometry and OCR metadata', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();

    const movedPut = createSyncOperation('strokes', 'doc-1', 'stroke-read', {
      id: 'stroke-read', targetId: 'board:doc-1', points: [{ x: 260, y: -3570, p: 0.5 }], updatedAt: 100,
    }, 100);
    const ocrPatch = createSyncPatchOperation('strokes', 'doc-1', 'stroke-read', {
      id: 'stroke-read', cluster_id: 'read-c', transcription: { text: 'eigenvalue' }, updatedAt: 200,
    }, 200);
    await db.syncOps.bulkPut([movedPut, ocrPatch]);

    const latest = await readLatestPendingSyncOps(db.syncOps, 'doc-1');
    expect(latest).toHaveLength(1);
    expect(latest[0].action).toBe('put');
    expect(latest[0].timestamp).toBe(200);
    expect(latest[0].value).toMatchObject({
      ...(movedPut.value as Record<string, unknown>),
      cluster_id: 'read-c',
      transcription: { text: 'eigenvalue' },
      updatedAt: 200,
    });
  });

  it('preserves 100% of kept moved puts when a >MAX_PENDING_SYNC_OPS bulk move is followed by OCR patches', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    await db.kv.put({ key: 'workspace-sync:bulk', value: { cursor: 10, dirtySnapshots: {}, snapshotDates: {} } });

    const total = MAX_PENDING_SYNC_OPS + 50;
    const movedPuts = Array.from({ length: total }, (_, index) =>
      createSyncOperation('strokes', 'doc-bulk', `s-${index}`, {
        id: `s-${index}`, targetId: 'board:doc-bulk', points: [{ x: 260 + index, y: -3570, pressure: 0.5, timestamp: 1000 }], updatedAt: 1000 + index,
      }, 1000 + index));
    await db.syncOps.bulkPut(movedPuts);

    // Overflow compaction keeps newest MAX_PENDING_SYNC_OPS and marks endpoints unseeded for evicted puts.
    await compactPendingSyncOps(db.syncOps, db.kv);
    expect(await db.syncOps.count()).toBe(MAX_PENDING_SYNC_OPS);
    const state = (await db.kv.get('workspace-sync:bulk'))!.value as Record<string, unknown>;
    expect(state.seeded).toBe(false);
    expect(state.needsReplay).toBe(true);

    // Local OCR enqueues patches 60s later for 100 kept moved strokes -> every one must remain a put with moved geometry + OCR.
    const keptSlice = movedPuts.slice(-100);
    const ocrPatches = keptSlice.map((put, idx) => createSyncPatchOperation('strokes', 'doc-bulk', put.entityId, {
      id: put.entityId,
      cluster_id: `c-${idx}`,
      transcription: { text: `eq-${idx}` },
      updatedAt: 61_000 + idx,
    }, 61_000 + idx));
    const winners = await putCoalescedSyncOps(ocrPatches, db.syncOps);
    expect(winners).toHaveLength(100);
    for (const [idx, winner] of winners.entries()) {
      expect(winner.action).toBe('put');
      expect((winner.value as Record<string, unknown>).cluster_id).toBe(`c-${idx}`);
      expect((winner.value as Record<string, unknown>).transcription).toEqual({ text: `eq-${idx}` });
      expect((winner.value as Record<string, unknown>).compactPoints).toBeDefined();
    }
  });
});
