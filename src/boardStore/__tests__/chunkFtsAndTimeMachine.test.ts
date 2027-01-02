// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fts from '../../db/ftsIndex';
import { inkDb } from '../../db/inkDb';
import { FTS_INDEX_DEBOUNCE_MS, useWorkspaceIndex } from '../../db/workspaceIndex';
import { hashStrokeIds } from '../../engine/transcriptionFingerprint';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId, Stroke } from '../../types/ink';
import { registerChunkStoreEngine, waitForChunkTarget } from '../chunkClientBridge';
import { synchronizeChunkFts } from '../chunkFtsIndex';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import { FCHK_CHUNK_SIZE } from '../fchkCodec';
import { setChunkedBoardEngineEnabledForTests } from '../featureFlags';
import { newDocument } from '../../store/library';
import { captureWorkspaceSnapshot, createTimeMachineChunkViewport, loadWorkspaceSnapshot, restoreWorkspaceSnapshot } from '../../store/timeMachine';
import { captureChunkSnapshot, diffChunkSnapshots, restoreChunkSnapshot } from '../chunkTimeMachine';

const ftsTargetId = 'board:chunk-fts';

function ftsStroke(id: string, cell: number, clusterId: string, text?: string): Stroke {
  const x = cell * FCHK_CHUNK_SIZE + 5;
  const bbox = { minX: x - 1, minY: 4, maxX: x + 1, maxY: 6 };
  return {
    id, targetId: ftsTargetId, layerId: 'tool:gel', cluster_id: clusterId, dirty: false, createdAt: 1, updatedAt: 1, bbox,
    points: [{ x, y: 5, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 }],
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
    transcription: text ? { clusterId, text, source: 'local-ocr', updatedAt: 1, bbox } : undefined,
  };
}

function createFtsEngine() {
  const files = new Map<string, Uint8Array>();
  const read = vi.fn(async (key: string) => files.get(key)?.slice());
  const engine = new ChunkStoreEngine({ targetId: ftsTargetId, adapter: {
    read,
    async writeAtomic(key: string, payload: Uint8Array) { files.set(key, payload.slice()); },
    async remove(key: string) { files.delete(key); },
  } });
  return { engine, read };
}

