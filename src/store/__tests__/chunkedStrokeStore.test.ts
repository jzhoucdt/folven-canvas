import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { updateLayerPanelStats } from '../../components/layerPanelStats';
import {
  applyChunkedStrokeChanges, getChunkedStrokeById, getChunkedStrokeIndex,
  hasChunkedStrokeId, STROKE_CHUNK_SIZE, wrapChunkedStrokes,
} from '../chunkedStrokeStore';
import { newDocument } from '../library';
import { getIncrementalStrokeChanges, getStrokeDeltaChain, useInkStore } from '../useInkStore';
import type { BrushPreset, CanvasTargetId, LayerMeta, Stroke } from '../../types/ink';

const layerMain: LayerMeta = { id: 'main', name: 'Main', visible: true, locked: false, opacity: 1 };
const layerNotes: LayerMeta = { id: 'notes', name: 'Notes', visible: true, locked: false, opacity: 1 };
const layers = [layerMain, layerNotes];
const doc = { ...newDocument('board', 'Chunked Store Perf', 'chunked-perf'), layers };
const targetId: CanvasTargetId = `board:${doc.id}`;
const brush: BrushPreset = { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 2, opacity: 1, smoothing: 0.4 };
const bbox = { minX: 0, minY: 0, maxX: 10, maxY: 10 };

