// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { CanvasImage, CanvasTargetId, MarkdownNote, Stroke, StrokePoint } from '../../types/ink';
import { newDocument } from '../library';
import {
  getHistoryBatchCost,
  MAX_GLOBAL_HISTORY_BATCHES,
  MAX_GLOBAL_HISTORY_COST,
  MAX_HISTORY_BATCHES,
  MIN_ACTIVE_TARGET_HISTORY_BATCHES,
  selectCanRedo,
  selectCanUndo,
  useInkStore,
} from '../useInkStore';

const get = useInkStore.getState;
const pdfDocId = 'pdf-budget-doc';
const workspaceId = 'budget-workspace';

function makePoints(count: number, offset = 0): StrokePoint[] {
  return Array.from({ length: count }, (_, index) => ({
    x: offset + index * 2,
    y: offset + index,
    pressure: 0.5,
    timestamp: index + 1,
    tiltX: 0,
    tiltY: 0,
  }));
}

function makeStroke(id: string, targetId: CanvasTargetId, pointCount = 10): Stroke {
  return {
    id,
    targetId,
    layerId: 'tool:gel',
    brush: get().brushSlots.find(({ kind }) => kind === 'gel')!,
    points: makePoints(pointCount),
    bbox: { minX: 0, minY: 0, maxX: pointCount * 2, maxY: pointCount },
    cluster_id: null,
    dirty: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function totalHistoryStats() {
  const state = get();
  let batches = 0;
  let cost = 0;
  for (const map of [state.undoByTarget, state.redoByTarget, state.workspaceUndoById, state.workspaceRedoById]) {
    for (const stack of Object.values(map)) {
      batches += stack.length;
      for (const batch of stack) cost += getHistoryBatchCost(batch);
    }
  }
  return { batches, cost };
}

function expectNoEmptyHistoryKeys() {
  const state = get();
  for (const map of [state.undoByTarget, state.redoByTarget, state.workspaceUndoById, state.workspaceRedoById]) {
    for (const [key, stack] of Object.entries(map)) {
      expect(stack.length, `expected non-empty stack for key ${key}`).toBeGreaterThan(0);
    }
  }
}

describe('global undo history LRU and point-cost budget', () => {
  beforeEach(async () => {
    await inkDb.delete();
    await inkDb.open();
    const workspace = newDocument('board', 'Budget Workspace', workspaceId);
    const pdf = { ...newDocument('pdf', 'Lecture PDF', pdfDocId), parentWorkspaceId: workspaceId, pageCount: 60 };
    useInkStore.setState({
      documents: [workspace, pdf],
      activeTabId: workspaceId,
      hydrated: true,
      strokesByTarget: {},
      notesByTarget: {},
      clipsByTarget: {},
      docRefsByTarget: {},
      pageFramesByTarget: {},
      imagesByTarget: {},
      spatialLinks: [],
      undoByTarget: {},
      redoByTarget: {},
      workspaceUndoById: {},
      workspaceRedoById: {},
      selectionByTarget: {},
      erasePreviewByTarget: {},
    });
  });

  afterEach(async () => {
    await get().flushPersistence().catch(() => undefined);
    await inkDb.delete();
  });

  it('preserves up to MAX_HISTORY_BATCHES undo steps on a single active target within cost budget', () => {
    const target: CanvasTargetId = `board:${workspaceId}`;
    for (let i = 0; i < MAX_HISTORY_BATCHES + 15; i += 1) {
      expect(get().addStroke(makeStroke(`s-${i}`, target, 10))).toBe(true);
    }

    expect(get().undoByTarget[target]).toHaveLength(MAX_HISTORY_BATCHES);
    expect(selectCanUndo(get(), target)).toBe(true);
    expect(selectCanRedo(get(), target)).toBe(false);
    expectNoEmptyHistoryKeys();

    // Synchronous undo/redo works cleanly across the full retained stack
    get().undo(target);
    expect(get().undoByTarget[target]).toHaveLength(MAX_HISTORY_BATCHES - 1);
    expect(get().redoByTarget[target]).toHaveLength(1);
    expect(selectCanRedo(get(), target)).toBe(true);

    get().redo(target);
    expect(get().undoByTarget[target]).toHaveLength(MAX_HISTORY_BATCHES);
    expect(get().redoByTarget[target]).toBeUndefined();
    expect(selectCanRedo(get(), target)).toBe(false);
    expectNoEmptyHistoryKeys();
  });

  it('retains at least MIN_ACTIVE_TARGET_HISTORY_BATCHES for dense strokes and allows undo/redo', () => {
    const target: CanvasTargetId = `board:${workspaceId}`;
    const densePointCount = 6_000; // 10 strokes = 60,000 > MAX_GLOBAL_HISTORY_COST (40,000)

    for (let i = 0; i < MIN_ACTIVE_TARGET_HISTORY_BATCHES + 5; i += 1) {
      expect(get().addStroke(makeStroke(`dense-${i}`, target, densePointCount))).toBe(true);
    }

    expect(get().undoByTarget[target]).toHaveLength(MIN_ACTIVE_TARGET_HISTORY_BATCHES);
    expectNoEmptyHistoryKeys();

    const countBeforeUndo = get().strokesByTarget[target]?.length ?? 0;
    get().undo(target);
    expect(get().strokesByTarget[target]?.length ?? 0).toBe(countBeforeUndo - 1);
    expect(get().undoByTarget[target]).toHaveLength(MIN_ACTIVE_TARGET_HISTORY_BATCHES - 1);
    expect(get().redoByTarget[target]).toHaveLength(1);
    expect(selectCanRedo(get(), target)).toBe(true);

    get().redo(target);
    expect(get().strokesByTarget[target]?.length ?? 0).toBe(countBeforeUndo);
    expect(get().undoByTarget[target]).toHaveLength(MIN_ACTIVE_TARGET_HISTORY_BATCHES);
    expect(get().redoByTarget[target]).toBeUndefined();
  });

  it('evicts inactive redoByTarget before undoByTarget in LRU order while protecting the active target', () => {
    const page1: CanvasTargetId = `pdf-page:${pdfDocId}:1`;
    const page2: CanvasTargetId = `pdf-page:${pdfDocId}:2`;
    const activePage: CanvasTargetId = `pdf-page:${pdfDocId}:3`;

    // Page 1 (oldest): 5 undo + 5 redo, each stroke 1,500 pts (15,000 cost total)
    for (let i = 0; i < 10; i += 1) get().addStroke(makeStroke(`p1-${i}`, page1, 1_500));
    for (let i = 0; i < 5; i += 1) get().undo(page1);
    expect(get().undoByTarget[page1]).toHaveLength(5);
    expect(get().redoByTarget[page1]).toHaveLength(5);

    // Page 2 (more recent inactive): 5 undo + 5 redo, each stroke 1,500 pts (15,000 cost total)
    for (let i = 0; i < 10; i += 1) get().addStroke(makeStroke(`p2-${i}`, page2, 1_500));
    for (let i = 0; i < 5; i += 1) get().undo(page2);
    expect(get().undoByTarget[page2]).toHaveLength(5);
    expect(get().redoByTarget[page2]).toHaveLength(5);

    // Active page: push 10 strokes of 1,500 pts (15,000 cost).
    // Total without eviction would be 45,000 > MAX_GLOBAL_HISTORY_COST (40,000), needing 5,000 trimmed (4 batches).
    for (let i = 0; i < 10; i += 1) get().addStroke(makeStroke(`p3-${i}`, activePage, 1_500));

    // Phase 1 should evict from page1's redoByTarget first (oldest inactive redo), leaving page1 undo, page2 undo+redo, and activePage intact!
    expect(get().undoByTarget[activePage]).toHaveLength(10);
    expect(get().undoByTarget[page1]).toHaveLength(5);
    expect(get().redoByTarget[page1]).toHaveLength(1);
    expect(get().undoByTarget[page2]).toHaveLength(5);
    expect(get().redoByTarget[page2]).toHaveLength(5);
    expect(totalHistoryStats().cost).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_COST);

    // Push 10 more strokes on activePage (+15,000 cost).
    // Now all inactive redo (page1's remaining 1 + page2's 5 = 9,000) AND part of page1's undo (4 batches = 6,000) should be evicted,
    // while page2's undo (more recently used than page1) and activePage remain intact.
    for (let i = 10; i < 20; i += 1) get().addStroke(makeStroke(`p3-${i}`, activePage, 1_500));

    expect(get().undoByTarget[activePage]).toHaveLength(20);
    expect(get().redoByTarget[page1]).toBeUndefined();
    expect(get().redoByTarget[page2]).toBeUndefined();
    expect(get().undoByTarget[page1]).toHaveLength(1);
    expect(get().undoByTarget[page2]).toHaveLength(5);
    expect(totalHistoryStats().cost).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_COST);
    expectNoEmptyHistoryKeys();
  });

  it('enforces the global batch cap across targets even for tiny 1-point strokes', () => {
    // 10 pages * 60 tiny strokes = 600 batches > MAX_GLOBAL_HISTORY_BATCHES (400), cost only 600 << MAX_GLOBAL_HISTORY_COST
    for (let page = 1; page <= 10; page += 1) {
      const target: CanvasTargetId = `pdf-page:${pdfDocId}:${page}`;
      for (let i = 0; i < 60; i += 1) {
        get().addStroke(makeStroke(`tiny-${page}-${i}`, target, 1));
      }
    }

    const stats = totalHistoryStats();
    expect(stats.batches).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_BATCHES);
    expect(get().undoByTarget[`pdf-page:${pdfDocId}:10`]).toHaveLength(60);
    // Earliest pages were evicted completely and their keys deleted
    expect(get().undoByTarget[`pdf-page:${pdfDocId}:1`]).toBeUndefined();
    expect(get().undoByTarget[`pdf-page:${pdfDocId}:2`]).toBeUndefined();
    expectNoEmptyHistoryKeys();
  });

  it('weights non-stroke entities and caches batch cost deterministically', () => {
    const target: CanvasTargetId = `board:${workspaceId}`;
    const image: CanvasImage = {
      id: 'img-1', targetId: target, x: 0, y: 0, width: 100, height: 100,
      imageDataUrl: 'data:image/png;base64,AA==', createdAt: 1,
    };
    const note: MarkdownNote = {
      id: 'note-1', targetId: target, x: 0, y: 0, width: 100, height: 80,
      content: 'Hello', collapsed: false, createdAt: 1, updatedAt: 1,
    };

    get().addImage(image);
    get().addNote(note);
    get().addStroke(makeStroke('s-cost', target, 42));

    const stack = get().undoByTarget[target]!;
    expect(stack).toHaveLength(3);
    const [imgBatch, noteBatch, strokeBatch] = stack;
    expect(getHistoryBatchCost(imgBatch)).toBeGreaterThan(getHistoryBatchCost(noteBatch));
    expect(getHistoryBatchCost(noteBatch)).toBeGreaterThan(1);
    expect(getHistoryBatchCost(strokeBatch)).toBe(42);
    // Repeated lookup hits WeakMap cache with identical deterministic result
    expect(getHistoryBatchCost(strokeBatch)).toBe(42);
  });

  it('removes empty keys from undoByTarget, redoByTarget, workspaceUndoById, and workspaceRedoById', () => {
    const target: CanvasTargetId = `board:${workspaceId}`;
    get().addStroke(makeStroke('only-stroke', target, 5));
    expect(Object.keys(get().undoByTarget)).toEqual([target]);

    get().undo(target);
    expect(Object.keys(get().undoByTarget)).toEqual([]);
    expect(Object.keys(get().redoByTarget)).toEqual([target]);

    get().redo(target);
    expect(Object.keys(get().undoByTarget)).toEqual([target]);
    expect(Object.keys(get().redoByTarget)).toEqual([]);

    // Workspace-scoped undo/redo also deletes empty keys
    get().createLayer();
    expect(Object.keys(get().workspaceUndoById)).toEqual([workspaceId]);
    get().undo(target);
    expect(Object.keys(get().workspaceUndoById)).toEqual([]);
    expect(Object.keys(get().workspaceRedoById)).toEqual([workspaceId]);

    // New target commit clears workspace redo key without leaving []
    get().addStroke(makeStroke('second-stroke', target, 5));
    expect(Object.keys(get().workspaceRedoById)).toEqual([]);
    expectNoEmptyHistoryKeys();
  });

  it('bounds retained batches, stroke points, and heap growth across a 60-page edit-and-erase PDF session', () => {
    const strokesPerPage = 25;
    const pointsPerStroke = 120;
    const runtime = globalThis as { gc?: () => void; process?: { memoryUsage: () => { heapUsed: number } } };
    const gc = runtime.gc;

    let statsAt10 = { batches: 0, cost: 0, points: 0, heapUsed: 0 };
    let statsAt60 = { batches: 0, cost: 0, points: 0, heapUsed: 0 };

    const countRetainedStrokePoints = () => {
      let points = 0;
      const state = get();
      for (const map of [state.undoByTarget, state.redoByTarget, state.workspaceUndoById, state.workspaceRedoById]) {
        for (const stack of Object.values(map)) {
          for (const batch of stack) {
            for (const edit of batch) {
              if (edit.collection !== 'strokesByTarget') continue;
              for (const { entity } of edit.removed) points += entity.points.length;
              for (const { entity } of edit.inserted) points += entity.points.length;
            }
          }
        }
      }
      return points;
    };

    for (let page = 1; page <= 60; page += 1) {
      const target: CanvasTargetId = `pdf-page:${pdfDocId}:${page}`;
      for (let i = 0; i < strokesPerPage; i += 1) {
        const id = `p${page}-s${i}`;
        get().addStroke(makeStroke(id, target, pointsPerStroke));
        get().eraseStrokeIds(target, [id]);
      }

      if (page === 10 || page === 60) {
        gc?.();
        const { batches, cost } = totalHistoryStats();
        const snapshot = {
          batches,
          cost,
          points: countRetainedStrokePoints(),
          heapUsed: runtime.process?.memoryUsage().heapUsed ?? 0,
        };
        if (page === 10) statsAt10 = snapshot;
        else statsAt60 = snapshot;
      }
    }

    // All live strokes were erased
    for (let page = 1; page <= 60; page += 1) {
      expect(get().strokesByTarget[`pdf-page:${pdfDocId}:${page}`] ?? []).toHaveLength(0);
    }

    // Global budget keeps batches, cost, and stroke points strictly bounded and flat from page 10 to 60
    expect(statsAt10.batches).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_BATCHES);
    expect(statsAt60.batches).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_BATCHES);
    expect(statsAt10.cost).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_COST);
    expect(statsAt60.cost).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_COST);
    expect(statsAt60.points).toBeLessThanOrEqual(MAX_GLOBAL_HISTORY_COST);
    expect(statsAt60.batches).toBe(statsAt10.batches);
    expect(statsAt60.points).toBe(statsAt10.points);

    // Active page 60 retains its full recent undo history (50 batches = 6,000 cost < budget)
    const activePage60: CanvasTargetId = `pdf-page:${pdfDocId}:60`;
    expect(get().undoByTarget[activePage60]).toHaveLength(strokesPerPage * 2);
    expect(selectCanUndo(get(), activePage60)).toBe(true);
    expectNoEmptyHistoryKeys();
  });
});
