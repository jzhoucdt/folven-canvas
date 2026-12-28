import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasStrokeIndex } from '../../canvas/canvasStrokeIndex';
import { inkDb } from '../../db/inkDb';
import {
  bulkPutStrokesToChunks,
  collectTargetStrokes,
  getStrokeById,
  STROKE_CHUNK_SIZE,
} from '../../db/strokeChunkStore';
import { newDocument } from '../library';
import { getStrokeChunkManager, resetStrokeChunkManager, viewportWorldBounds } from '../strokeChunkManager';
import { useInkStore } from '../useInkStore';
import type { CanvasTargetId, Stroke } from '../../types/ink';

function makeStroke(
  id: string,
  targetId: CanvasTargetId,
  x: number,
  y: number,
  updatedAt = 100,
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
      size: 2,
      opacity: 1,
      smoothing: 0.3,
    },
    points: [
      { x, y, timestamp: updatedAt, pressure: 0.5, tiltX: 0, tiltY: 0 },
      { x: x + 20, y: y + 10, timestamp: updatedAt + 10, pressure: 0.5, tiltX: 0, tiltY: 0 },
    ],
    bbox: { minX: x, minY: y, maxX: x + 20, maxY: y + 10 },
    cluster_id: null,
    dirty: false,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe('spatial chunk viewport-first hydration and LRU eviction', () => {
  beforeEach(async () => {
    resetStrokeChunkManager(inkDb);
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetStrokeChunkManager(inkDb);
    await useInkStore.getState().flushPersistence();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.delete();
  });

  it('hydrates <10% of strokes on initial open of a 100,000-stroke multi-chunk board and loads more on pan/zoom', async () => {
    const wsId = 'mega-board';
    const targetId: CanvasTargetId = `board:${wsId}`;
    const baseDoc = newDocument('board', 'Mega Board', wsId);
    const doc = {
      ...baseDoc,
      readingState: { ...baseDoc.readingState, page: 1, zoom: 1, cameraX: 0, cameraY: 0 },
    };
    await inkDb.documents.put(doc);

    // Build 100,000 strokes spread evenly across a 5x5 grid of 2048x2048 chunks (4,000 strokes per chunk)
    const grid = 5;
    const perChunk = 4_000;
    const totalStrokes = grid * grid * perChunk; // 100,000
    const allStrokes: Stroke[] = new Array(totalStrokes);
    let idx = 0;
    for (let cy = 0; cy < grid; cy++) {
      for (let cx = 0; cx < grid; cx++) {
        const baseX = cx * STROKE_CHUNK_SIZE + 50;
        const baseY = cy * STROKE_CHUNK_SIZE + 50;
        for (let i = 0; i < perChunk; i++) {
          allStrokes[idx++] = makeStroke(`s-${cx}-${cy}-${i}`, targetId, baseX + (i % 100), baseY + Math.floor(i / 100), idx);
        }
      }
    }
    await bulkPutStrokesToChunks(inkDb, allStrokes);

    // Cold open workspace: only chunk (0, 0) intersects the default camera (0, 0) viewport
    await useInkStore.getState().hydrateWorkspace(wsId);

    const hydrated = useInkStore.getState().strokesByTarget[targetId] ?? [];
    expect(hydrated.length).toBe(perChunk);
    expect(hydrated.length / totalStrokes).toBeLessThan(0.1); // 4% < 10%
    expect(useInkStore.getState().hydratedWorkspaceIds).toContain(wsId);

    // Pan to chunk (4, 4) -> loads chunk (4, 4) on demand without duplicating chunk (0, 0)
    const distantViewport = viewportWorldBounds({ x: -4 * STROKE_CHUNK_SIZE, y: -4 * STROKE_CHUNK_SIZE, zoom: 1 }, 1200, 800);
    await useInkStore.getState().syncViewportChunks(targetId, distantViewport, { prefetchAdjacent: false });

    const afterPan = useInkStore.getState().strokesByTarget[targetId] ?? [];
    expect(afterPan.length).toBe(perChunk * 2);
    expect(afterPan.some((s) => s.id === 's-4-4-0')).toBe(true);
    expect(afterPan.some((s) => s.id === 's-0-0-0')).toBe(true);
  }, 30_000);

  it('prefetches adjacent chunks on idle when prefetchAdjacent is enabled', async () => {
    const wsId = 'prefetch-board';
    const targetId: CanvasTargetId = `board:${wsId}`;
    const baseDoc = newDocument('board', 'Prefetch Board', wsId);
    const doc = {
      ...baseDoc,
      readingState: { ...baseDoc.readingState, page: 1, zoom: 1, cameraX: 0, cameraY: 0 },
    };
    await inkDb.documents.put(doc);
    await bulkPutStrokesToChunks(inkDb, [
      makeStroke('center', targetId, 100, 100),
      makeStroke('east', targetId, STROKE_CHUNK_SIZE + 100, 100),
      makeStroke('far-away', targetId, STROKE_CHUNK_SIZE * 5 + 100, STROKE_CHUNK_SIZE * 5 + 100),
    ]);

    await useInkStore.getState().hydrateWorkspace(wsId);
    expect((useInkStore.getState().strokesByTarget[targetId] ?? []).map((s) => s.id)).toEqual(['center']);

    // Wait for idle prefetch of adjacent 1-chunk ring
    await vi.waitFor(() => {
      const ids = (useInkStore.getState().strokesByTarget[targetId] ?? []).map((s) => s.id);
      expect(ids).toContain('east');
    });
    const ids = (useInkStore.getState().strokesByTarget[targetId] ?? []).map((s) => s.id);
    expect(ids).not.toContain('far-away');
  });

  it('evicts off-screen chunks over budget while protecting unflushed edits and active erase sessions', async () => {
    const wsId = 'evict-board';
    const targetId: CanvasTargetId = `board:${wsId}`;
    const baseDoc = newDocument('board', 'Evict Board', wsId);
    const doc = {
      ...baseDoc,
      readingState: { ...baseDoc.readingState, page: 1, zoom: 1, cameraX: 0, cameraY: 0 },
    };
    await inkDb.documents.put(doc);

    // Create 4 distant chunks
    await bulkPutStrokesToChunks(inkDb, [
      makeStroke('c0', targetId, 100, 100, 1),
      makeStroke('c3', targetId, STROKE_CHUNK_SIZE * 3 + 100, 100, 2),
      makeStroke('c6', targetId, STROKE_CHUNK_SIZE * 6 + 100, 100, 3),
      makeStroke('c9', targetId, STROKE_CHUNK_SIZE * 9 + 100, 100, 4),
    ]);

    const manager = getStrokeChunkManager(inkDb);
    // Tighten budget to force eviction when >2 strokes are resident
    manager.maxResidentStrokes = 2;
    manager.maxResidentBytes = 100 * 1024 * 1024;

    await useInkStore.getState().hydrateWorkspace(wsId);
    await useInkStore.getState().syncViewportChunks(
      targetId,
      viewportWorldBounds({ x: -STROKE_CHUNK_SIZE * 3, y: 0, zoom: 1 }, 1000, 800),
      { prefetchAdjacent: false },
    );

    // Add an unflushed local edit in chunk (3, 0) — must NOT be evicted
    const dirtyStroke = makeStroke('dirty-in-c3', targetId, STROKE_CHUNK_SIZE * 3 + 200, 200, 50);
    useInkStore.getState().addStroke(dirtyStroke);

    // Pan to chunk (9, 0), triggering eviction of off-screen chunks
    await useInkStore.getState().syncViewportChunks(
      targetId,
      viewportWorldBounds({ x: -STROKE_CHUNK_SIZE * 9, y: 0, zoom: 1 }, 1000, 800),
      { prefetchAdjacent: false },
    );

    const residentIds = (useInkStore.getState().strokesByTarget[targetId] ?? []).map((s) => s.id);
    // Chunk (9, 0) is active viewport -> kept
    expect(residentIds).toContain('c9');
    // Chunk (3, 0) has unflushed dirty edit -> protected!
    expect(residentIds).toContain('dirty-in-c3');
    // Chunk (0, 0) is off-screen and clean -> evicted
    expect(residentIds).not.toContain('c0');

    // Now test active eraseSession protection: start an erase session on targetId
    await useInkStore.getState().flushPersistence();
    useInkStore.getState().beginEraseSession(targetId);
    await useInkStore.getState().syncViewportChunks(
      targetId,
      viewportWorldBounds({ x: -STROKE_CHUNK_SIZE * 6, y: 0, zoom: 1 }, 1000, 800),
      { prefetchAdjacent: false },
    );
    const duringEraseIds = (useInkStore.getState().strokesByTarget[targetId] ?? []).map((s) => s.id);
    // While erase session is active on targetId, nothing on targetId may be evicted
    expect(duringEraseIds).toContain('c9');
    expect(duringEraseIds).toContain('c6');
    useInkStore.getState().cancelEraseSession(targetId);
  });

  it('supports incremental CanvasStrokeIndex attachChunk/detachChunk without full rebuilds', () => {
    const targetId: CanvasTargetId = 'board:idx';
    const chunkA = [makeStroke('a1', targetId, 10, 10), makeStroke('a2', targetId, 50, 50)];
    const chunkB = [makeStroke('b1', targetId, 3000, 10), makeStroke('b2', targetId, 3050, 50)];

    const index = new CanvasStrokeIndex();
    index.setSource(chunkA);
    expect(index.index.queryViewport({ minX: 0, minY: 0, maxX: 5000, maxY: 500 }).map((s) => s.id)).toEqual(['a1', 'a2']);

    index.attachChunk(chunkB);
    expect(index.index.queryViewport({ minX: 2900, minY: 0, maxX: 3200, maxY: 200 }).map((s) => s.id)).toEqual(['b1', 'b2']);
    expect(index.index.queryViewport({ minX: 0, minY: 0, maxX: 200, maxY: 200 }).map((s) => s.id)).toEqual(['a1', 'a2']);

    index.detachChunk(['a1', 'a2']);
    expect(index.index.queryViewport({ minX: 0, minY: 0, maxX: 200, maxY: 200 })).toEqual([]);
    expect(index.index.queryViewport({ minX: 2900, minY: 0, maxX: 3200, maxY: 200 }).map((s) => s.id)).toEqual(['b1', 'b2']);
  });

  it('preserves undo/redo, z-order stability, and persistence across reload with chunked storage', async () => {
    const wsId = 'undo-reload';
    const targetId: CanvasTargetId = `board:${wsId}`;
    const baseDoc = newDocument('board', 'Undo Reload', wsId);
    const doc = {
      ...baseDoc,
      readingState: { ...baseDoc.readingState, page: 1, zoom: 1, cameraX: 0, cameraY: 0 },
    };
    await inkDb.documents.put(doc);
    await useInkStore.getState().hydrateWorkspace(wsId);

    const s1 = makeStroke('z1', targetId, 10, 10, 10);
    const s2 = makeStroke('z2', targetId, 30, 30, 20);
    const s3 = makeStroke('z3', targetId, STROKE_CHUNK_SIZE * 2 + 10, 10, 30);

    useInkStore.getState().addStroke(s1);
    useInkStore.getState().addStroke(s2);
    useInkStore.getState().addStroke(s3);
    expect(useInkStore.getState().strokesByTarget[targetId].map((s) => s.id)).toEqual(['z1', 'z2', 'z3']);

    useInkStore.getState().undo(targetId);
    expect(useInkStore.getState().strokesByTarget[targetId].map((s) => s.id)).toEqual(['z1', 'z2']);

    useInkStore.getState().redo(targetId);
    expect(useInkStore.getState().strokesByTarget[targetId].map((s) => s.id)).toEqual(['z1', 'z2', 'z3']);

    await useInkStore.getState().flushPersistence();
    expect((await collectTargetStrokes(inkDb, targetId)).map((s) => s.id).sort()).toEqual(['z1', 'z2', 'z3']);
    expect(await getStrokeById(inkDb, 'z3', targetId)).toMatchObject({
      id: 'z3',
      targetId,
      points: s3.points,
      bbox: s3.bbox,
    });

    // Reload from scratch
    resetStrokeChunkManager(inkDb);
    useInkStore.setState(useInkStore.getInitialState(), true);
    await useInkStore.getState().hydrateWorkspace(wsId);
    expect(useInkStore.getState().strokesByTarget[targetId].map((s) => s.id)).toEqual(['z1', 'z2']);

    // Pan to chunk (2, 0) to load z3
    await useInkStore.getState().syncViewportChunks(
      targetId,
      viewportWorldBounds({ x: -STROKE_CHUNK_SIZE * 2, y: 0, zoom: 1 }, 1000, 800),
      { prefetchAdjacent: false },
    );
    expect(useInkStore.getState().strokesByTarget[targetId].map((s) => s.id)).toEqual(['z1', 'z2', 'z3']);
  });
});
