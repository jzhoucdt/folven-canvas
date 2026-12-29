import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import type { PdfClipCard, SpatialAnchor, SpatialLink, Stroke } from '../../types/ink';
import * as library from '../library';
import { createClipSpatialLink } from '../spatialLinks';
import { getRecordedStrokeChanges, useInkStore } from '../useInkStore';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetWritingFreezeForTest();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

function makeStroke(id: string): Stroke {
  return {
    id, targetId: 'board:default', layerId: 'tool:gel',
    points: [{ x: 3, y: 6, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
    bbox: { minX: 2, minY: 5, maxX: 4, maxY: 7 }, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  };
}

it('rolls back entities when the atomic sync queue write fails and retries the whole batch', async () => {
  await useInkStore.getState().hydrateFromDb();
  const stroke = makeStroke('durable-stroke');
  const failure = new Error('sync queue write failed');
  const scopes: string[][] = [];
  const enqueue = vi.spyOn(inkDb.syncOps, 'bulkPut').mockImplementationOnce(() => {
    scopes.push(Dexie.currentTransaction?.storeNames ?? []);
    return Dexie.Promise.reject(failure);
  });
  expect(useInkStore.getState().addStroke(stroke)).toBe(true);
  await expect(useInkStore.getState().flushPersistence()).rejects.toThrow(failure);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(scopes[0]).toEqual(expect.arrayContaining(['strokes', 'syncOpsV2']));
  expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
  expect(await inkDb.syncOps.count()).toBe(0);
  await useInkStore.getState().flushPersistence();
  expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
  expect(await inkDb.syncOps.count()).toBe(1);
});

it('persists a stroke when its debounce fires during the library flush', async () => {
  await inkDb.open();
  await useInkStore.getState().hydrateFromDb();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let releaseLibrary!: () => void;
  const libraryPause = new Promise<void>((resolve) => { releaseLibrary = resolve; });
  const libraryStarted = new Promise<void>((resolve) => {
    vi.spyOn(library, 'flushLibrary').mockImplementationOnce(async () => {
      resolve();
      await libraryPause;
    });
  });

  const flush = useInkStore.getState().flushPersistence();
  await libraryStarted;
  const stroke = makeStroke('stroke-during-library-flush');
  expect(useInkStore.getState().addStroke(stroke)).toBe(true);
  await vi.advanceTimersByTimeAsync(600);
  releaseLibrary();
  await flush;

  expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
});

it('flushes offline ink after a writing pause and lets explicit flushes bypass the freeze', async () => {
  await inkDb.open();
  await useInkStore.getState().hydrateFromDb();
  const { addStroke, flushPersistence } = useInkStore.getState();
  await flushPersistence();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const scheduledFlush = vi.spyOn(useInkStore.getState(), 'flushPersistence');

  enterWritingFreeze();
  const first = makeStroke('frozen-stroke');
  expect(addStroke(first)).toBe(true);
  await vi.advanceTimersByTimeAsync(600);
  expect(scheduledFlush).not.toHaveBeenCalled();
  expect(await inkDb.strokes.get(first.id)).toBeUndefined();

  exitWritingFreeze(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(scheduledFlush).toHaveBeenCalledOnce();
  await scheduledFlush.mock.results[0].value;
  expect(await inkDb.strokes.get(first.id)).toEqual(first);

  enterWritingFreeze();
  const second = makeStroke('explicitly-flushed-stroke');
  expect(addStroke(second)).toBe(true);
  await vi.advanceTimersByTimeAsync(600);
  await flushPersistence();
  expect(await inkDb.strokes.get(second.id)).toEqual(second);
  exitWritingFreeze(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(scheduledFlush).toHaveBeenCalledOnce();
});

it('commits an unlinked stroke without traversing existing links and replays linked moves and removals', async () => {
  await inkDb.open();
  const linkedStroke = makeStroke('existing-stroke');
  const { targetId, bbox } = linkedStroke;
  const strokes = [linkedStroke, ...Array.from({ length: 5074 }, (_, index) => makeStroke(`existing-${index}`))];
  const clips: PdfClipCard[] = Array.from({ length: 100 }, (_, index) => ({
    id: `clip-${index}`, targetId, x: 10, y: 20, width: 30, height: 40, sourceDocId: 'source',
    sourcePage: 1, sourceRect: bbox, imageDataUrl: '', createdAt: 1,
  }));
  const managedLinks = clips.map((clip) => createClipSpatialLink('default', clip, 'default'));
  const readAnchor = vi.fn((anchor: SpatialAnchor) => anchor);
  const anchor: SpatialAnchor = { ...managedLinks[0].to, bbox, kind: 'canvas-selection', elementIds: [linkedStroke.id] };
  const selectionLink: SpatialLink = {
    ...managedLinks[0], id: 'selection-link', kind: 'link', get to() { return readAnchor(anchor); },
  };
  const links = [...managedLinks, selectionLink];
  useInkStore.setState({ hydrated: true, strokesByTarget: { [targetId]: strokes }, clipsByTarget: { [targetId]: clips }, spatialLinks: links });
  readAnchor.mockClear();

  const state = useInkStore.getState;
  expect(state().addStroke(makeStroke('new-stroke'))).toBe(true);
  expect(state().strokesByTarget[targetId]).toHaveLength(5076);
  expect(state().spatialLinks).toBe(links);
  expect(readAnchor).not.toHaveBeenCalled();

  const movedBounds = { ...bbox, maxX: 20 };
  state().transformSelection(targetId, { ...emptySelection, strokes: [{ ...linkedStroke, bbox: movedBounds }] });
  expect(state().spatialLinks.at(-1)?.to.bbox).toEqual(movedBounds);
  state().undo(targetId);
  expect(state().spatialLinks.at(-1)?.to.bbox).toEqual(bbox);
  state().redo(targetId);
  expect(state().spatialLinks.at(-1)?.to.bbox).toEqual(movedBounds);

  state().updateClipCard(targetId, clips[0].id, { x: -100 });
  expect(state().spatialLinks[0].to.bbox.minX).toBe(-100);
  state().deleteClipCard(targetId, clips[0].id);
  expect(state().spatialLinks.map(({ id }) => id)).not.toContain(managedLinks[0].id);
  state().undo(targetId);
  expect(state().spatialLinks[0].to.bbox.minX).toBe(-100);
  state().redo(targetId);
  expect(state().spatialLinks.map(({ id }) => id)).not.toContain(managedLinks[0].id);
});

it('tracks batched appends and checks IDs against replaced stroke arrays without WeakRef', async () => {
  await inkDb.open();
  vi.stubGlobal('WeakRef', undefined);
  const first = makeStroke('first');
  const second = makeStroke('second');
  const third = makeStroke('third');
  const targetId = first.targetId;
  const base = [first];
  const state = useInkStore.getState;
  useInkStore.setState({ strokesByTarget: { [targetId]: base } });
  expect(state().addStroke(second)).toBe(true);
  const beforeThird = state().strokesByTarget[targetId];
  expect(getRecordedStrokeChanges(base, beforeThird)).toMatchObject({ removed: [], inserted: [second], recorded: true });
  expect(state().addStroke(third)).toBe(true);
  const withThird = state().strokesByTarget[targetId];
  expect(getRecordedStrokeChanges(base, withThird)).toMatchObject({ removed: [], inserted: [second, third], recorded: true });

  useInkStore.setState({ strokesByTarget: { [targetId]: base }, undoByTarget: {}, redoByTarget: {} });
  expect(state().addStroke(third)).toBe(true);
  const branch = state().strokesByTarget[targetId];
  expect(getRecordedStrokeChanges(beforeThird, branch)).toBeUndefined();
  expect(getRecordedStrokeChanges(branch, withThird)).toBeUndefined();

  const external = [second, first];
  useInkStore.setState({ strokesByTarget: { [targetId]: external }, undoByTarget: {}, redoByTarget: {} });
  const replacement = { ...first, updatedAt: 2 };
  expect(state().addStroke(replacement)).toBe(true);
  expect(state().strokesByTarget[targetId]).toEqual([second, replacement]);
  expect(external).toEqual([second, first]);
  state().undo(targetId);
  expect(state().strokesByTarget[targetId]).toEqual([second, first]);
  state().redo(targetId);
  expect(state().strokesByTarget[targetId]).toEqual([second, replacement]);
});

it('rolls back a local deletion when its tombstone cannot commit', async () => {
  await inkDb.open();
  await useInkStore.getState().hydrateFromDb();
  const stroke = makeStroke('atomic-delete');
  useInkStore.getState().addStroke(stroke);
  await useInkStore.getState().flushPersistence();
  await inkDb.syncOps.clear();
  vi.spyOn(inkDb.syncOps, 'bulkPut').mockImplementationOnce(() => Dexie.Promise.reject(new Error('tombstone failed')));
  useInkStore.getState().deleteSelection(stroke.targetId, [stroke.id]);
  await expect(useInkStore.getState().flushPersistence()).rejects.toThrow('tombstone failed');
  expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
  expect(await inkDb.syncOps.count()).toBe(0);
  await useInkStore.getState().flushPersistence();
  expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
  expect(await inkDb.syncOps.toArray()).toEqual([expect.objectContaining({ action: 'delete', entityId: stroke.id })]);
});