function makeStroke(id: string, layerId: string = layerMain.id, authorUserId = 'author-1', hasTranscription = false): Stroke {
  return {
    id,
    targetId,
    layerId,
    authorUserId,
    authorName: 'Alice',
    brush,
    bbox,
    points: [
      { x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    cluster_id: hasTranscription ? 'c1' : null,
    dirty: false,
    ...(hasTranscription
      ? { transcription: { clusterId: 'c1', text: 'hello', source: 'local-ocr' as const, bbox, updatedAt: 1 } }
      : {}),
    createdAt: 1,
    updatedAt: 1,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

afterEach(() => {
  useInkStore.setState(useInkStore.getInitialState(), true);
});

describe('chunkedStrokeStore', () => {
  it('preserves array compatibility, O(1) lookups, and deterministic z-order across chunk boundaries', () => {
    const count = STROKE_CHUNK_SIZE * 3 + 17;
    const base = Array.from({ length: count }, (_, i) => makeStroke(`s-${i}`));
    const view = wrapChunkedStrokes(base);

    expect(Array.isArray(view)).toBe(true);
    expect(view).toHaveLength(count);
    expect(view[0]).toBe(base[0]);
    expect(view.at(-1)).toBe(base[count - 1]);
    expect(hasChunkedStrokeId(view, `s-${STROKE_CHUNK_SIZE}`)).toBe(true);
    expect(hasChunkedStrokeId(view, 'missing')).toBe(false);
    expect(getChunkedStrokeIndex(view, `s-${STROKE_CHUNK_SIZE + 5}`)).toBe(STROKE_CHUNK_SIZE + 5);
    expect(getChunkedStrokeById(view, `s-${STROKE_CHUNK_SIZE * 2 + 3}`)).toEqual({
      stroke: base[STROKE_CHUNK_SIZE * 2 + 3],
      index: STROKE_CHUNK_SIZE * 2 + 3,
    });

    // Replace middle stroke with 3 slices, then undo via applyChunkedStrokeChanges.
    const midIdx = STROKE_CHUNK_SIZE + 10;
    const removed = [{ entity: base[midIdx], index: midIdx }];
    const slices = [makeStroke('slice-a'), makeStroke('slice-b'), makeStroke('slice-c')];
    const inserted = slices.map((entity, offset) => ({ entity, index: midIdx + offset }));
    const afterSlice = applyChunkedStrokeChanges(view, removed, inserted);

    expect(afterSlice).toHaveLength(count + 2);
    expect(afterSlice[midIdx - 1]).toBe(base[midIdx - 1]);
    expect(afterSlice[midIdx]).toBe(slices[0]);
    expect(afterSlice[midIdx + 1]).toBe(slices[1]);
    expect(afterSlice[midIdx + 2]).toBe(slices[2]);
    expect(afterSlice[midIdx + 3]).toBe(base[midIdx + 1]);
    expect(getChunkedStrokeIndex(afterSlice, 'slice-b')).toBe(midIdx + 1);
    expect(getChunkedStrokeIndex(afterSlice, `s-${midIdx}`)).toBe(-1);

    const undone = applyChunkedStrokeChanges(afterSlice, inserted, removed);
    expect(undone).toHaveLength(count);
    expect(undone[midIdx]).toBe(base[midIdx]);
    expect(getChunkedStrokeIndex(undone, `s-${midIdx}`)).toBe(midIdx);
  });

  it('commits addStroke and single-stroke erase in < 4 ms and workspaceIndex delta check in < 0.5 ms at 100k strokes', () => {
    const N = 100_000;
    const base = Array.from({ length: N }, (_, i) => makeStroke(`stroke-${i}`, i % 2 === 0 ? layerMain.id : layerNotes.id));
    const chunked = wrapChunkedStrokes(base);
    useInkStore.setState({
      ...useInkStore.getInitialState(),
      documents: [doc],
      activeTabId: doc.id,
      strokesByTarget: { [targetId]: chunked },
    }, true);

    const store = useInkStore.getState();
    // Warm up JIT + index.
    expect(store.addStroke(makeStroke('warmup-stroke'), layerMain.id)).toBe(true);
    store.eraseStrokeIds(targetId, ['warmup-stroke']);

    const addSamples: number[] = [];
    const eraseSamples: number[] = [];
    const indexCheckSamples: number[] = [];

    for (let i = 0; i < 15; i += 1) {
      const id = `bench-add-${i}`;
      const t0 = performance.now();
      expect(store.addStroke(makeStroke(id), layerMain.id)).toBe(true);
      addSamples.push(performance.now() - t0);

      const beforeErase = useInkStore.getState().strokesByTarget[targetId];
      const targetEraseId = `stroke-${50_000 + i * 7}`;
      const t1 = performance.now();
      store.eraseStrokeIds(targetId, [targetEraseId]);
      eraseSamples.push(performance.now() - t1);

      const afterErase = useInkStore.getState().strokesByTarget[targetId];
      const t2 = performance.now();
      const delta = getIncrementalStrokeChanges(beforeErase, afterErase);
      const transcriptionChanged = delta.transcriptionChanged ?? false;
      indexCheckSamples.push(performance.now() - t2);

      expect(delta.recorded).toBe(true);
      expect(delta.removed).toHaveLength(1);
      expect(transcriptionChanged).toBe(false);
    }

    const addMed = median(addSamples);
    const eraseMed = median(eraseSamples);
    const idxMed = median(indexCheckSamples);

    expect(addMed).toBeLessThan(4);
    expect(eraseMed).toBeLessThan(4);
    expect(idxMed).toBeLessThan(0.5);
  }, 15_000);

  it('updates LayerPanel stats in O(delta) across 50 adds and erases on a 100k-stroke board with zero full-array scans', () => {
    const N = 100_000;
    const base = Array.from({ length: N }, (_, i) => makeStroke(`s-${i}`, layerMain.id, 'author-1'));
    const chunked = wrapChunkedStrokes(base);
    useInkStore.setState({
      ...useInkStore.getInitialState(),
      documents: [doc],
      activeTabId: doc.id,
      strokesByTarget: { [targetId]: chunked },
    }, true);

    // Initial LayerPanel mount computes baseline stats once.
    const initialList = useInkStore.getState().strokesByTarget[targetId];
    let stats = updateLayerPanelStats(undefined, [initialList], layers, null);
    expect(stats.lists[0].authors.get('author-1')?.count).toBe(N);
    expect(stats.lists[0].occupied.has(layerMain.id)).toBe(true);
    expect(stats.lists[0].occupied.has(layerNotes.id)).toBe(false);

    // Instrument distant strokes across the 100k array to verify ZERO reads during 50 adds + 50 erases.
    let distantReads = 0;
    for (const idx of [0, 10_000, 33_333, 66_666, 99_999]) {
      const target = base[idx];
      const origLayer = target.layerId;
      Object.defineProperty(target, 'layerId', {
        configurable: true,
        enumerable: true,
        get() {
          distantReads += 1;
          return origLayer;
        },
      });
    }

    const store = useInkStore.getState();
    for (let i = 0; i < 50; i += 1) {
      expect(store.addStroke(makeStroke(`added-${i}`, layerNotes.id, 'author-2'), layerNotes.id)).toBe(true);
    }
    const afterAdds = useInkStore.getState().strokesByTarget[targetId];
    expect(getStrokeDeltaChain(initialList, afterAdds)).toHaveLength(50);
    stats = updateLayerPanelStats(stats, [afterAdds], layers, null);
    expect(stats.lists[0].authors.get('author-1')?.count).toBe(N);
    expect(stats.lists[0].authors.get('author-2')?.count).toBe(50);
    expect(stats.lists[0].occupied.has(layerNotes.id)).toBe(true);

    for (let i = 0; i < 50; i += 1) {
      store.eraseStrokeIds(targetId, [`added-${i}`]);
    }
    const afterErases = useInkStore.getState().strokesByTarget[targetId];
    expect(getStrokeDeltaChain(afterAdds, afterErases)).toHaveLength(50);
    stats = updateLayerPanelStats(stats, [afterErases], layers, null);
    expect(stats.lists[0].authors.get('author-1')?.count).toBe(N);
    expect(stats.lists[0].authors.has('author-2')).toBe(false);
    expect(stats.lists[0].occupied.has(layerNotes.id)).toBe(false);
    expect(distantReads).toBe(0);
  }, 15_000);
});
