import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InkOSDB } from '../inkDb';
import {
  applyStrokeChanges,
  bulkPutStrokesToChunks,
  collectTargetStrokes,
  countStrokesForTargets,
  deleteStrokeFromChunks,
  deleteTargetStrokeChunks,
  getIndexedStrokeLocation,
  getStrokeById,
  manifestKey,
  migrateTargetStrokesToChunks,
  packStrokesToChunk,
  patchStrokeInChunks,
  readTargetChunkManifest,
  readViewportStrokes,
  STROKE_CHUNK_SIZE,
  streamAllStrokes,
  streamTargetStrokes,
  strokeChunkCoords,
  unpackStrokesFromChunk,
} from '../strokeChunkStore';
import type { CanvasTargetId, Stroke } from '../../types/ink';

function makeStroke(
  id: string,
  targetId: CanvasTargetId,
  minX: number,
  minY: number,
  maxX = minX + 40,
  maxY = minY + 20,
  extra: Partial<Stroke> = {},
): Stroke {
  return {
    id,
    targetId,
    layerId: 'main',
    brush: {
      id: 'gel',
      kind: 'gel',
      name: 'Gel',
      color: '#202124',
      size: 2.5,
      opacity: 1,
      smoothing: 0.3,
    },
    points: [
      { x: minX, y: minY, timestamp: 1700000000000, pressure: 0.4, tiltX: -12, tiltY: 18 },
      { x: (minX + maxX) / 2, y: (minY + maxY) / 2, timestamp: 1700000000016, pressure: 0.65, tiltX: -6, tiltY: 9 },
      { x: maxX, y: maxY, timestamp: 1700000000032, pressure: 0.5, tiltX: 0, tiltY: 0 },
    ],
    bbox: { minX, minY, maxX, maxY },
    cluster_id: null,
    dirty: false,
    createdAt: 100,
    updatedAt: 200,
    ...extra,
  };
}

