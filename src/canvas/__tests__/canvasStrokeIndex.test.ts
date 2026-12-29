import { afterEach, expect, it, vi } from 'vitest';
import { getIncrementalStrokeChanges, type ErasePreviewChange } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import { CanvasStrokeIndex } from '../canvasStrokeIndex';

vi.mock('../../store/useInkStore', () => ({ getIncrementalStrokeChanges: vi.fn() }));

function makeStroke(id: string): Stroke {
  return {
    id, targetId: 'board:erase', layerId: 'tool:gel',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 2, opacity: .6, smoothing: .4 },
    points: [{ x: 10, y: 10, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 1 }],
    bbox: { minX: 9, minY: 9, maxX: 11, maxY: 11 }, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
}

afterEach(() => vi.clearAllMocks());

it('updates the render index only for hit IDs and keeps split strokes in place for blending', () => {
  const committed = Array.from({ length: 128 }, (_, i) => makeStroke(`original-${i}`));
  const canvas = new CanvasStrokeIndex();
  canvas.setSource(committed);
  const reload = vi.spyOn(canvas.index, 'load');
  const insert = vi.spyOn(canvas.index, 'insert');
  const frames = 12;

  for (let i = 0; i < frames; i++) {
    const original = committed[i + 1];
    const fragments = [makeStroke(`left-${i}`), makeStroke(`right-${i}`)];
    const change: ErasePreviewChange = { original, previous: [original], current: fragments,
      removed: [original], inserted: fragments };
    expect(canvas.applyErasePreview([change])).toEqual({ removed: [original], inserted: fragments });
    expect(canvas.index.get(original.id)).toBeUndefined();
    expect(canvas.getCommitted(original.id)).toBe(original);
    const rank = (stroke: Stroke) => canvas.order.get(stroke.id)!;
    expect(rank(fragments[0])).toBeLessThan(rank(fragments[1]));
    expect(rank(fragments[1])).toBeLessThan(rank(committed[i + 2]));
  }

  expect(insert).toHaveBeenCalledTimes(frames * 2);
  expect(reload).not.toHaveBeenCalled();
  expect(getIncrementalStrokeChanges).not.toHaveBeenCalled();
  expect([...canvas.visibleStrokes()].map(({ id }) => id).slice(0, 6)).toEqual([
    'original-0', 'left-0', 'right-0', 'left-1', 'right-1', 'left-2',
  ]);
});

it('finds handwriting by raw centerline and by preceding position in the same layer', () => {
  const first = makeStroke('first');
  const snapped = { ...makeStroke('snapped'),
    snappedShape: { kind: 'line' as const, points: [{ x: 100, y: 100 }, { x: 120, y: 100 }] },
    bbox: { minX: 99, minY: 99, maxX: 121, maxY: 101 },
  };
  const highlighter = { ...makeStroke('highlighter'), brush: { ...first.brush, kind: 'highlighter' as const } };
  const otherLayer = { ...makeStroke('other-layer'), layerId: 'other' };
  const otherTarget = { ...makeStroke('other-target'), targetId: 'board:other' as const };
  const canvas = new CanvasStrokeIndex();
  const before = [first, snapped, highlighter, otherLayer, otherTarget];
  canvas.setSource(before);
  const appended = makeStroke('appended');
  vi.mocked(getIncrementalStrokeChanges).mockReturnValueOnce({ changed: true, recorded: true, removed: [], inserted: [appended] });
  canvas.setSource([...before, appended]);

  expect([...canvas.precedingHandwritten(appended, before.length)]).toEqual([snapped, first]);
  expect(canvas.queryHandwritten(first.bbox)).toContain(snapped);
});

it('refreshes same-position OCR references without rebuilding either index or order', () => {
  const first = makeStroke('first');
  const second = makeStroke('second');
  const canvas = new CanvasStrokeIndex();
  canvas.setSource([first, second]);
  const handle = canvas.index.getHandle(first.id);
  const load = vi.spyOn(canvas.index, 'load');
  const insert = vi.spyOn(canvas.index, 'insert');
  const remove = vi.spyOn(canvas.index, 'remove');
  const clearOrder = vi.spyOn(canvas['compactOrder'], 'clearAll');
  const clearHandwriting = vi.spyOn(canvas['handwrittenPositions'], 'clear');

  const updated: Stroke = { ...first, cluster_id: 'ocr:first', updatedAt: 42, transcription: {
    clusterId: 'ocr:first', text: 'first', source: 'local-ocr', updatedAt: 42, bbox: first.bbox,
  } };
  vi.mocked(getIncrementalStrokeChanges).mockReturnValueOnce({ changed: true, recorded: true, removed: [first], inserted: [updated] });
  canvas.setSource([updated, second]);
  expect(canvas.getCommitted(first.id)).toBe(updated);
  expect(canvas.index.get(first.id)).toBe(updated);
  expect(canvas.queryHandwritten(first.bbox)).toContain(updated);
  expect([...canvas.precedingHandwritten(second, 1)]).toEqual([updated]);
  expect(canvas.index.getHandle(first.id)).toBe(handle);
  for (const spy of [load, insert, remove, clearOrder, clearHandwriting]) expect(spy).not.toHaveBeenCalled();

  const moved = { ...updated, bbox: { minX: 29, minY: 29, maxX: 31, maxY: 31 } };
  vi.mocked(getIncrementalStrokeChanges).mockReturnValueOnce({ changed: true, recorded: true, removed: [updated], inserted: [moved] });
  canvas.setSource([moved, second]);
  expect(insert).toHaveBeenCalledWith(moved);
  expect(canvas.index.queryViewport(moved.bbox)).toEqual([moved]);
  vi.restoreAllMocks();
});

it('keeps a remote replacement of an erased original and rolls back another preview on cancel', () => {
  const first = makeStroke('first');
  const second = makeStroke('second');
  const fragment = makeStroke('fragment');
  const remote = { ...first, updatedAt: 2 };
  const preview = new Map([[first, []], [second, [fragment]]]);
  const canvas = new CanvasStrokeIndex();
  canvas.setSource([first, second], preview);
  vi.mocked(getIncrementalStrokeChanges).mockReturnValueOnce({ changed: true, recorded: true, removed: [first], inserted: [remote] });
  canvas.setSource([remote, second], preview);

  const reset: ErasePreviewChange[] = [
    { original: first, previous: [], current: [first], removed: [], inserted: [first] },
    { original: second, previous: [fragment], current: [second], removed: [fragment], inserted: [second] },
  ];
  expect(canvas.applyErasePreview(reset)).toEqual({ removed: [fragment], inserted: [second] });
  expect(canvas.index.get(first.id)).toBe(remote);
  expect(canvas.index.get(second.id)).toBe(second);
  expect(canvas.index.get(fragment.id)).toBeUndefined();
});
