// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { MarkdownNote, Stroke } from '../../types/ink';
import * as localOcr from '../localOcr';
import { computePointsBBox } from '../spatialIndex';
import { getWorkspaceOcrProgress, resetWorkspaceOcrCooldownsForTest, resetWorkspaceOcrProgressForTest,
  subscribeWorkspaceOcrProgress, useWorkspaceOcr, WorkspaceOcrSubscription } from '../workspaceOcr';
import { hashClusterGeometry, hashStrokeIds } from '../transcriptionFingerprint';
import { scaleAround, transformSelection, translate } from '../../canvas/geometry';
import { performGeometryRequest, type GeometryRequest } from '../../workers/inkGeometry';

const board = newDocument('board', 'Workspace OCR', 'workspace-ocr');
const targetId = `board:${board.id}` as const;

function stroke(id: string, coordinates: [number, number][]): Stroke {
  const points = coordinates.map(([x, y], timestamp) => ({ x, y, timestamp, pressure: .5, tiltX: 0, tiltY: 0 }));
  return {
    id, targetId, layerId: 'main', points, bbox: computePointsBBox(points, .75),
    brush: { id: 'gel', name: 'Gel', kind: 'gel', size: 1.5, color: '#202124', opacity: 1, smoothing: 0 },
    cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  };
}