describe('strokeChunkStore', () => {
  let db: InkOSDB;

  beforeEach(async () => {
    db = new InkOSDB(`stroke-chunk-test-${Math.random().toString(36).slice(2)}`);
    await db.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    db.close();
    await db.delete();
  });

  it('packs and unpacks binary Float32Array point geometry with metadata and timestamp fidelity', () => {
    const targetId: CanvasTargetId = 'board:pack';
    const strokes = [
      makeStroke('s-1', targetId, 10, 20, 50, 40),
      makeStroke('s-2', targetId, -300.5, 412.25, -200.5, 512.25, {
        cluster_id: 'cluster-1',
        transcription: {
          clusterId: 'cluster-1',
          text: 'hello',
          strokeIds: ['s-1', 's-2'],
        } as unknown as Stroke['transcription'],
      }),
    ];

    const record = packStrokesToChunk(targetId, 0, 0, strokes, 12345);
    expect(record.pointsBuffer).toBeInstanceOf(ArrayBuffer);
    expect(record.pointsBuffer.byteLength).toBe(6 * 6 * 4); // 6 total points * 6 float32s * 4 bytes
    expect(record.strokeCount).toBe(2);
    expect(record.bounds).toEqual({ minX: -300.5, minY: 20, maxX: 50, maxY: 512.25 });

    const unpacked = unpackStrokesFromChunk(record);
    expect(unpacked).toHaveLength(2);
    expect(unpacked[0]).toEqual(strokes[0]);
    expect(unpacked[1].points).toEqual(strokes[1].points);
    expect(unpacked[1].transcription).toMatchObject({ clusterId: 'cluster-1', text: 'hello' });
    expect('strokeIds' in (unpacked[1].transcription ?? {})).toBe(false);
  });

  it('assigns deterministic 2048x2048 chunk coordinates including negative coordinates', () => {
    expect(STROKE_CHUNK_SIZE).toBe(2048);
    expect(strokeChunkCoords({ minX: 0, minY: 0, maxX: 100, maxY: 100 })).toEqual({ chunkX: 0, chunkY: 0 });
    expect(strokeChunkCoords({ minX: 2047.9, minY: 2047.9, maxX: 3000, maxY: 3000 })).toEqual({ chunkX: 0, chunkY: 0 });
    expect(strokeChunkCoords({ minX: 2048, minY: 4096, maxX: 2100, maxY: 4200 })).toEqual({ chunkX: 1, chunkY: 2 });
    expect(strokeChunkCoords({ minX: -1, minY: -2049, maxX: 10, maxY: -2000 })).toEqual({ chunkX: -1, chunkY: -2 });
  });

  it('resolves large cross-boundary strokes via the per-target chunk-bounds manifest', async () => {
    const targetId: CanvasTargetId = 'board:giant';
    // Giant stroke anchored in chunk (0, 0) spanning all the way into chunk (2, 1)
    const giant = makeStroke('giant', targetId, 100, 100, 5000, 2600);
    const farAway = makeStroke('far', targetId, 20000, 20000, 20050, 20050);

    await bulkPutStrokesToChunks(db, [giant, farAway]);

    const manifest = await readTargetChunkManifest(db, targetId);
    expect(manifest).toBeDefined();
    expect(manifest?.chunks['0,0']?.bounds).toEqual({ minX: 100, minY: 100, maxX: 5000, maxY: 2600 });
    expect((await db.kv.get(manifestKey(targetId)))?.value).toEqual(manifest);

    // Viewport sits in chunk (2, 1) where no chunk origin exists, yet giant stroke intersects it
    const res = await readViewportStrokes(db, targetId, { minX: 4200, minY: 2200, maxX: 4800, maxY: 2500 });
    expect(res.strokes.map((s) => s.id)).toEqual(['giant']);
    expect([...res.loadedChunks.keys()]).toEqual(['0,0']);
  });

  it('rewrites only dirty chunks on incremental edits and leaves untouched chunks unmodified', async () => {
    const targetId: CanvasTargetId = 'board:dirty';
    const s0 = makeStroke('s-0', targetId, 10, 10);
    const s1 = makeStroke('s-1', targetId, 100, 100);
    const sFar = makeStroke('s-far', targetId, 10240, 10240);
    await bulkPutStrokesToChunks(db, [s0, s1, sFar]);

    const beforeFar = await db.stroke_chunks.get([targetId, 5, 5]);
    expect(beforeFar).toBeDefined();

    const bulkPutSpy = vi.spyOn(db.stroke_chunks, 'bulkPut');
    const updatedS0 = { ...s0, updatedAt: 999 };
    await applyStrokeChanges(db, new Map([[updatedS0.id, updatedS0]]));

    // Only chunk (0, 0) should be rewritten; chunk (5, 5) must remain untouched
    expect(bulkPutSpy).toHaveBeenCalledTimes(1);
    const written = bulkPutSpy.mock.calls[0][0];
    expect(written).toHaveLength(1);
    expect([written[0].chunkX, written[0].chunkY]).toEqual([0, 0]);

    const afterFar = await db.stroke_chunks.get([targetId, 5, 5]);
    expect(afterFar?.updatedAt).toBe(beforeFar?.updatedAt);
    expect(await getStrokeById(db, 's-0')).toEqual(updatedS0);
    expect(await getStrokeById(db, 's-far')).toEqual(sFar);
  });

  it('moves strokes cleanly across chunks, deletes emptied chunks, and keeps O(1) location index accurate', async () => {
    const targetId: CanvasTargetId = 'board:move';
    const original = makeStroke('mover', targetId, 50, 50);
    await bulkPutStrokesToChunks(db, [original]);
    expect(getIndexedStrokeLocation(db, 'mover')).toEqual({ targetId, chunkX: 0, chunkY: 0 });
    expect(await db.stroke_chunks.count()).toBe(1);

    // Move to chunk (3, -1)
    const moved = makeStroke('mover', targetId, 6500, -100, 6550, -50);
    await applyStrokeChanges(db, new Map([[moved.id, moved]]));

    expect(await db.stroke_chunks.get([targetId, 0, 0])).toBeUndefined();
    expect(await db.stroke_chunks.get([targetId, 3, -1])).toBeDefined();
    expect(getIndexedStrokeLocation(db, 'mover')).toEqual({ targetId, chunkX: 3, chunkY: -1 });
    expect(await getStrokeById(db, 'mover')).toEqual(moved);

    // Patch in place
    const patched = await patchStrokeInChunks(db, 'mover', (s) => ({ ...s, cluster_id: 'c-42' }));
    expect(patched?.cluster_id).toBe('c-42');
    expect((await getStrokeById(db, 'mover'))?.cluster_id).toBe('c-42');

    // Delete removes the chunk completely
    await deleteStrokeFromChunks(db, 'mover', targetId);
    expect(await db.stroke_chunks.count()).toBe(0);
    expect(await getStrokeById(db, 'mover')).toBeUndefined();
    expect((await readTargetChunkManifest(db, targetId))?.totalStrokes).toBe(0);
  });

  it('supports transparent dual-read and verified zero-loss background migration from legacy db.strokes', async () => {
    const targetId: CanvasTargetId = 'board:legacy-mig';
    const legacyRows = [
      makeStroke('leg-1', targetId, 10, 10),
      makeStroke('leg-2', targetId, 2500, 2500),
      makeStroke('leg-3', targetId, -3000, 500),
    ];
    await db.strokes.bulkPut(legacyRows);

    // Dual-read works before migration
    expect((await collectTargetStrokes(db, targetId)).map((s) => s.id).sort()).toEqual(['leg-1', 'leg-2', 'leg-3']);
    expect(await getStrokeById(db, 'leg-2', targetId)).toEqual(legacyRows[1]);
    expect(await countStrokesForTargets(db, [targetId])).toBe(3);

    // Migrate in small batches of 2
    const result = await migrateTargetStrokesToChunks(db, targetId, { batchSize: 2 });
    expect(result.migratedCount).toBe(3);
    expect(result.chunkCount).toBe(3);
    expect(result.alreadyMigrated).toBe(false);

    // Legacy rows are deleted ONLY after chunk commit & verification
    expect(await db.strokes.where('targetId').equals(targetId).count()).toBe(0);
    expect(await db.stroke_chunks.where('targetId').equals(targetId).count()).toBe(3);
    const manifest = await readTargetChunkManifest(db, targetId);
    expect(manifest?.migrated).toBe(true);
    expect(manifest?.totalStrokes).toBe(3);

    // Streaming all strokes returns all 3 without duplicates
    const streamed: Stroke[] = [];
    await streamAllStrokes(db, (s) => streamed.push(s));
    expect(streamed.map((s) => s.id).sort()).toEqual(['leg-1', 'leg-2', 'leg-3']);

    // Deleting target chunks removes both chunks and manifest
    await deleteTargetStrokeChunks(db, [targetId]);
    expect(await db.stroke_chunks.count()).toBe(0);
    expect(await readTargetChunkManifest(db, targetId)).toBeUndefined();
  });

  it('preserves legacy db.strokes rows if migration verification fails (zero data loss)', async () => {
    const targetId: CanvasTargetId = 'board:fail-mig';
    const legacyRows = [makeStroke('safe-1', targetId, 10, 10), makeStroke('safe-2', targetId, 20, 20)];
    await db.strokes.bulkPut(legacyRows);

    // Simulate a chunk write failure mid-migration
    vi.spyOn(db.stroke_chunks, 'bulkPut').mockRejectedValueOnce(new Error('Simulated quota error'));
    await expect(migrateTargetStrokesToChunks(db, targetId, { batchSize: 2 })).rejects.toThrow('Simulated quota error');

    // Legacy rows must still be completely intact
    expect(await db.strokes.where('targetId').equals(targetId).count()).toBe(2);
    const collected: Stroke[] = [];
    await streamTargetStrokes(db, targetId, (s) => collected.push(s));
    expect(collected.map((s) => s.id).sort()).toEqual(['safe-1', 'safe-2']);
  });
});
