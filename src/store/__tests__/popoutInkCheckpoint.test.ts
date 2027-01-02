// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { createSyncOperation } from '../../sync/syncClient';
import type { Stroke } from '../../types/ink';
import { markPopoutBatchCommitted, readPopoutInkCheckpoint, writePopoutInkCheckpoint } from '../popoutInkCheckpoint';

const checkpoint = { winId: 'popout-checkpoint', writerId: 'checkpoint-test', revision: 1 };
const targetId = 'board:checkpoint-board';
const stroke: Stroke = {
  id: 'checkpoint-stroke', targetId, layerId: 'annotation',
  points: [{ x: 3, y: 6, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
  bbox: { minX: 2, minY: 5, maxX: 4, maxY: 7 }, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
};

describe('Web popout ink checkpoint', () => {
  beforeEach(async () => {
    localStorage.clear();
    await inkDb.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await inkDb.delete();
  });

  it('replays buffered strokes and their sync operations exactly once', async () => {
    const op = createSyncOperation('strokes', 'checkpoint-board', stroke.id, stroke, 10);
    writePopoutInkCheckpoint(checkpoint, [{ revision: 1, ops: [op], targetIds: [targetId] }]);
    expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
    const recovered = await readPopoutInkCheckpoint(checkpoint.winId);
    expect(recovered.targets.get(targetId)).toBe('checkpoint-board');
    expect(await inkDb.strokes.get(stroke.id)).toEqual({ ...stroke, updatedAt: 10 });
    expect(await inkDb.syncOps.get(op.opId)).toEqual({ ...op, value: { ...op.value as object, updatedAt: 10 } });
    expect((await readPopoutInkCheckpoint(checkpoint.winId)).targets.size).toBe(0);
    expect(await inkDb.syncOps.count()).toBe(1);
  });

  it('keeps a newer acknowledged edit when recovering an obsolete checkpoint', async () => {
    const outdated = createSyncOperation('strokes', 'checkpoint-board', stroke.id, stroke, 10);
    const newer = { ...stroke, updatedAt: 20 };
    await inkDb.strokes.put(newer);
    await inkDb.kv.put({ key: 'workspace-sync:checkpoint-endpoint', value: { seeded: true } });
    await inkDb.syncVersions.put({ key: `checkpoint-endpoint:strokes:${stroke.id}`, opId: 'acked', timestamp: 20 });
    writePopoutInkCheckpoint(checkpoint, [{ revision: 1, ops: [outdated], targetIds: [targetId] }]);

    await readPopoutInkCheckpoint(checkpoint.winId);

    expect(await inkDb.strokes.get(stroke.id)).toEqual(newer);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('skips a committed revision and applies a newer deletion', async () => {
    const outdated = createSyncOperation('strokes', 'checkpoint-board', stroke.id, stroke);
    const newer = { ...stroke, updatedAt: 2 };
    await inkDb.strokes.put(newer);
    await markPopoutBatchCommitted(checkpoint);
    writePopoutInkCheckpoint(checkpoint, [{ revision: 1, ops: [outdated], targetIds: [targetId] }]);
    await readPopoutInkCheckpoint(checkpoint.winId);
    expect(await inkDb.strokes.get(stroke.id)).toEqual(newer);
    expect(await inkDb.syncOps.get(outdated.opId)).toBeUndefined();

    const deletion = createSyncOperation('strokes', 'checkpoint-board', stroke.id);
    writePopoutInkCheckpoint(checkpoint, [{ revision: 2, ops: [deletion], targetIds: [targetId] }]);
    expect((await readPopoutInkCheckpoint(checkpoint.winId)).targets.get(targetId)).toBe('checkpoint-board');
    expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
    expect(await inkDb.syncOps.get(deletion.opId)).toEqual(deletion);
  });

  it('returns committed targets even if post-commit localStorage cleanup throws', async () => {
    const op = createSyncOperation('strokes', 'checkpoint-board', stroke.id, stroke, 10);
    writePopoutInkCheckpoint(checkpoint, [{ revision: 1, ops: [op], targetIds: [targetId] }]);

    const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('Blocked in private mode', 'SecurityError');
    });

    const recovered = await readPopoutInkCheckpoint(checkpoint.winId);
    expect(removeItem).toHaveBeenCalledOnce();
    expect(recovered.targets.get(targetId)).toBe('checkpoint-board');
    expect(await inkDb.strokes.get(stroke.id)).toEqual({ ...stroke, updatedAt: 10 });
    expect(await inkDb.syncOps.get(op.opId)).toEqual({ ...op, value: { ...op.value as object, updatedAt: 10 } });
  });

  it('returns empty recovery result when initial localStorage.getItem throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked in private mode', 'SecurityError');
    });
    const recovered = await readPopoutInkCheckpoint(checkpoint.winId);
    expect(recovered.targets.size).toBe(0);
    expect(recovered.workspaceIds.size).toBe(0);
  });
});