describe('workspace OCR indexing', () => {
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(document.createElement('div'));
  });

  afterEach(async () => {
    await act(() => root.unmount());
    resetWritingFreezeForTest();
    vi.useRealTimers();
    resetWorkspaceOcrProgressForTest();
    resetWorkspaceOcrCooldownsForTest();
    await useInkStore.getState().flushPersistence();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Workspace({ writing = false }: { writing?: boolean }) {
    useWorkspaceOcr(targetId, writing, true);
    return null;
  }

  function setupDirtyStroke() {
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: [stroke('pending', [[0, 0], [15, 24]])] },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    const recognize = vi.fn<localOcr.OcrProvider['recognize']>().mockResolvedValue({
      clusterId: 'ocr:pending', text: 'fresh', provider: 'web-backend',
    });
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    return recognize;
  }

  it('waits for both writing and cooldown, aborts stale recognition, and retries the dirty cluster', async () => {
    const recognize = setupDirtyStroke();
    let finish!: (value: localOcr.OcrTranscription) => void;
    recognize.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let setWriting!: (active: boolean) => void;
    function Controls() {
      setWriting = useCanvasInteraction().setWriting;
      return null;
    }
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={vi.fn()}>
      <Controls /><WorkspaceOcrSubscription targetId={targetId} ready />
    </CanvasInteractionProvider>));
    setWriting(true);
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(recognize).not.toHaveBeenCalled();
    enterWritingFreeze();
    setWriting(false);
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(recognize).not.toHaveBeenCalled();
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(499));
    expect(recognize).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(951));
    expect(recognize).toHaveBeenCalledTimes(1);
    enterWritingFreeze();
    expect(recognize.mock.calls[0][1]?.aborted).toBe(true);
    finish({ clusterId: 'ocr:pending', text: 'stale', provider: 'web-backend' });
    setWriting(true);
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(useInkStore.getState().strokesByTarget[targetId]?.[0].transcription).toBeUndefined();
    expect(recognize).toHaveBeenCalledTimes(1);
    setWriting(false);
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(useInkStore.getState().strokesByTarget[targetId]?.[0].transcription?.text).toBe('fresh');
  });

  it('respects explicit writing outside a provider and cancels deferred work on unmount', async () => {
    const recognize = setupDirtyStroke();
    await act(() => root.render(<WorkspaceOcrSubscription targetId={targetId} ready writing />));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(recognize).not.toHaveBeenCalled();
    enterWritingFreeze();
    await act(() => root.render(<WorkspaceOcrSubscription targetId={targetId} ready writing={false} />));
    await act(() => root.render(null));
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(recognize).not.toHaveBeenCalled();
  });

  async function recognize(text: string, { trailingInk = false, previousNote }: {
    trailingInk?: boolean; previousNote?: MarkdownNote;
  } = {}): Promise<MarkdownNote[]> {
    const strokes = [stroke('body', [[0, 0], [15, 24]])];
    if (trailingInk) strokes.push(stroke('top', [[24, 8], [41, 8]]), stroke('bottom', [[24, 15], [41, 15]]));
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      notesByTarget: { [targetId]: previousNote ? [previousNote] : [] },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: true },
    }, true);
    const stateBefore = useInkStore.getState();
    const saveLocalTranscription = vi.spyOn(stateBefore, 'saveLocalTranscription');
    const addNote = vi.spyOn(stateBefore, 'addNote');
    const updateNote = vi.spyOn(stateBefore, 'updateNote');
    const recognize = vi.fn<localOcr.OcrProvider['recognize']>(async ({ clusterId }) => ({
      clusterId, text, provider: 'web-backend',
    }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });

    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));

    const state = useInkStore.getState();
    const ids = strokes.map(({ id }) => id).sort();
    expect(recognize).toHaveBeenCalledOnce();
    expect(saveLocalTranscription).toHaveBeenCalledExactlyOnceWith(strokes, expect.objectContaining({
      text, source: 'local-ocr', strokeCount: ids.length, strokeHash: hashStrokeIds(ids),
    }));
    expect(addNote).not.toHaveBeenCalled();
    expect(updateNote).not.toHaveBeenCalled();
    const transcriptions = state.strokesByTarget[targetId]?.map(({ transcription }) => transcription) ?? [];
    expect(transcriptions).toEqual(strokes.map(() => expect.objectContaining({ text, source: 'local-ocr', strokeCount: ids.length,
      strokeHash: hashStrokeIds(ids) })));
    for (const transcription of transcriptions) {
      expect(transcription).not.toHaveProperty('strokeIds');
      expect(JSON.stringify(transcription).length).toBeLessThan(1024);
    }
    return state.notesByTarget[targetId] ?? [];
  }

  it.each([
    '1=1', '4=4', 'y=4', 'y = sin(x)', 'v_0 = 2 + 3 * 4', '2 + 3 =', '= 2+3',
    '= diff(x^2, x)', 'solve(2*x + 5 = 13, x)', 'diff(x^2, x)', 'integrate(x, x)',
    '\\int_{0}^{5} x^{2} dx ＝', '$$2 + 3 =$$', '\\(2 + 3 =\\)',
  ])('indexes %s without writing any note', async (text) => {
    expect(await recognize(text)).toEqual([]);
  });

  it('indexes the recognized expression when OCR omits the handwritten equals', async () => {
    expect(await recognize('\\int_{0}^{5} x dx', { trailingInk: true })).toEqual([]);
  });

  it('does not replace a previously saved math note', async () => {
    const previousNote: MarkdownNote = { id: `math:${targetId}:ocr:body`, targetId, layerId: 'ai-notes',
      content: 'Earlier result', x: 0, y: 30, width: 240, height: 112, collapsed: false, createdAt: 0, updatedAt: 0 };
    expect(await recognize('y = sin(x)', { previousNote })).toEqual([previousNote]);
  });

  it('recognizes intact clusters above 120 strokes', async () => {
    const strokes = Array.from({ length: 150 }, (_, index) => stroke(`stroke-${index}`, [[0, 0], [15, 24]]));
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    const recognize = vi.fn(async ({ clusterId }: localOcr.OcrCluster) => ({
      clusterId, text: 'recognized', provider: 'web-backend' as const,
    }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).toHaveBeenCalledOnce();
    expect(recognize.mock.calls[0][0].strokes).toHaveLength(150);
    expect(useInkStore.getState().strokesByTarget[targetId]?.every(({ transcription }) => transcription?.text === 'recognized')).toBe(true);
  });

  it('short-circuits disabled OCR without traversing the stroke collection', async () => {
    const strokes = new Proxy([stroke('disabled', [[0, 0], [15, 24]])], {
      get(target, property, receiver) {
        if (property === 'map' || property === 'filter' || property === 'join' || property === 'some') {
          throw new Error(`disabled OCR traversed strokes with ${String(property)}`);
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'disabled' },
    }, true);

    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(useInkStore.getState().strokesByTarget[targetId]).toBe(strokes);
  });

  it('processes only dirty clusters and keeps remaining same-generation tasks alive after writeback', async () => {
    const first = stroke('first', [[0, 0], [10, 10]]);
    const second = stroke('second', [[200, 0], [210, 10]]);
    const cleanStroke = stroke('clean', [[400, 0], [410, 10]]);
    const clean = { ...cleanStroke, dirty: false,
      transcription: { clusterId: 'clean-cluster', text: 'already indexed', bbox: cleanStroke.bbox,
        updatedAt: Date.now(), source: 'local-ocr' as const, strokeCount: 1,
        strokeHash: hashStrokeIds(['clean']), geometryHash: hashClusterGeometry([cleanStroke]) } };
    const strokes = [first, second, clean];
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    const recognize = vi.fn(async ({ clusterId }: { clusterId: string }) => ({ clusterId, text: clusterId, provider: 'web-backend' as const }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });

    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(recognize).toHaveBeenCalledTimes(2);
    expect(recognize.mock.calls.map(([request]) => request.clusterId)).toEqual(['ocr:first', 'ocr:second']);
    expect(useInkStore.getState().strokesByTarget[targetId]?.filter(({ transcription }) => transcription?.text.startsWith('ocr:'))).toHaveLength(2);
  });

  it('yields during a large dirty-region scan, aborts on writing, and clusters only the affected neighborhood', async () => {
    const clean = Array.from({ length: 11_553 }, (_, index) => ({ ...stroke(`clean-${index}`,
      [[(index + 1) * 300, 0], [(index + 1) * 300 + 12, 24]]), dirty: false }));
    const pending = stroke('pending', [[0, 0], [12, 24]]);
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: [...clean, pending] },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false } }, true);
    const cluster = vi.fn(performGeometryRequest);
    vi.stubGlobal('Worker', class {
      onmessage?: (event: { data: { response: ReturnType<typeof performGeometryRequest> } }) => void;
      postMessage({ request }: { request: GeometryRequest }) {
        queueMicrotask(() => this.onmessage?.({ data: { response: cluster(request) } }));
      }
      terminate() {}
    });
    const recognize = vi.fn(async ({ clusterId }: localOcr.OcrCluster) => ({ clusterId, text: 'updated', provider: 'web-backend' as const }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(cluster).not.toHaveBeenCalled();
    enterWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(cluster).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    const { minX, minY, maxX, maxY } = pending.bbox;
    expect(cluster).toHaveBeenCalledExactlyOnceWith({ kind: 'cluster', geometry: {
      targetId, metrics: new Float64Array([minX, minY, maxX, maxY, pending.createdAt, 0]),
      colorIndexes: new Uint32Array([0]), palette: [pending.brush.color],
    } });
    expect(recognize).toHaveBeenCalledOnce();
    expect(recognize.mock.calls[0][0].strokes).toEqual([pending]);
  });

  it('writes multiple reusable transcriptions with one store update', async () => {
    const originals = [stroke('reuse-a', [[0, 0], [15, 24]]), stroke('reuse-b', [[400, 0], [415, 24]])];
    const clean = originals.map((item) => ({ ...item, cluster_id: item.id, dirty: false, transcription: {
      clusterId: item.id, text: item.id, bbox: item.bbox, updatedAt: 0, source: 'local-ocr' as const,
      strokeCount: 1, strokeHash: hashStrokeIds([item.id]), geometryHash: hashClusterGeometry([item]),
    } }));
    const moved = transformSelection({ strokes: clean, notes: [], clips: [], images: [], pageFrames: [] }, translate(50, 20)).strokes;
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: moved },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false } }, true);
    const batch = vi.spyOn(useInkStore.getState(), 'saveLocalTranscriptionsBatch');
    const storeUpdate = vi.fn();
    const unsubscribe = useInkStore.subscribe((state, previous) => {
      if (state.strokesByTarget !== previous.strokesByTarget) storeUpdate();
    });
    try {
      await act(() => root.render(<Workspace />));
      await act(() => vi.advanceTimersByTimeAsync(950));
      expect(batch).toHaveBeenCalledExactlyOnceWith(targetId, [
        expect.objectContaining({ strokes: [moved[0]], transcription: expect.objectContaining({ bbox: moved[0].bbox }) }),
        expect.objectContaining({ strokes: [moved[1]], transcription: expect.objectContaining({ bbox: moved[1].bbox }) }),
      ]);
      expect(storeUpdate).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('repairs a colliding saved cluster across 68 and 160 strokes exactly once', async () => {
    const first = Array.from({ length: 68 }, (_, index) => stroke(`split-a-${index}`, [[0, 0], [15, 24]]));
    const second = Array.from({ length: 160 }, (_, index) => stroke(`split-b-${index}`, [[400, 0], [415, 24]]));
    const stored = { clusterId: 'merged-cluster', text: 'keep existing text', bbox: first[0].bbox,
      updatedAt: 10, source: 'local-ocr' as const, strokeCount: first.length,
      strokeHash: hashStrokeIds(first.map(({ id }) => id)), geometryHash: hashClusterGeometry(first) };
    const strokes = [...first, ...second].map((item) => ({ ...item, cluster_id: stored.clusterId,
      transcription: stored, updatedAt: stored.updatedAt }));
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text' } }, true);
    const recognize = vi.fn(async ({ clusterId }: localOcr.OcrCluster) => ({
      clusterId, text: 'new result', provider: 'web-backend' as const,
    }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    const batch = vi.spyOn(useInkStore.getState(), 'saveLocalTranscriptionsBatch');
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(2500));

    const updated = useInkStore.getState().strokesByTarget[targetId];
    const firstCluster = 'ocr:split-a-0';
    const secondCluster = 'ocr:split-b-0';
    expect(recognize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clusterId: secondCluster }), expect.any(AbortSignal));
    expect(batch).toHaveBeenCalledTimes(2);
    expect(updated.slice(0, first.length)).toEqual(first.map(() => expect.objectContaining({
      cluster_id: firstCluster, dirty: false,
      transcription: expect.objectContaining({ clusterId: firstCluster, text: stored.text, strokeCount: first.length }),
    })));
    expect(updated.slice(first.length)).toEqual(second.map(() => expect.objectContaining({
      cluster_id: secondCluster, dirty: false,
      transcription: expect.objectContaining({ clusterId: secondCluster, text: 'new result', strokeCount: second.length }),
    })));
    const updatedAt = updated.map((item) => [item.updatedAt, item.transcription?.updatedAt]);
    batch.mockClear();
    recognize.mockClear();

    await act(() => root.render(<Workspace writing />));
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(2500));

    expect(batch).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();
    expect(useInkStore.getState().strokesByTarget[targetId]).toBe(updated);
    expect(updated.map((item) => [item.updatedAt, item.transcription?.updatedAt])).toEqual(updatedAt);
  });

  it('backs off failed requests across OCR reruns and admits a changed stroke hash immediately', async () => {
    const recognize = setupDirtyStroke();
    const failedAt: number[] = [];
    recognize.mockImplementation(async () => {
      failedAt.push(Date.now());
      throw new Error('ConnectTimeout');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const activeProgress = vi.fn();
    const unsubscribeProgress = subscribeWorkspaceOcrProgress(() => {
      if (getWorkspaceOcrProgress().active) activeProgress();
    });
    async function rerunAt(time: number) {
      await act(() => root.render(<Workspace writing />));
      vi.setSystemTime(time - 950);
      await act(() => root.render(<Workspace />));
      await act(() => vi.advanceTimersByTimeAsync(950));
    }

    try {
      await act(() => root.render(<Workspace />));
      await act(() => vi.advanceTimersByTimeAsync(950));
      expect(recognize).toHaveBeenCalledOnce();
      for (const delay of [60_000, 120_000, 240_000, 300_000, 300_000]) {
        const retryAt = failedAt[failedAt.length - 1] + delay;
        const previousCalls = failedAt.length;
        activeProgress.mockClear();
        await rerunAt(retryAt - 1);
        expect(recognize).toHaveBeenCalledTimes(previousCalls);
        expect(activeProgress).not.toHaveBeenCalled();
        expect(getWorkspaceOcrProgress().active).toBe(false);
        await rerunAt(retryAt);
        expect(recognize).toHaveBeenCalledTimes(previousCalls + 1);
        expect(activeProgress).toHaveBeenCalled();
      }

      recognize.mockResolvedValueOnce({ clusterId: 'ocr:pending', text: 'recovered', provider: 'web-backend' });
      const added = stroke('pending-extra', [[2, 0], [17, 24]]);
      await act(() => useInkStore.setState((state) => ({ strokesByTarget: {
        ...state.strokesByTarget, [targetId]: [...state.strokesByTarget[targetId], added],
      } })));
      await act(() => vi.advanceTimersByTimeAsync(950));
      expect(recognize).toHaveBeenCalledTimes(failedAt.length + 1);
      expect(recognize.mock.lastCall?.[0].strokes).toHaveLength(2);
      expect(useInkStore.getState().strokesByTarget[targetId].map(({ transcription }) => transcription?.text))
        .toEqual(['recovered', 'recovered']);
    } finally {
      unsubscribeProgress();
    }
  });

  it('does not cool down an aborted provider request', async () => {
    const recognize = setupDirtyStroke();
    recognize.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).toHaveBeenCalledOnce();

    await act(() => root.render(<Workspace writing />));
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(useInkStore.getState().strokesByTarget[targetId][0].transcription?.text).toBe('fresh');
  });

  it('reports multi-cluster OCR progress and returns to idle on completion', async () => {
    const strokes = [
      stroke('progress-a', [[0, 0], [15, 24]]),
      stroke('progress-b', [[200, 0], [215, 24]]),
      stroke('progress-c', [[400, 0], [415, 24]]),
    ];
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    const deferred: Array<(value: localOcr.OcrTranscription) => void> = [];
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: vi.fn<localOcr.OcrProvider['recognize']>(() => new Promise<localOcr.OcrTranscription>((resolve) => {
        deferred.push(resolve);
      })),
    });
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(getWorkspaceOcrProgress()).toEqual({ active: true, completed: 0, total: 3, targetId });
    await act(() => deferred.shift()?.({ clusterId: 'ocr:progress-a', text: 'a', provider: 'web-backend' }));
    expect(getWorkspaceOcrProgress()).toEqual({ active: true, completed: 1, total: 3, targetId });
    await act(() => deferred.shift()?.({ clusterId: 'ocr:progress-b', text: 'b', provider: 'web-backend' }));
    expect(getWorkspaceOcrProgress()).toEqual({ active: true, completed: 2, total: 3, targetId });
    await act(() => deferred.shift()?.({ clusterId: 'ocr:progress-c', text: 'c', provider: 'web-backend' }));
    expect(getWorkspaceOcrProgress()).toEqual({ active: false, completed: 0, total: 0, targetId: null });
  });

  it('clears progress immediately when writing freeze aborts an active run', async () => {
    const strokes = [stroke('abort-a', [[0, 0], [15, 24]]), stroke('abort-b', [[200, 0], [215, 24]])];
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: vi.fn(() => new Promise<localOcr.OcrTranscription>(() => undefined)),
    });
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(getWorkspaceOcrProgress().active).toBe(true);
    enterWritingFreeze();
    expect(getWorkspaceOcrProgress()).toEqual({ active: false, completed: 0, total: 0, targetId: null });
  });

  it('does not activate for clean clusters and clears an active run when OCR is disabled', async () => {
    const clean = { ...stroke('clean-progress', [[0, 0], [15, 24]]), dirty: false };
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: [clean] },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(getWorkspaceOcrProgress()).toEqual({ active: false, completed: 0, total: 0, targetId: null });

    const pending = [stroke('disabled-a', [[0, 0], [15, 24]]), stroke('disabled-b', [[200, 0], [215, 24]])];
    useInkStore.setState((state) => ({ strokesByTarget: { ...state.strokesByTarget, [targetId]: pending } }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: vi.fn(() => new Promise<localOcr.OcrTranscription>(() => undefined)),
    });
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(getWorkspaceOcrProgress().active).toBe(true);
    await act(() => useInkStore.setState((state) => ({
      workspaceSettings: { ...state.workspaceSettings, ocrProvider: 'disabled' },
    })));
    expect(getWorkspaceOcrProgress()).toEqual({ active: false, completed: 0, total: 0, targetId: null });
  });

  it.each([
    ['translation', translate(80, 35)],
    ['uniform scaling', scaleAround({ x: 0, y: 0 }, 2)],
  ])('reuses transcription geometry after %s without OCR and updates its bbox', async (_name, matrix) => {
    const original = [stroke('geo-a', [[0, 0], [8, 12]]), stroke('geo-b', [[15, 0], [23, 12]])];
    const ids = original.map(({ id }) => id).sort();
    const transcription = { clusterId: 'saved-geometry', text: 'x+y', bbox: {
      minX: 0, minY: 0, maxX: 23, maxY: 12 }, updatedAt: 10, source: 'local-ocr' as const,
      strokeCount: ids.length, strokeHash: hashStrokeIds(ids), geometryHash: hashClusterGeometry(original) };
    const clean = original.map((item) => ({ ...item, cluster_id: transcription.clusterId, dirty: false, updatedAt: 10, transcription }));
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: clean },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false } }, true);
    const recognize = vi.fn<localOcr.OcrProvider['recognize']>().mockResolvedValue({
      clusterId: 'unexpected', text: 'unexpected', provider: 'web-backend',
    });
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    await act(() => root.render(<Workspace />));
    const moved = transformSelection({ strokes: clean, notes: [], clips: [], images: [], pageFrames: [] }, matrix).strokes;
    await act(() => useInkStore.setState((state) => ({ strokesByTarget: { ...state.strokesByTarget, [targetId]: moved } })));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).not.toHaveBeenCalled();
    const updated = useInkStore.getState().strokesByTarget[targetId] ?? [];
    expect(updated.map(({ transcription: value }) => value?.bbox)).toEqual([
      expect.objectContaining({ minX: moved[0].bbox.minX, minY: moved[0].bbox.minY,
        maxX: moved[1].bbox.maxX, maxY: moved[1].bbox.maxY }),
      expect.objectContaining({ minX: moved[0].bbox.minX, minY: moved[0].bbox.minY,
        maxX: moved[1].bbox.maxX, maxY: moved[1].bbox.maxY }),
    ]);
  });

  it.each([
    ['relative stroke movement', 'move', 1, 2],
    ['movement with stale dirty metadata', 'stale', 1, 2],
    ['cluster merge', 'merge', 1, 2],
    ['cluster split', 'split', 2, 1],
    ['stroke addition', 'add', 1, 3],
    ['stroke deletion', 'delete', 1, 1],
    ['same-count stroke replacement', 'replace', 1, 2],
  ] as const)('re-recognizes only affected groups after %s', async (_label, change, expectedCalls, expectedGroupSize) => {
    const a = stroke('member-a', [[0, 0], [8, 12]]);
    const b = stroke('member-b', [[15, 0], [23, 12]]);
    const distant = stroke('member-c', [[300, 0], [308, 12]]);
    const saveCluster = (members: Stroke[], clusterId: string): Stroke[] => {
      const ids = members.map(({ id }) => id).sort();
      const bbox = members.reduce((box, item) => ({ minX: Math.min(box.minX, item.bbox.minX),
        minY: Math.min(box.minY, item.bbox.minY), maxX: Math.max(box.maxX, item.bbox.maxX),
        maxY: Math.max(box.maxY, item.bbox.maxY) }), members[0].bbox);
      const transcription = { clusterId, text: `text-${clusterId}`, bbox, updatedAt: 100, source: 'local-ocr' as const,
        strokeCount: ids.length, strokeHash: hashStrokeIds(ids), geometryHash: hashClusterGeometry(members) };
      return members.map((item) => ({ ...item, cluster_id: clusterId, dirty: false, updatedAt: 100, transcription }));
    };
    const firstCluster = saveCluster(change === 'merge' ? [a] : [a, b], 'group-a');
    const secondCluster = change === 'merge' ? saveCluster([distant], 'group-b') : [];
    let initialStrokes = [...firstCluster, ...secondCluster];
    if (change === 'delete') initialStrokes = firstCluster;
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: initialStrokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false } }, true);
    const recognize = vi.fn(async ({ clusterId }: localOcr.OcrCluster) => ({ clusterId, text: 'updated', provider: 'web-backend' as const }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    await act(() => root.render(<Workspace />));

    const move = (item: Stroke, dx: number) => ({ ...item, points: item.points.map((point) => ({ ...point, x: point.x + dx })),
      bbox: { ...item.bbox, minX: item.bbox.minX + dx, maxX: item.bbox.maxX + dx }, dirty: true, updatedAt: 101 });
    let edited = initialStrokes;
    if (change === 'move') edited = [move(initialStrokes[0], 3), initialStrokes[1]];
    if (change === 'stale') edited = [{ ...move(initialStrokes[0], 3), dirty: false, updatedAt: 100 }, initialStrokes[1]];
    if (change === 'merge') edited = [initialStrokes[0], move(initialStrokes[1], -285)];
    if (change === 'split') edited = [initialStrokes[0], move(initialStrokes[1], 300)];
    if (change === 'add') edited = [...initialStrokes, { ...stroke('member-new', [[9, 0], [14, 12]]), dirty: true, updatedAt: 101 }];
    if (change === 'delete') edited = [initialStrokes[0]];
    if (change === 'replace') edited = [initialStrokes[0], { ...initialStrokes[1], id: 'member-replaced' }];
    await act(() => useInkStore.setState((state) => ({ strokesByTarget: { ...state.strokesByTarget, [targetId]: edited } })));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).toHaveBeenCalledTimes(expectedCalls);
    expect(recognize.mock.calls.map(([request]) => request.strokes.length)).toEqual(
      change === 'split' ? [expectedGroupSize, expectedGroupSize] : [expectedGroupSize]);
    if (change === 'split') {
      const splitStrokes = useInkStore.getState().strokesByTarget[targetId];
      expect(new Set(splitStrokes.map(({ cluster_id }) => cluster_id)).size).toBe(2);
      enterWritingFreeze();
      exitWritingFreeze();
      await act(() => vi.advanceTimersByTimeAsync(1450));
      expect(recognize).toHaveBeenCalledTimes(expectedCalls);
    }
  });
});
