import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CanvasStrokeIndex } from '../../canvas/canvasStrokeIndex';
import { boxCorners, translate } from '../../canvas/geometry';
import { chunkAreaStrokeIds } from '../../canvas/selection';
import { selectCanRedo, selectCanUndo, useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId, InkSelection, Stroke } from '../../types/ink';
import { registerChunkStoreEngine, waitForChunkTarget } from '../chunkClientBridge';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import { setChunkedBoardEngineEnabledForTests } from '../featureFlags';

const targetId: CanvasTargetId = 'board:chunk-client';
const empty: InkSelection = { strokes: [], notes: [], images: [], clips: [], pageFrames: [] };
const get = useInkStore.getState;

function line(id: string, x = 100, y = 100): Stroke {
  const points = [x, x + 100].map((pointX, timestamp) => ({ x: pointX, y, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp }));
  return {
    id, targetId, layerId: 'tool:gel', points, bbox: { minX: x - 1, minY: y - 1, maxX: x + 101, maxY: y + 1 },
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
    createdAt: 1, updatedAt: 1, dirty: false, cluster_id: null,
  };
}

function registeredEngine() {
  const files = new Map<string, Uint8Array>();
  const engine = new ChunkStoreEngine({ targetId, adapter: {
    async read(key: string) { return files.get(key)?.slice(); },
    async writeAtomic(key: string, payload: Uint8Array) { files.set(key, payload.slice()); },
    async remove(key: string) { files.delete(key); },
  } });
  return { engine, unregister: registerChunkStoreEngine(engine) };
}

describe('chunk-backed canvas commands', () => {
  beforeEach(() => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    setChunkedBoardEngineEnabledForTests(true);
  });

  afterEach(async () => {
    await get().flushPersistence();
    setChunkedBoardEngineEnabledForTests(undefined);
  });

  it('routes the normal create, point-select, lasso move, sweep, undo and redo entry points through one engine', async () => {
    const { engine, unregister } = registeredEngine();
    try {
      const stroke = line('line');
      expect(get().addStroke(stroke)).toBe(true);
      await get().flushPersistence();
      await engine.evictAllResident();
      expect(get().strokesByTarget[targetId]).toBeUndefined();
      expect(get().undoByTarget[targetId]).toBeUndefined();
      expect(selectCanUndo(get(), targetId)).toBe(true);

      const strokes = new CanvasStrokeIndex();
      expect((await strokes.hitTestPoint(targetId, 150, 100, 1)).map(({ id }) => id)).toEqual([stroke.id]);
      const bounds = { minX: 95, minY: 90, maxX: 220, maxY: 110 };
      const ids = await chunkAreaStrokeIds(engine, boxCorners(bounds), bounds, ['tool:gel']);
      expect(ids).toEqual([stroke.id]);
      get().transformSelection(targetId, empty, [], { ids, matrix: translate(1024, 0) });
      await waitForChunkTarget(targetId);
      await engine.evictAllResident();
      expect((await engine.getStroke(stroke.id))?.points[0].x).toBe(1124);

      get().beginEraseSession(targetId);
      get().applyLiveErase(targetId, [{ x: 1174, y: 40 }, { x: 1174, y: 160 }], 10, 'partial');
      get().commitEraseSession(targetId);
      await waitForChunkTarget(targetId);
      await engine.evictAllResident();
      expect(await engine.getStroke(stroke.id)).toBeUndefined();
      expect(await engine.getAllStrokes()).toHaveLength(2);

      get().undo(targetId);
      await waitForChunkTarget(targetId);
      await engine.evictAllResident();
      expect((await engine.getAllStrokes()).map(({ id }) => id)).toEqual([stroke.id]);
      expect(selectCanRedo(get(), targetId)).toBe(true);

      get().undo(targetId);
      await waitForChunkTarget(targetId);
      await engine.evictAllResident();
      expect((await engine.getStroke(stroke.id))?.points[0].x).toBe(100);

      get().redo(targetId);
      await waitForChunkTarget(targetId);
      await engine.evictAllResident();
      expect((await engine.getStroke(stroke.id))?.points[0].x).toBe(1124);
      expect(get().undoByTarget[targetId]).toBeUndefined();
    } finally {
      unregister();
    }
  });

  it('keeps successive sweeps when the first sweep is still waiting for its chunk read', async () => {
    const { engine, unregister } = registeredEngine();
    try {
      get().addStroke(line('upper', 100, 100));
      get().addStroke(line('lower', 100, 300));
      await waitForChunkTarget(targetId);
      await engine.evictAllResident();
      for (const y of [100, 300]) {
        get().beginEraseSession(targetId);
        get().applyLiveErase(targetId, [{ x: 150, y }], 10, 'stroke');
        get().commitEraseSession(targetId);
      }
      await waitForChunkTarget(targetId);
      expect(await engine.getAllStrokes()).toEqual([]);
      get().undo(targetId);
      await waitForChunkTarget(targetId);
      expect((await engine.getAllStrokes()).map(({ id }) => id)).toEqual(['lower']);
    } finally {
      unregister();
    }
  });

  it('uses the legacy index and history when the feature flag is off', async () => {
    const { engine, unregister } = registeredEngine();
    setChunkedBoardEngineEnabledForTests(false);
    try {
      const stroke = line('legacy');
      expect(get().addStroke(stroke)).toBe(true);
      expect(get().undoByTarget[targetId]).toHaveLength(1);
      const index = new CanvasStrokeIndex();
      index.setSource(get().strokesByTarget[targetId]);
      expect(index.hitTestPoint(targetId, 150, 100, 1)).toEqual(get().strokesByTarget[targetId]);
      expect(await engine.getAllStrokes()).toEqual([]);
      get().undo(targetId);
      expect(get().strokesByTarget[targetId]).toEqual([]);
    } finally {
      unregister();
    }
  });
});
