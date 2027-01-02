import 'fake-indexeddb/auto';
import type { Table } from 'dexie';
import { expect, it, vi } from 'vitest';
import { isCompactStrokePoints, materializeStrokePoints } from '../../engine/compactStrokeStore';
import type { CanvasTargetId, Stroke } from '../../types/ink';
import { InkOSDB } from '../inkDb';
import { forEachTargetRow, readTargetRows, readTargetStrokes, type WorkspaceContentScope } from '../workspaceContent';

const scope: WorkspaceContentScope = {
  docIds: new Set(['root']),
  exactTargets: new Set(['board:root', 'board:linked', 'workspace-canvas:root:canvas']),
  prefixes: ['workspace-canvas:root:nested:', 'workspace-canvas:root:', 'pdf-page:root:'],
};
// A stored key can match the index range while belonging to another document.
const adjacentPageTarget = 'pdf-page:root:other:2' as CanvasTargetId;

function makeStroke(id: string, targetId: CanvasTargetId): Stroke {
  return {
    id, targetId, layerId: 'layer:ink',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
    points: Array.from({ length: 6 }, (_, index) => ({
      x: index, y: index * 2, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 100 + index,
    })),
    bbox: { minX: 0, minY: 0, maxX: 5, maxY: 10 },
    cluster_id: null, dirty: false, createdAt: 100, updatedAt: 100,
  };
}

it('streams filtered strokes from the active native transaction before it commits', async () => {
  const db = new InkOSDB('workspace-content-transaction');
  const strokes = [
    makeStroke('root', 'board:root'),
    makeStroke('linked', 'board:linked'),
    makeStroke('canvas', 'workspace-canvas:root:canvas'),
    makeStroke('nested', 'workspace-canvas:root:nested:canvas'),
    makeStroke('inclusive-lower', 'workspace-canvas:root:'),
    makeStroke('inclusive-upper', 'workspace-canvas:root:\uffff'),
    makeStroke('page', 'pdf-page:root:2'),
    makeStroke('out-of-scope-page', adjacentPageTarget),
    makeStroke('other-board', 'board:other'),
  ];
  await db.open();
  const where = vi.spyOn(db.strokes, 'where');
  const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
  try {
    await db.transaction('rw', db.strokes, async () => {
      await db.strokes.bulkPut(strokes);
      const result = await readTargetStrokes(db, scope);
      expect(result.map(({ id }) => id).sort()).toEqual(strokes.slice(0, 7).map(({ id }) => id).sort());
      expect(result.every(({ points }) => isCompactStrokePoints(points))).toBe(true);
      expect(materializeStrokePoints(result.find(({ id }) => id === 'root')!.points)).toEqual(strokes[0].points);
      expect(result.find(({ id }) => id === 'root')!.brush).toBe(result.find(({ id }) => id === 'linked')!.brush);
      await db.strokes.delete('other-board');
    });
    expect(where).not.toHaveBeenCalled();
    expect(getAll).toHaveBeenCalledTimes(4);
    expect(await db.strokes.count()).toBe(8);
  } finally {
    getAll.mockRestore();
    where.mockRestore();
    await db.delete();
  }
});

it('opens a standalone readonly transaction and propagates visitor errors', async () => {
  const db = new InkOSDB('workspace-content-standalone');
  const stroke = makeStroke('root', 'board:root');
  await db.strokes.put(stroke);
  const backend = db.backendDB();
  const transaction = vi.spyOn(backend, 'transaction');
  try {
    expect(await readTargetRows(db.strokes, scope)).toEqual([stroke]);
    expect(transaction).toHaveBeenCalledWith(['strokes'], 'readonly');
    const error = new Error('visitor failed');
    await expect(forEachTargetRow(db.strokes, scope, () => { throw error; })).rejects.toBe(error);
  } finally {
    transaction.mockRestore();
    await db.delete();
  }
});

it('streams rows with a raw cursor when a range exceeds the bulk read limit', async () => {
  const db = new InkOSDB('workspace-content-oversized-range');
  const stroke = makeStroke('root', 'board:root');
  await db.strokes.put(stroke);
  const nativeCount = IDBIndex.prototype.count;
  const count = vi.spyOn(IDBIndex.prototype, 'count').mockImplementation(function (this: IDBIndex, range) {
    const request = nativeCount.call(this, range);
    request.addEventListener('success', () => {
      Object.defineProperty(request, 'result', { value: 100_000 });
    });
    return request;
  });
  const openCursor = vi.spyOn(IDBIndex.prototype, 'openCursor');
  try {
    const exactScope = { ...scope, exactTargets: new Set<CanvasTargetId>([stroke.targetId]), prefixes: [] };
    expect(await readTargetRows(db.strokes, exactScope)).toEqual([stroke]);
    expect(openCursor).toHaveBeenCalledOnce();
  } finally {
    openCursor.mockRestore();
    count.mockRestore();
    await db.delete();
  }
});

it('preserves filtering, range collapsing, deduplication and errors on a Dexie table mock', async () => {
  const exact = makeStroke('root', 'board:root');
  const duplicate = { ...exact, dirty: true };
  const scoped = makeStroke('canvas', 'workspace-canvas:root:canvas');
  const unrelated = makeStroke('unrelated', adjacentPageTarget);
  const anyOf = vi.fn(() => ({ each: async (accept: (stroke: Stroke) => void) => accept(exact) }));
  const between = vi.fn(() => ({
    each: async (accept: (stroke: Stroke) => void) => { [duplicate, scoped, unrelated].forEach(accept); },
  }));
  const where = vi.fn(() => ({ anyOf, between }));
  const table = { where } as unknown as Table<Stroke, string>;

  expect(await readTargetRows(table, scope)).toEqual([duplicate, scoped]);
  expect(anyOf).toHaveBeenCalledOnce();
  expect(anyOf).toHaveBeenCalledWith(['board:root', 'board:linked']);
  expect(between.mock.calls).toEqual([
    ['pdf-page:root:', 'pdf-page:root:\uffff', true, true],
    ['workspace-canvas:root:', 'workspace-canvas:root:\uffff', true, true],
  ]);
  const error = new Error('query failed');
  anyOf.mockImplementationOnce(() => ({ each: async () => { throw error; } }));
  await expect(readTargetRows(table, scope)).rejects.toBe(error);
});