describe('chunk FTS', () => {
  beforeEach(() => {
    setChunkedBoardEngineEnabledForTests(true);
  });

  afterEach(async () => {
    cleanup();
    useInkStore.setState(useInkStore.getInitialState(), true);
    setChunkedBoardEngineEnabledForTests(undefined);
    vi.restoreAllMocks();
    vi.useRealTimers();
    await Promise.all([inkDb.chunkFts.clear(), inkDb.chunkFtsTerms.clear(), inkDb.ftsEntries.clear()]);
  });

  it('follows workspace registration and commit keys and indexes OCR without reading partial legacy arrays', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const replaceTarget = vi.spyOn(fts, 'replaceTargetFts');
    const { engine, read } = createFtsEngine();
    const first = ftsStroke('a', 0, 'alpha', 'initial alpha');
    const second = ftsStroke('b', 1, 'beta', 'persistent beta');
    const legacy = ftsStroke('legacy', 0, 'legacy', 'stale partial');
    await fts.indexFtsEntries(fts.handwritingFtsEntries(ftsTargetId, [legacy]));
    await engine.createStrokes([first, second]);
    engine.evictAllResident();
    renderHook(() => useWorkspaceIndex(true));
    const unregister = registerChunkStoreEngine(engine);
    try {
      useInkStore.setState({ strokesByTarget: { [ftsTargetId]: [legacy] } });
      await vi.advanceTimersByTimeAsync(FTS_INDEX_DEBOUNCE_MS);
      await vi.waitFor(async () => expect(await fts.searchFts('persistent')).toHaveLength(1));
      expect(read).toHaveBeenCalledTimes(2);
      expect(engine.residentChunkCount).toBe(0);
      expect(await fts.searchFts('stale')).toHaveLength(0);

      const decoded = (await engine.getStroke(first.id))!;
      const undoTop = engine.undoManager.undoTop;
      expect(useInkStore.getState().saveLocalTranscription([decoded], { ...decoded.transcription!, text: 'revised alpha' })).toBe(true);
      await waitForChunkTarget(ftsTargetId);
      expect(engine.undoManager.undoTop).toBe(undoTop);
      engine.evictAllResident();
      read.mockClear();
      await vi.advanceTimersByTimeAsync(FTS_INDEX_DEBOUNCE_MS);
      await vi.waitFor(async () => expect(await fts.searchFts('revised')).toHaveLength(1));
      expect(await fts.searchFts('initial')).toHaveLength(0);
      expect(read).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('-0,0-'));

      await engine.deleteStroke(first.id);
      engine.evictAllResident();
      read.mockClear();
      await vi.advanceTimersByTimeAsync(FTS_INDEX_DEBOUNCE_MS);
      await vi.waitFor(async () => expect(await fts.searchFts('revised')).toHaveLength(0));
      unregister();
      expect(await fts.searchFts('persistent')).toHaveLength(1);
      expect(read).not.toHaveBeenCalled();
      expect(replaceTarget).not.toHaveBeenCalled();
      setChunkedBoardEngineEnabledForTests(false);
      expect(await fts.searchFts('stale')).toHaveLength(1);
      expect(await fts.searchFts('persistent')).toHaveLength(0);
    } finally {
      unregister();
    }
  });

  it('validates a spanning OCR cluster against persisted membership after one chunk changes', async () => {
    const { engine, read } = createFtsEngine();
    const left = ftsStroke('left', 0, 'shared', 'spanning transcription');
    const right = ftsStroke('right', 1, 'shared');
    const outside = ftsStroke('outside', 2, 'outside', 'unrelated');
    left.transcription = { ...left.transcription!, strokeCount: 2, strokeHash: hashStrokeIds([left.id, right.id]) };
    await engine.createStrokes([left, right, outside]);
    engine.evictAllResident();
    expect(await synchronizeChunkFts(engine)).toBe(true);
    expect(await fts.searchFts('spanning')).toHaveLength(1);
    const untouched = await inkDb.chunkFts.where('[targetId+chunkKey]').equals([ftsTargetId, '0,0']).toArray();

    await engine.deleteStroke(right.id);
    engine.evictAllResident();
    read.mockClear();
    expect(await synchronizeChunkFts(engine, { keys: ['1,0'] })).toBe(true);
    expect(await fts.searchFts('spanning')).toHaveLength(0);
    expect(await fts.searchFts('unrelated')).toHaveLength(1);
    expect(await inkDb.chunkFts.where('[targetId+chunkKey]').equals([ftsTargetId, '0,0']).toArray()).toEqual(untouched);
    expect(read).not.toHaveBeenCalled();

    await engine.undo();
    engine.evictAllResident();
    read.mockClear();
    expect(await synchronizeChunkFts(engine, { keys: ['1,0'] })).toBe(true);
    expect(await fts.searchFts('spanning')).toHaveLength(1);
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('-1,0-'));
  });

  it('continues a common prefix across posting pages while applying visibility and limit', async () => {
    const { engine, read } = createFtsEngine();
    await engine.createStrokes(Array.from({ length: 130 }, (_, i) => ftsStroke(`match-${i}`, 0, `match-${i}`, 'shared 文本')));
    engine.evictAllResident();
    expect(await synchronizeChunkFts(engine)).toBe(true);
    const postings = await inkDb.chunkFtsTerms.where('[term+targetId+chunkKey+entryKey]')
      .between(['shared'], ['shared\uffff'], false, false).toArray();
    const { clusterId } = postings[postings.length - 1];
    read.mockClear();
    expect(await fts.searchFts('shar 文', { limit: 1, visible: (entry) => entry.clusterId === clusterId }))
      .toEqual([expect.objectContaining({ clusterId, text: 'shared 文本' })]);
    expect(read).not.toHaveBeenCalled();
  });
});

const targetId: CanvasTargetId = 'board:chunk-time-machine';

function timeMachineStroke(id: string, x: number, end = x + 20): Stroke {
  return {
    id, targetId, layerId: 'tool:gel', cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 2, opacity: 1, smoothing: 0.4 },
    bbox: { minX: x - 1, minY: 49, maxX: end + 1, maxY: 51 },
    points: [x, end].map((px, timestamp) => ({ x: px, y: 50, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp })),
  };
}

function timeMachineEngine(id: CanvasTargetId = targetId) {
  const storage = new Map<string, Uint8Array>();
  const read = vi.fn(async (key: string) => storage.get(key)?.slice());
  const write = vi.fn(async (key: string, bytes: Uint8Array) => { storage.set(key, bytes.slice()); });
  const engine = new ChunkStoreEngine({ targetId: id, maxResidentChunks: 1, adapter: {
    read,
    writeAtomic: write,
    async remove(key: string) { storage.delete(key); },
  } });
  return { engine, read, write, storage };
}

