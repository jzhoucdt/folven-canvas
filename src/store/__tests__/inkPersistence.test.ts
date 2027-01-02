import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { createSyncOperation } from '../../sync/syncClient';
import type { CanvasImage, CanvasPageFrame, PdfClipCard, SpatialAnchor, SpatialLink, Stroke } from '../../types/ink';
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
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const replacement = { ...first, updatedAt: 2 };
  expect(state().addStroke(replacement)).toBe(true);
  expect(state().strokesByTarget[targetId]).toEqual([second, replacement]);
  expect(external).toEqual([second, first]);
  state().undo(targetId);
  expect(state().strokesByTarget[targetId]).toEqual([second, { ...first, updatedAt: 3 }]);
  state().redo(targetId);
  expect(state().strokesByTarget[targetId]).toEqual([second, { ...replacement, updatedAt: 4 }]);
});

it('stamps same-millisecond clip, image crop, page frame and link edits over legacy rows', async () => {
  const state = useInkStore.getState;
  await inkDb.open();
  await state().hydrateFromDb();
  const targetId = 'board:default';
  const bbox = { minX: 0, minY: 0, maxX: 40, maxY: 50 };
  const image: CanvasImage = {
    id: 'crop', targetId, layerId: 'tool:images', x: 0, y: 0, width: 40, height: 50, imageDataUrl: '', createdAt: 10,
  };
  const clip: PdfClipCard = { ...image, id: 'clip', sourceDocId: 'pdf', sourcePage: 1, sourceRect: bbox };
  const frame: CanvasPageFrame = {
    id: 'frame', targetId, layerId: 'tool:images', docId: 'pdf', page: 1, x: 0, y: 0, w: 40, h: 50, z: 0, createdAt: 10,
  };
  const managed = createClipSpatialLink('default', clip, 'default');
  const linked: SpatialLink = {
    ...managed, id: 'linked-image', kind: 'link', updatedAt: undefined,
    to: { ...managed.to, kind: 'canvas-selection', elementIds: [image.id] },
  };
  const legacyManaged = { ...managed, updatedAt: undefined };
  await Promise.all([inkDb.clips.put(clip), inkDb.images.put(image), inkDb.pageFrames.put(frame),
    inkDb.spatialLinks.bulkPut([legacyManaged, linked])]);
  await state().hydrateWorkspace('default', { force: true });
  vi.spyOn(Date, 'now').mockReturnValue(10);

  const crop = { x: 0.25, y: 0, width: 0.5, height: 0.5 };
  for (const x of [5, 15]) {
    state().updateClipCard(targetId, clip.id, { x });
    state().updateImage(targetId, image.id, { x, width: 20, height: 25, crop });
    state().updatePageFrame(targetId, frame.id, { x });
    state().renameSpatialLink(linked.id, `Crop ${x}`);
  }
  const link = (id: string) => state().spatialLinks.find((entry) => entry.id === id);
  expect(state().clipsByTarget[targetId][0]).toMatchObject({ x: 15, updatedAt: 12 });
  expect(state().imagesByTarget[targetId][0]).toMatchObject({ x: 15, width: 20, height: 25, crop, updatedAt: 12 });
  expect(state().pageFramesByTarget[targetId][0]).toMatchObject({ x: 15, updatedAt: 12 });
  expect(link(managed.id)).toMatchObject({ updatedAt: 12, to: { bbox: { minX: 15 } } });
  expect(link(linked.id)).toMatchObject({ updatedAt: 14, label: 'Crop 15', to: { bbox: { minX: 15, maxX: 35 } } });
  await state().flushPersistence();

  for (const [collection, entityId, timestamp] of [
    ['clips', clip.id, 12], ['images', image.id, 12], ['pageFrames', frame.id, 12],
    ['spatialLinks', managed.id, 12], ['spatialLinks', linked.id, 14],
  ] as const) {
    const row = await inkDb[collection].get(entityId);
    expect(row?.updatedAt).toBe(timestamp);
    expect(await inkDb.syncOps.where('[collection+entityId]').equals([collection, entityId]).toArray())
      .toMatchObject([{ timestamp, value: row }]);
  }
});

it('writes edits and history replay past independently newer acknowledged and pending heads', async () => {
  const state = useInkStore.getState;
  await inkDb.open();
  await state().hydrateFromDb();
  const image: CanvasImage = {
    id: 'old-clock', targetId: 'board:default', layerId: 'tool:images', x: 0, y: 0,
    width: 30, height: 40, imageDataUrl: '', createdAt: 10,
  };
  await inkDb.images.put(image);
  await inkDb.kv.put({ key: 'workspace-sync:previous-endpoint', value: { seeded: true } });
  await inkDb.syncVersions.put({ key: `previous-endpoint:images:${image.id}`, timestamp: 100, opId: 'acknowledged' });
  const pending = createSyncOperation('images', 'default', image.id, image, 110);
  await inkDb.syncOps.put(pending);
  await state().hydrateWorkspace('default', { force: true });
  vi.spyOn(Date, 'now').mockReturnValue(10);
  const expectWrite = async (x: number, timestamp: number) => {
    await state().flushPersistence();
    const row = await inkDb.images.get(image.id);
    expect(row).toEqual({ ...image, x, updatedAt: timestamp });
    expect(await inkDb.syncOps.where('[collection+entityId]').equals(['images', image.id]).toArray())
      .toMatchObject([{ action: 'put', timestamp, value: row }]);
  };

  state().updateImage(image.targetId, image.id, { x: 5 });
  await expectWrite(5, 111);
  await inkDb.syncVersions.update(`previous-endpoint:images:${image.id}`, { timestamp: 120 });
  await inkDb.syncOps.where('[collection+entityId]').equals(['images', image.id]).delete();
  state().undo(image.targetId);
  await expectWrite(0, 121);
  state().redo(image.targetId);
  await expectWrite(5, 122);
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
