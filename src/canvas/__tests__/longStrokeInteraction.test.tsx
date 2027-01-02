// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PdfPageFrame } from '../../pdf/PdfPageFrame';
import { previewBitmapCache } from '../../pdf/previewBitmapCache';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';
import * as selection from '../selection';

const noop = () => undefined;

it.each(['pdf', 'board'] as const)('draws, lassos, and moves one 8,000-point stroke on a %s', async (kind) => {
  const previous = useInkStore.getState();
  const initial = useInkStore.getInitialState();
  const doc = newDocument(kind, 'Long ink', `${kind}-long-ink`);
  const targetId = kind === 'pdf' ? `pdf-page:${doc.id}:1` as const : `board:${doc.id}` as const;
  const zoom = kind === 'pdf' ? 5 : 1;
  const brush = initial.brushSlots.find(({ kind }) => kind === 'fountain')!;
  useInkStore.setState({ ...initial, activeTabId: doc.id, documents: [doc],
    ...(kind === 'pdf' ? { activePdfDocId: doc.id } : {}),
    activeTool: 'fountain', activeBrushPreset: { ...brush, smoothing: .8 }, magneticSnapEnabled: false });

  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  let timestamp = 0;
  let edges = 0;
  let selectedPaints = 0;
  const trace = () => { edges++; };
  const lassoHit = vi.spyOn(selection, 'areaSelectionIds');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('devicePixelRatio', 2);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(950);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('OffscreenCanvas', undefined);
  vi.stubGlobal('Path2D', class {
    moveTo() {}
    lineTo() { trace(); }
    quadraticCurveTo() { trace(); }
    closePath() {}
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const paint = () => { if (this.classList.contains('ink-selected-strokes')) selectedPaints++; };
    const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    let matrix = identity;
    const saved: (typeof identity)[] = [];
    return {
      canvas: this,
      resetTransform: () => { matrix = identity; },
      getTransform: () => matrix,
      setTransform: (a: number, b: number, c: number, d: number, e: number, f: number) => {
        matrix = { a, b, c, d, e, f };
      },
      save: () => { saved.push(matrix); },
      restore: () => { matrix = saved.pop() ?? matrix; },
      clearRect: noop, transform: noop, translate: noop,
      beginPath: noop, moveTo: noop, lineTo: trace, quadraticCurveTo: trace, rect: noop, arc: noop, clip: noop,
      fill: paint, stroke: noop, fillRect: noop, drawImage: paint, setLineDash: noop, closePath: noop,
    } as unknown as CanvasRenderingContext2D;
  } as unknown as HTMLCanvasElement['getContext']);
  const pdf = { getPage: async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 800 * scale, height: 800 * scale }),
    render: () => ({ promise: Promise.resolve(), cancel: noop }), cleanup: noop,
  }) } as unknown as PDFDocumentProxy;
  const mount = document.body.appendChild(document.createElement('div'));
  const root = createRoot(mount);

  type Position = { x: number; y: number };
  function pointerEvent(type: string, point: Position, pen = true, pressure = .5) {
    const event = new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: point.x, clientY: point.y, pointerId: 5,
      isPrimary: true, pointerType: pen ? 'pen' : 'mouse', buttons: type === 'pointerup' ? 0 : 1,
      pressure: type === 'pointerup' ? 0 : pressure,
    });
    timestamp += 8;
    Object.defineProperty(event, 'timeStamp', { value: timestamp });
    return event;
  }
  function motionPoint(i: number) {
    return { x: 140 + (200 - Math.abs(200 - i % 400)) * 2, y: 65 + i * .04 };
  }
  function frame() {
    const ready = [...frames.values()];
    frames.clear();
    for (const callback of ready) callback(timestamp);
  }
  function batch(canvas: HTMLElement, first: number, end: number) {
    const events = Array.from({ length: end - first }, (_, index) => {
      const i = first + index;
      return pointerEvent('pointermove', motionPoint(i), true, .48 + Math.sin(i / 19) * .32);
    });
    const last = events.at(-1)!;
    Object.defineProperty(last, 'getCoalescedEvents', { value: () => events });
    canvas.dispatchEvent(last);
    frame();
  }
  function maxEdgesPerFrame(canvas: HTMLElement, first: number) {
    let max = 0;
    for (let i = first; i < first + 96; i += 4) {
      edges = 0;
      act(() => batch(canvas, i, i + 4));
      max = Math.max(max, edges);
    }
    return max;
  }

  try {
    await act(async () => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      {kind === 'pdf' ? <PdfPageFrame pdf={pdf} docId={doc.id} pageNumber={1} isActive orderedPage={{ id: 1 }}
        scrollViewport={{ top: 900, left: 900, width: 1000, height: 950 }} layoutWidth={4000}
        frame={{ top: 0, contentWidth: 4000, contentHeight: 4000, width: 4000, height: 4000 }}
        zoom={zoom} marginPx={0} pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop}
        onPan={noop} onZoomChange={noop} onReadingStateChange={noop} onClip={noop} onClipSource={noop} />
        : <InkCanvas targetId={targetId} zoom={zoom} initialOrigin={{ x: 0, y: 0 }} />}
    </CanvasInteractionProvider>));
    const placeholder = mount.querySelector('.pdf-ink-lazy-placeholder');
    if (placeholder) act(() => placeholder.dispatchEvent(pointerEvent('pointerdown', motionPoint(0))));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const capture = { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop };
    Object.assign(canvas, capture);
    if (kind === 'pdf') expect(parseFloat(canvas.style.left)).toBeGreaterThan(0);
    else act(() => canvas.dispatchEvent(pointerEvent('pointerdown', motionPoint(0))));
    act(() => batch(canvas, 1, 257));
    const early = maxEdgesPerFrame(canvas, 257);
    act(() => {
      for (let i = 353; i < 7904; i += 32) batch(canvas, i, Math.min(i + 32, 7904));
    });
    const late = maxEdgesPerFrame(canvas, 7904);
    expect(early).toBeGreaterThan(0);
    expect(late).toBeGreaterThan(0);
    expect(late).toBeLessThan(early * 3);
    act(() => canvas.dispatchEvent(pointerEvent('pointerup', motionPoint(7999))));
    const strokes = useInkStore.getState().strokesByTarget[targetId];
    expect(strokes).toHaveLength(1);
    expect(strokes[0].points).toHaveLength(8000);
    const [stroke] = strokes;
    act(frame);

    act(() => useInkStore.setState({ activeTool: 'select-lasso' }));
    const polygon = Array.from({ length: 512 }, (_, index) => {
      const angle = index / 512 * Math.PI * 2;
      return { x: 157 + Math.cos(angle) * 13, y: 384 + Math.sin(angle) * 10 };
    });
    act(() => {
      canvas.dispatchEvent(pointerEvent('pointerdown', polygon[0], false));
      for (const point of polygon.slice(1)) canvas.dispatchEvent(pointerEvent('pointermove', point, false));
      frame();
    });
    expect(lassoHit).not.toHaveBeenCalled();
    selectedPaints = 0;
    act(() => canvas.dispatchEvent(pointerEvent('pointerup', polygon[0], false)));
    expect(lassoHit).toHaveBeenCalledTimes(1);
    expect(lassoHit.mock.calls[0][0].length).toBeGreaterThanOrEqual(512);
    expect(useInkStore.getState().selectionByTarget[targetId]).toEqual([stroke.id]);
    expect(selectedPaints).toBeGreaterThan(0);
    const interior = mount.querySelector<HTMLElement>('.ink-selection-interior')!;
    expect(interior).toBeTruthy();
    const outline = interior.getAttribute('points');
    const selectedCanvas = mount.querySelector<HTMLCanvasElement>('.ink-selected-strokes')!;
    Object.assign(interior, capture);
    const start = { x: 310, y: 230 };
    act(() => interior.dispatchEvent(pointerEvent('pointerdown', start, false)));
    selectedPaints = 0;
    for (let i = 1; i <= 12; i++) {
      act(() => {
        canvas.dispatchEvent(pointerEvent('pointermove', { ...start, x: start.x + 5 * i }, false));
        frame();
      });
    }
    expect(selectedPaints).toBe(0);
    expect(interior.getAttribute('points')).not.toBe(outline);
    expect(selectedCanvas.style.transform).toContain('translate3d');
    act(() => canvas.dispatchEvent(pointerEvent('pointerup', { ...start, x: start.x + 60 }, false)));
    expect(useInkStore.getState().strokesByTarget[targetId][0].points[0].x).toBeCloseTo(stroke.points[0].x + 60 / zoom);
    act(() => {
      canvas.dispatchEvent(pointerEvent('pointerdown', { x: 75, y: 470 }, false));
      canvas.dispatchEvent(pointerEvent('pointerup', { x: 75, y: 470 }, false));
    });
    expect(mount.querySelector('.ink-selection-interior')).toBeNull();
    expect(selectedCanvas.style.transform).toBe('');
  } finally {
    await act(() => root.unmount());
    mount.remove();
    previewBitmapCache.clear();
    await useInkStore.getState().flushPersistence();
    useInkStore.setState(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}, 30_000);