describe('chunk Time Machine', () => {
  it('deduplicates captures, diffs hashes with no reads and restores only differing homes under eviction', async () => {
    const { engine, read } = timeMachineEngine();
    const stored = new Map<string, Uint8Array>();
    const blobStore = {
      has: async (hash: string) => stored.has(hash),
      read: vi.fn(async (hash: string) => stored.get(hash)?.slice()),
      write: vi.fn(async (hash: string, bytes: Uint8Array) => { stored.set(hash, bytes.slice()); }),
    };
    const fullRead = vi.spyOn(engine, 'getAllStrokes').mockImplementation(() => { throw new Error('Full geometry load'); });
    const moving = timeMachineStroke('moving', 1200);
    await engine.createStrokes([timeMachineStroke('oversized', 100, 3150), timeMachineStroke('deleted', 120), moving,
      timeMachineStroke('stable', 3300)]);
    await engine.deleteStroke('deleted');
    engine.evictAllResident();
    read.mockClear();
    const before = await captureChunkSnapshot(engine, blobStore);
    const layerId = 'tool:gel';
    const bounds = { minX: 90, minY: 40, maxX: 1240, maxY: 60 };
    const dependencies = engine.getTileDependencies(bounds, layerId);
    expect(before).toMatchObject({ targetId, totalStrokes: 3, layerCounts: { 'tool:gel': 3 } });
    expect(Object.keys(before.chunks).sort()).toEqual(['0,0', '1,0', '3,0']);
    expect(read).toHaveBeenCalledTimes(3);
    expect(engine.residentChunkCount).toBe(0);
    read.mockClear();
    expect(await captureChunkSnapshot(engine, blobStore)).toEqual(before);
    expect(read).not.toHaveBeenCalled();
    expect(blobStore.write).toHaveBeenCalledTimes(3);

    await engine.mutateStroke('oversized', { points: timeMachineStroke('oversized', 100, 4500).points });
    await engine.mutateStroke(moving.id, { points: timeMachineStroke(moving.id, 2224).points });
    await engine.createStroke(timeMachineStroke('extra', 200));
    engine.evictAllResident();
    read.mockClear();
    const after = engine.getChunkManifest();
    expect(after.chunks['2,0'].contentHash).not.toBe(before.chunks['1,0'].contentHash);
    expect(diffChunkSnapshots(before, after)).toMatchObject({ added: ['2,0'], removed: ['1,0'], modified: ['0,0'],
      addedStrokes: 1, removedStrokes: 1, modifiedStrokesDelta: 1, totalStrokesDelta: 1,
      layerDeltas: { 'tool:gel': 1 }, oversizedChanged: true });
    expect(read).not.toHaveBeenCalled();
    expect(blobStore.read).not.toHaveBeenCalled();

    await restoreChunkSnapshot(engine, before, blobStore);
    engine.evictAllResident();
    expect(blobStore.read.mock.calls.flat().sort()).toEqual([before.chunks['0,0'].contentHash, before.chunks['1,0'].contentHash].sort());
    expect(read).not.toHaveBeenCalled();
    expect(engine.getChunkManifest()).toEqual({ ...before, committedRev: engine.currentLsn });
    expect(engine.getTileDependencies(bounds, layerId)).toEqual(dependencies);
    expect(engine.currentLsn).toBeGreaterThan(after.committedRev);
    expect(engine.hasStroke('extra')).toBe(false);
    expect(engine.hasStroke('deleted')).toBe(false);
    expect(engine.headers.get('0,0')?.tombstoneCount).toBe(1);
    expect((await engine.getStroke(moving.id))?.points).toEqual(moving.points);
    expect((await engine.queryRect({ minX: 2900, minY: 40, maxX: 3050, maxY: 60 })).map(({ id }) => id)).toEqual(['oversized']);
    expect(fullRead).not.toHaveBeenCalled();
  });

  it('keeps the committed catalog intact when staging the second changed blob fails', async () => {
    const { engine, write, storage } = timeMachineEngine();
    const saved = new Map<string, Uint8Array>();
    const blobStore = {
      has: async (hash: string) => saved.has(hash),
      read: async (hash: string) => saved.get(hash)?.slice(),
      write: async (hash: string, bytes: Uint8Array) => { saved.set(hash, bytes.slice()); },
    };
    await engine.createStrokes([timeMachineStroke('first', 100, 1800), timeMachineStroke('second', 1300)]);
    engine.evictAllResident();
    const snapshot = await captureChunkSnapshot(engine, blobStore);
    await engine.mutateStroke('first', { points: timeMachineStroke('first', 300, 2500).points });
    await engine.mutateStroke('second', { points: timeMachineStroke('second', 1500).points });
    engine.evictAllResident();
    const current = engine.getChunkManifest();
    const writes = [...storage.keys()].sort();
    write.mockImplementationOnce(async (key, bytes) => { storage.set(key, bytes.slice()); });
    write.mockRejectedValueOnce(new Error('Second chunk write failed'));
    await expect(restoreChunkSnapshot(engine, snapshot, blobStore)).rejects.toThrow('Second chunk write failed');
    expect(engine.getChunkManifest()).toEqual(current);
    expect([...storage.keys()].sort()).toEqual(writes);
    expect((await engine.getStroke('first'))?.points[0].x).toBe(300);
    expect((await engine.getStroke('second'))?.points[0].x).toBe(1500);
    expect((await engine.queryRect({ minX: 2200, minY: 40, maxX: 2300, maxY: 60 })).map(({ id }) => id)).toEqual(['first']);
  });

  it('persists chunk manifests and blobs through workspace capture, preview and restore', async () => {
    setChunkedBoardEngineEnabledForTests(true);
    useInkStore.setState(useInkStore.getInitialState(), true);
    const root = newDocument('board', 'Chunk Board', 'chunk-time-machine');
    const { engine } = timeMachineEngine(targetId);
    const canvasTarget = 'workspace-canvas:chunk-time-machine:diagram';
    const { engine: canvas } = timeMachineEngine(canvasTarget);
    const unregister = [engine, canvas, timeMachineEngine('board:foreign').engine].map((entry) => registerChunkStoreEngine(entry));
    try {
      await inkDb.documents.put(root);
      await inkDb.strokes.bulkPut([timeMachineStroke('legacy-copy', 100),
        { ...timeMachineStroke('legacy-canvas-copy', 100), targetId: canvasTarget }]);
      const empty = await captureWorkspaceSnapshot(root.id, 'manual');
      expect(Object.keys(empty.payload.chunkManifestsByTarget ?? {}).sort()).toEqual([targetId, canvasTarget].sort());
      expect(empty.summary.totalStrokes).toBe(0);
      await engine.createStrokes([timeMachineStroke('first', 100), timeMachineStroke('far', 3200)]);
      engine.evictAllResident();
      const saved = await captureWorkspaceSnapshot(root.id, 'manual');
      expect(saved.payload.strokesByTarget).toEqual({});
      expect(saved.summary.totalStrokes).toBe(2);
      const stored = await loadWorkspaceSnapshot(saved);
      const manifest = stored.payload.chunkManifestsByTarget?.[targetId];
      expect(manifest).toEqual(engine.getChunkManifest());
      expect(await inkDb.chunkBlobs.count()).toBe(2);
      await engine.mutateStroke('first', { points: timeMachineStroke('first', 150).points });
      engine.evictAllResident();
      const previewOptions = {
        workspaceId: root.id, knownLayers: new Set(['tool:gel']), resolveLayer: ({ layerId }: Stroke) => layerId,
        strokeVisible: () => true, strokeOpacity: () => 1, addedColor: '#059669', removedColor: '#DC2626',
      };
      const snapshotPreview = createTimeMachineChunkViewport(manifest!, previewOptions);
      expect((await snapshotPreview.queryTileDrawList({ minX: 90, minY: 40, maxX: 130, maxY: 60 })).map(({ id }) => id)).toEqual(['first']);
      const blobRead = vi.spyOn(inkDb.chunkBlobs, 'get');
      const tileSource = createTimeMachineChunkViewport(manifest!, { ...previewOptions, live: engine });
      const changedTile = await tileSource.queryTileDrawList({ minX: 90, minY: 40, maxX: 180, maxY: 60 }, ['tool:gel']);
      expect(changedTile.map(({ points, brush }) => [points[0].x, brush.color])).toEqual([[100, '#DC2626'], [150, '#059669']]);
      expect(blobRead).toHaveBeenCalledTimes(1);
      expect((await tileSource.queryTileDrawList({ minX: 3100, minY: 40, maxX: 3300, maxY: 60 }, ['tool:gel']))
        .map(({ id, brush }) => [id, brush.color])).toEqual([['far', '#111111']]);
      expect(blobRead).toHaveBeenCalledTimes(1);
      blobRead.mockRestore();
      const { safetySnapshot } = await restoreWorkspaceSnapshot(root.id, saved.id, 'page', targetId);
      expect(safetySnapshot.payload.strokesByTarget).toEqual({});
      expect(safetySnapshot.payload.chunkManifestsByTarget?.[targetId].chunks['0,0'].contentHash)
        .not.toBe(manifest!.chunks['0,0'].contentHash);
      engine.evictAllResident();
      expect((await engine.getStroke('first'))?.points[0].x).toBe(100);
      expect(engine.getChunkManifest()).toEqual({ ...manifest, committedRev: engine.currentLsn });
      await restoreWorkspaceSnapshot(root.id, empty.id, 'workspace');
      expect(engine.getChunkManifest()).toMatchObject({ totalStrokes: 0, chunks: {} });
      expect(await inkDb.strokes.count()).toBe(2);
    } finally {
      for (const dispose of unregister) dispose();
      setChunkedBoardEngineEnabledForTests(undefined);
      await useInkStore.getState().flushPersistence();
      await inkDb.delete();
    }
  });
});
