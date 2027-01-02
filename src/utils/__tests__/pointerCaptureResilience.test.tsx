// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { InkCanvas } from '../../canvas/InkCanvas';
import { FloatingPenBox } from '../../components/FloatingPenBox';
import { PdfPageFrame } from '../../pdf/PdfPageFrame';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';

const noop = () => undefined;

function createThrowingCapture() {
  return vi.fn(() => {
    throw new DOMException('Invalid pointerId', 'NotFoundError');
  });
}

describe('pointer capture resilience when setPointerCapture throws', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('InkCanvas startTransform initializes, cancels cleanly, and allows subsequent transforms', () => {
    const targetId = 'board:throwing-capture';
    const board = newDocument('board', 'Throwing capture', 'throwing-capture');
    const stroke: Stroke = {
      id: 'stroke-1',
      targetId,
      layerId: 'main',
      cluster_id: null,
      dirty: true,
      createdAt: 0,
      updatedAt: 0,
      brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
      bbox: { minX: 10, minY: 10, maxX: 40, maxY: 40 },
      points: [
        { x: 10, y: 25, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 0 },
        { x: 40, y: 25, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      ],
    };
    useInkStore.setState({
      ...useInkStore.getInitialState(),
      documents: [board],
      activeTabId: board.id,
      activeTool: 'select-rect',
      strokesByTarget: { [targetId]: [stroke] },
    }, true);

    const { container } = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    );

    const canvas = container.querySelector<HTMLElement>('.ink-canvas')!;
    const throwingCapture = createThrowingCapture();
    Object.assign(canvas, { setPointerCapture: throwingCapture, hasPointerCapture: () => false, releasePointerCapture: noop });

    // Select the stroke first.
    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: 5, clientY: 5 });
    fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: 45, clientY: 45 });
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 0, clientX: 45, clientY: 45 });

    const interior = container.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    expect(interior).not.toBeNull();
    const interiorCapture = createThrowingCapture();
    Object.assign(interior, { setPointerCapture: interiorCapture, hasPointerCapture: () => false, releasePointerCapture: noop });

    // Start a transform when setPointerCapture throws, then cancel via pointercancel.
    fireEvent.pointerDown(interior, { pointerId: 2, pointerType: 'touch', button: 0, buttons: 1, clientX: 25, clientY: 25 });
    expect(interiorCapture).toHaveBeenCalledWith(2);
    fireEvent.pointerMove(canvas, { pointerId: 2, pointerType: 'touch', button: 0, buttons: 1, clientX: 60, clientY: 25 });
    fireEvent.pointerCancel(canvas, { pointerId: 2, pointerType: 'touch', button: 0, buttons: 0, clientX: 60, clientY: 25 });

    // Stroke should remain at its original position after cancel, and drag ref must not be stuck.
    expect(useInkStore.getState().strokesByTarget[targetId][0].bbox.minX).toBe(10);

    // A follow-up transform with a new pointerId must succeed cleanly.
    fireEvent.pointerDown(interior, { pointerId: 3, pointerType: 'touch', button: 0, buttons: 1, clientX: 25, clientY: 25 });
    fireEvent.pointerMove(canvas, { pointerId: 3, pointerType: 'touch', button: 0, buttons: 1, clientX: 75, clientY: 25 });
    fireEvent.pointerUp(canvas, { pointerId: 3, pointerType: 'touch', button: 0, buttons: 0, clientX: 75, clientY: 25 });

    expect(useInkStore.getState().strokesByTarget[targetId][0].bbox.minX).toBeGreaterThan(40);
  });

  it.each(['pointercancel', 'lostpointercapture'] as const)(
    'PdfPageFrame margin resize survives throwing setPointerCapture and cleans up on %s',
    (cancelEvent) => {
      const onReadingStateChange = vi.fn();
      const frame = { top: 0, contentWidth: 600, contentHeight: 800, width: 880, height: 940 };
      const { getByRole, getByLabelText } = render(
        <CanvasInteractionProvider onOpenPdf={noop}>
          <PdfPageFrame
            pdf={{ getPage: () => new Promise(() => undefined) } as unknown as PDFDocumentProxy}
            docId="margin-throw-test"
            pageNumber={1}
            isActive
            orderedPage={{ id: 1 }}
            frame={frame}
            zoom={2}
            scrollViewport={{ top: 0, left: 0, width: 1200, height: 900 }}
            layoutWidth={1200}
            marginPx={70}
            pulse={null}
            onReadingStateChange={onReadingStateChange}
            onActivate={noop}
            onPulseEnd={noop}
            onMeasure={noop}
            onPan={noop}
            onZoomChange={noop}
            onClip={noop}
            onClipSource={noop}
          />
        </CanvasInteractionProvider>,
      );

      const handle = getByRole('separator', { name: '拖拽调节 PDF 页边距' });
      const activePage = getByLabelText('第 1 页');
      const throwingCapture = createThrowingCapture();
      Object.assign(handle, {
        setPointerCapture: throwingCapture,
        hasPointerCapture: () => false,
        releasePointerCapture: vi.fn(),
      });

      fireEvent.pointerDown(handle, { pointerId: 11, pointerType: 'touch', button: 0, clientX: 880 });
      expect(throwingCapture).toHaveBeenCalledWith(11);
      fireEvent.pointerMove(handle, { pointerId: 11, pointerType: 'touch', button: 0, clientX: 960 });
      expect(activePage.querySelector('.pdf-margin-resize-preview')).not.toBeNull();

      if (cancelEvent === 'pointercancel') {
        fireEvent.pointerCancel(handle, { pointerId: 11, pointerType: 'touch', button: 0 });
      } else {
        fireEvent.lostPointerCapture(handle, { pointerId: 11, pointerType: 'touch', button: 0 });
      }
      expect(activePage.querySelector('.pdf-margin-resize-preview')).toBeNull();
      expect(onReadingStateChange).not.toHaveBeenCalled();

      // Verify no stuck drag ref: a second drag commits cleanly.
      fireEvent.pointerDown(handle, { pointerId: 12, pointerType: 'touch', button: 0, clientX: 880 });
      fireEvent.pointerMove(handle, { pointerId: 12, pointerType: 'touch', button: 0, clientX: 920 });
      fireEvent.pointerUp(handle, { pointerId: 12, pointerType: 'touch', button: 0, clientX: 920 });
      expect(onReadingStateChange).toHaveBeenCalledExactlyOnceWith({ marginPx: 90 });
    },
  );

  it('PdfPageFrame clip overlay survives throwing setPointerCapture and resets on pointercancel', () => {
    useInkStore.setState({ ...useInkStore.getInitialState(), clipMode: true }, true);
    const frame = { top: 0, contentWidth: 600, contentHeight: 800, width: 880, height: 940 };
    const { container } = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <PdfPageFrame
          pdf={{ getPage: () => new Promise(() => undefined) } as unknown as PDFDocumentProxy}
          docId="clip-throw-test"
          pageNumber={1}
          isActive
          orderedPage={{ id: 1 }}
          frame={frame}
          zoom={1}
          scrollViewport={{ top: 0, left: 0, width: 1200, height: 900 }}
          layoutWidth={1200}
          marginPx={70}
          pulse={null}
          linkMode
          onLinkRegion={noop}
          onReadingStateChange={noop}
          onActivate={noop}
          onPulseEnd={noop}
          onMeasure={noop}
          onPan={noop}
          onZoomChange={noop}
          onClip={noop}
          onClipSource={noop}
        />
      </CanvasInteractionProvider>,
    );

    const overlay = container.querySelector<HTMLDivElement>('.pdf-clip-overlay')!;
    expect(overlay).not.toBeNull();
    const throwingCapture = createThrowingCapture();
    Object.assign(overlay, {
      setPointerCapture: throwingCapture,
      getBoundingClientRect: () => new DOMRect(0, 0, 600, 800),
    });

    fireEvent.pointerDown(overlay, { pointerId: 21, pointerType: 'pen', button: 0, clientX: 20, clientY: 30 });
    expect(throwingCapture).toHaveBeenCalledWith(21);
    fireEvent.pointerMove(overlay, { pointerId: 21, pointerType: 'pen', button: 0, clientX: 120, clientY: 130 });
    expect(container.querySelector('.pdf-clip-selection')).not.toBeNull();

    fireEvent.pointerCancel(overlay, { pointerId: 21, pointerType: 'pen', button: 0 });
    expect(container.querySelector('.pdf-clip-selection')).toBeNull();

    // Subsequent clip drag initializes cleanly.
    fireEvent.pointerDown(overlay, { pointerId: 22, pointerType: 'pen', button: 0, clientX: 40, clientY: 50 });
    fireEvent.pointerMove(overlay, { pointerId: 22, pointerType: 'pen', button: 0, clientX: 140, clientY: 150 });
    expect(container.querySelector('.pdf-clip-selection')).not.toBeNull();
    fireEvent.lostPointerCapture(overlay, { pointerId: 22, pointerType: 'pen', button: 0 });
    expect(container.querySelector('.pdf-clip-selection')).toBeNull();
  });

  it('FloatingPenBox dock grip survives throwing setPointerCapture and resets on lostpointercapture', () => {
    useInkStore.setState({ ...useInkStore.getInitialState(), penBoxStyle: 'capsule', penBoxDock: 'bottom' }, true);
    const { container } = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <div style={{ position: 'relative', width: 1000, height: 700 }}>
          <FloatingPenBox />
        </div>
      </CanvasInteractionProvider>,
    );

    const box = container.querySelector<HTMLDivElement>('.ink-pen-box')!;
    const workspace = box.parentElement!;
    Object.defineProperty(box, 'offsetParent', { configurable: true, value: workspace });
    box.getBoundingClientRect = () => new DOMRect(400, 620, 200, 48);
    workspace.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 700);

    const grip = container.querySelector<HTMLButtonElement>('.ink-pen-grip')!;
    const throwingCapture = createThrowingCapture();
    Object.assign(grip, { setPointerCapture: throwingCapture });

    fireEvent.pointerDown(grip, { pointerId: 31, pointerType: 'touch', button: 0, clientX: 500, clientY: 640 });
    expect(throwingCapture).toHaveBeenCalledWith(31);
    fireEvent.pointerMove(grip, { pointerId: 31, pointerType: 'touch', button: 0, clientX: 40, clientY: 300 });
    expect(box.style.left).not.toBe('');

    fireEvent.lostPointerCapture(grip, { pointerId: 31, pointerType: 'touch', button: 0 });
    expect(box.style.left).toBe('');
  });
});
