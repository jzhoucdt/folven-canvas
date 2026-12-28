// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { strokeBounds } from '../../canvas/geometry';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import { PdfPageFrame } from '../PdfPageFrame';
import { computeFiniteInkWindow } from '../pdfViewportWindow';
import { previewBitmapCache } from '../previewBitmapCache';

function CheckLayout({ check }: { check?: () => void }) {
  useLayoutEffect(() => check?.(), [check]);
  return null;
}

it('paints ink at the PDF raster coordinates in the first layout pass of each zoom', async () => {
  const noop = () => undefined;
  const doc = newDocument('pdf', 'Zoom alignment', 'pdf-ink-zoom');
  const targetId = `pdf-page:${doc.id}:1` as const;
  const initial = useInkStore.getInitialState();
  const previous = useInkStore.getState();
  const world = { x: 223.25, y: 310.5 };
  const points = [world, { x: world.x + 18, y: world.y + 13 }].map((point, timestamp) =>
    ({ ...point, timestamp, pressure: .5, tiltX: 0, tiltY: 0 }));
  const brush = initial.brushSlots.find(({ kind }) => kind === 'gel')!;
  const stroke: Stroke = { id: 'zoom-ink', targetId, layerId: 'main', brush, points, bbox: strokeBounds({ brush, points }),
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1 };
  useInkStore.setState({ ...initial, activeTabId: doc.id, activePdfDocId: doc.id, documents: [doc], strokesByTarget: { [targetId]: [stroke] } });

  const deviceDpr = 2;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('devicePixelRatio', deviceDpr);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', noop);
  vi.stubGlobal('OffscreenCanvas', undefined);
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} quadraticCurveTo() {} closePath() {} });
  const paints = new Map<HTMLCanvasElement, number[]>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    if (!this.classList.contains('ink-static-canvas')) return null;
    let transform: number[] = [];
    const paint = () => { paints.set(this, transform); };
    return {
      canvas: this, clearRect: noop, save: noop, restore: noop, resetTransform: noop, beginPath: noop, rect: noop, clip: noop,
      setTransform: (...matrix: number[]) => { transform = matrix; },
      fill: paint, stroke: paint,
    } as unknown as CanvasRenderingContext2D;
  } as unknown as HTMLCanvasElement['getContext']);

  const pageWidth = 800.5;
  const pageHeight = 630.25;
  const frameTop = 55.5;
  const marginPx = 73;
  const renderPdf = vi.fn((_params: Parameters<PDFPageProxy['render']>[0]) => ({ promise: Promise.resolve(), cancel: noop }));
  const pdf = { getPage: async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: pageWidth * scale, height: pageHeight * scale }),
    render: renderPdf, cleanup: noop,
  }) } as unknown as PDFDocumentProxy;
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);

  const show = (zoom: number, scrollLeft: number, windowed?: boolean) => {
    const contentWidth = pageWidth * zoom;
    const height = pageHeight * zoom;
    const margin = marginPx * zoom;
    const width = contentWidth + margin * 2;
    const scrollViewport = { left: scrollLeft, top: 645.375, width: 1100.5, height: 800.25 };
    const layoutWidth = Math.max(width, scrollViewport.width);
    const check = windowed === undefined ? undefined : () => {
      const ink = mount.querySelector<HTMLElement>('.ink-canvas')!;
      const substrate = mount.querySelector<HTMLElement>('.pdf-raster-substrate')!;
      const raster = substrate.querySelector('canvas')!;
      const source = renderPdf.mock.calls.find(([params]) => params.canvas === raster)![0];
      expect(paints.size, `ink canvases painted during the ${zoom}x layout pass`).toBeGreaterThan(0);
      const [canvas, [xx, , , yy, tx, ty]] = [...paints][0];
      const rect = computeFiniteInkWindow({ frameLeft: (layoutWidth - width) / 2, frameTop, frameWidth: width, frameHeight: height, scrollViewport, deviceDpr });
      expect(rect.windowed).toBe(windowed);
      const left = parseFloat(ink.style.left) || 0;
      const top = parseFloat(ink.style.top) || 0;
      expect({ left, top }).toEqual({ left: rect.left, top: rect.top });
      for (const inkCanvas of ink.querySelectorAll<HTMLCanvasElement>('.ink-static-canvas')) {
        expect([inkCanvas.width, inkCanvas.height]).toEqual([Math.ceil(rect.width * deviceDpr), Math.ceil(rect.height * deviceDpr)]);
      }
      if (windowed) {
        expect(parseFloat(ink.style.width)).toBe(rect.width);
        expect(parseFloat(ink.style.height)).toBe(rect.height);
      }
      const toCssX = parseFloat(canvas.style.width) / canvas.width;
      const toCssY = parseFloat(canvas.style.height) / canvas.height;
      const rasterScaleX = source.transform![0] * source.viewport.width / pageWidth;
      const rasterScaleY = source.transform![3] * source.viewport.height / pageHeight;
      const pdfX = parseFloat(substrate.style.left) + world.x * rasterScaleX * parseFloat(substrate.style.width) / raster.width;
      const pdfY = world.y * rasterScaleY * parseFloat(substrate.style.height) / raster.height;
      expect(tx * toCssX).toBeCloseTo(margin - left, 10);
      expect(ty * toCssY).toBeCloseTo(-top, 10);
      expect(left + (world.x * xx + tx) * toCssX).toBeCloseTo(pdfX, 10);
      expect(top + (world.y * yy + ty) * toCssY).toBeCloseTo(pdfY, 10);
    };
    return root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfPageFrame pdf={pdf} docId={doc.id} pageNumber={1} isActive orderedPage={{ id: 1 }}
        scrollViewport={scrollViewport} layoutWidth={layoutWidth} frame={{ top: frameTop, contentWidth, contentHeight: height, width, height }}
        zoom={zoom} marginPx={marginPx} pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop}
        onPan={noop} onZoomChange={noop} onReadingStateChange={noop} onClip={noop} onClipSource={noop} />
      <CheckLayout check={check} />
    </CanvasInteractionProvider>);
  };
  try {
    await act(() => show(1, 0));
    for (const [zoom, left, windowed] of [[3.15, 510.25, true], [4.35, 60.375, true], [1.25, 0, false]] as const) {
      paints.clear();
      await act(() => show(zoom, left, windowed));
    }
  } finally {
    await act(() => root.unmount());
    mount.remove();
    previewBitmapCache.clear();
    useInkStore.setState(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
