import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { InkOSDB } from '../../db/inkDb';
import type { Stroke } from '../../types/ink';
import { backfillTargetToFchkV2, hashCanonicalStrokes, readTargetStrokes } from '../migration';

const targetId = 'board:migration-test';

function stroke(id: string, layerId: string, x: number): Stroke {
  return {
    id, targetId, layerId, points: [{ x, y: 20, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 100 }],
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.3 },
    bbox: { minX: x - 1, minY: 19, maxX: x + 1, maxY: 21 }, cluster_id: null, dirty: false,
    createdAt: 100, updatedAt: 100,
  };
}

it('adds v13 stores, dual-reads legacy rows, and commits verified FCHK backfill', async () => {
  const db = new InkOSDB('InkOSDB-v13-migration-test');
  try {
    await db.open();
    expect(db.verno).toBe(15);
    expect(db.boardMeta.schema.indexes.map(({ name }) => name)).toEqual(['workspaceIds', 'migrationStatus']);
    expect(db.chunks.schema.indexes.map(({ name }) => name)).toEqual(['[targetId+dirtyLsn]', 'targetId']);
    const original = [stroke('a', 'ink', 10), stroke('b', 'highlighter', 1100)];
    await db.strokes.bulkPut(original);
    expect(await readTargetStrokes(db, targetId)).toEqual(original);

    const result = await backfillTargetToFchkV2(db, targetId);
    expect(result.strokeCount).toBe(2);
    expect(result.chunkCount).toBe(2);
    expect(result.canonicalHash).toBe(hashCanonicalStrokes(await readTargetStrokes(db, targetId)));
    expect((await db.boardMeta.get(targetId))?.migrationStatus).toBe('chunked');
    expect(await db.chunks.where('targetId').equals(targetId).count()).toBe(2);
    expect((await readTargetStrokes(db, targetId)).map(({ id }) => id).sort()).toEqual(['a', 'b']);
  } finally {
    db.close();
    await db.delete();
  }
});

it('rejects a tampered written FCHK blob before committing chunked migration status', async () => {
  const db = new InkOSDB('InkOSDB-v13-migration-tampered-test');
  try {
    await db.open();
    await db.strokes.bulkPut([stroke('tampered', 'ink', 10)]);
    const originalGet = db.chunkBlobs.get.bind(db.chunkBlobs);
    const getSpy = vi.spyOn(db.chunkBlobs, 'get').mockImplementation((key) => originalGet(key).then((blob) => {
      if (!blob) return blob;
      const data = blob.data.slice(0);
      new Uint8Array(data)[0] ^= 0xff;
      return { ...blob, data };
    }));

    await expect(backfillTargetToFchkV2(db, targetId)).rejects.toThrow();
    expect((await db.boardMeta.get(targetId))?.migrationStatus).not.toBe('chunked');
    getSpy.mockRestore();
  } finally {
    db.close();
    await db.delete();
  }
});
