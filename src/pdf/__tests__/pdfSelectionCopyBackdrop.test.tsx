// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { createCanvas, Image, loadImage, Path2D, type Canvas } from '@napi-rs/canvas';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { SELECTION_COPY_PADDING } from '../../canvas/clipboard';
import { createDefaultLayers } from '../../store/layers';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { BBox, PaperPattern, Stroke } from '../../types/ink';
import * as capture from '../pdfClipCapture';
import { PdfPageFrame } from '../PdfPageFrame';
import { previewBitmapCache } from '../previewBitmapCache';

const noop = () => undefined;
const pageWidth = 160;
const pageHeight = 100;
const margin = 80;
const pageBounds = { minX: 0, minY: 0, maxX: pageWidth, maxY: pageHeight };
const pageColor = [0, 128, 0, 255];
const blank = [255, 255, 255, 255];
const black = [0, 0, 0, 255];

class TestClipboardItem {
  constructor(readonly formats: Record<string, Blob>) {}
}

function readBlob(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

const scenarios: { name: string; boxes: BBox[]; captures: boolean; baseVisible?: boolean; paper?: PaperPattern }[] = [
  { name: 'all page edges', boxes: [{ minX: -7, minY: 6, maxX: 6, maxY: 12 }, { minX: 154, minY: 87, maxX: 167, maxY: 94 }], captures: true },
  { name: 'left margin only', boxes: [{ minX: -62, minY: 15, maxX: -52, maxY: 25 }], captures: false },
  { name: 'right margin only', boxes: [{ minX: 209, minY: 15, maxX: 222, maxY: 25 }], captures: false },
  { name: 'less than one unit of PDF overlap', boxes: [{ minX: -35, minY: 15, maxX: -17.5, maxY: 25 }], captures: false },
  { name: 'hidden base layer', boxes: [{ minX: 15, minY: 15, maxX: 25, maxY: 25 }], captures: false, baseVisible: false },
  { name: 'virtual note page', boxes: [{ minX: 15, minY: 15, maxX: 25, maxY: 25 }], captures: false, paper: 'blank' },
];

it.each(scenarios)('copies a PDF selection via Ctrl+C ($name)', async ({ boxes, captures, baseVisible = true, paper }) => {
  const previous = useInkStore.getState();
  const doc = newDocument('pdf', 'Selection backdrop', 'pdf-selection-backdrop');
  const targetId = `pdf-page:${doc.id}:1` as const;
  const strokes: Stroke[] = boxes.map((bbox, index) => ({
    id: `annotation-${index}`, targetId, layerId: 'tool:shape', bbox, points: [],
    dirty: false, cluster_id: null, createdAt: 1, updatedAt: 1,
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#000000', size: 1, opacity: 1, smoothing: 0 },
    shape: { kind: 'rect', x1: bbox.minX, y1: bbox.minY, x2: bbox.maxX, y2: bbox.maxY,
      fillMode: 'fill', strokeColor: '#000000', fillColor: '#000000', strokeWidth: 1, opacity: 1 },
  }));
  const layers = createDefaultLayers().map((layer) => layer.id === 'base' ? { ...layer, visible: baseVisible } : layer);
  useInkStore.setState({ ...useInkStore.getInitialState(), documents: [{ ...doc, layers }],
    activeTabId: doc.id, activePdfDocId: doc.id, activeTool: 'select-rect', strokesByTarget: { [targetId]: strokes } }, true);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('devicePixelRatio', 1);
  vi.stubGlobal('Image', Image);
  vi.stubGlobal('Path2D', Path2D);
  vi.stubGlobal('ClipboardItem', TestClipboardItem);
  vi.stubGlobal('createImageBitmap', async (blob: Blob) =>
    Object.assign(await loadImage(new Uint8Array(await readBlob(blob))), { close() {} }));
  const write = vi.fn(async (_items: TestClipboardItem[]) => undefined);
  vi.stubGlobal('navigator', { clipboard: { write } });
  const rasters = new WeakMap<HTMLCanvasElement, Canvas>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    if (this.parentElement) return null;
    let raster = rasters.get(this);
    if (!raster || raster.width !== this.width || raster.height !== this.height) {
      raster = createCanvas(this.width, this.height);
      rasters.set(this, raster);
    }
    return raster.getContext('2d');
  } as unknown as HTMLCanvasElement['getContext']);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
    callback(new Blob([new Uint8Array(rasters.get(this)!.encodeSync('png'))], { type: 'image/png' }));
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
    return rasters.get(this)!.toDataURL('image/png');
  });
  const captureRegion = vi.spyOn(capture, 'capturePdfRegionToDataUrl');
  const getViewport = ({ scale, offsetX = 0, offsetY = 0 }: { scale: number; offsetX?: number; offsetY?: number }) =>
    ({ width: pageWidth * scale, height: pageHeight * scale, scale, offsetX, offsetY });
  const render = ({ canvas, viewport }: { canvas: HTMLCanvasElement; viewport: ReturnType<typeof getViewport> }) => {
    const ctx = canvas.getContext('2d')!;
    ctx.save();
    ctx.translate(viewport.offsetX, viewport.offsetY);
    ctx.scale(viewport.scale, viewport.scale);
    ctx.fillStyle = '#008000';
    ctx.fillRect(0, 0, pageWidth, pageHeight);
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(4, 2, 2, 1);
    ctx.restore();
    return { promise: Promise.resolve(), cancel: noop };
  };
  const page = { getViewport, render, cleanup: noop };
  const pdf = { getPage: async () => page } as unknown as PDFDocumentProxy;
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  try {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfPageFrame pdf={pdf} docId={doc.id} pageNumber={1} isActive orderedPage={{ id: 1, paper }}
        scrollViewport={{ top: 0, left: 0, width: 800, height: 600 }} layoutWidth={800}
        frame={{ top: 0, contentWidth: pageWidth, contentHeight: pageHeight, width: pageWidth + 2 * margin, height: pageHeight }}
        zoom={1} marginPx={margin} pulse={null} onReadingStateChange={noop} onPulseEnd={noop} onMeasure={noop}
        onActivate={noop} onPan={noop} onZoomChange={noop} onClip={noop} onClipSource={noop} />
    </CanvasInteractionProvider>));
    expect(Boolean(mount.querySelector('.pdf-page-raster'))).toBe(baseVisible && !paper);
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => false, releasePointerCapture: noop });
    const pointer = (type: string, x: number, y: number) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      pointerType: 'mouse', pointerId: 1, clientX: x + margin, clientY: y,
    }));
    const start = boxes[0];
    const end = boxes[boxes.length - 1];
    await act(() => {
      pointer('pointerdown', start.minX - 3, start.minY - 3);
      pointer('pointermove', end.maxX + 3, end.maxY + 3);
      pointer('pointerup', end.maxX + 3, end.maxY + 3);
    });
    const shortcut = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      canvas.dispatchEvent(shortcut);
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    });
    expect(shortcut.defaultPrevented).toBe(true);
    if (captures) {
      expect(captureRegion).toHaveBeenCalledExactlyOnceWith(pdf, page, pageBounds, 1, expect.any(AbortSignal), expect.any(Function));
    } else {
      expect(captureRegion).not.toHaveBeenCalled();
    }

    const png = write.mock.calls[0][0][0].formats['image/png'];
    expect(png.type).toBe('image/png');
    const image = await loadImage(new Uint8Array(await readBlob(png)));
    const output = createCanvas(image.width, image.height).getContext('2d');
    output.drawImage(image, 0, 0);
    const scale = 2;
    const left = start.minX - SELECTION_COPY_PADDING;
    const top = start.minY - SELECTION_COPY_PADDING;
    const pixel = (x: number, y: number) => Array.from(output.getImageData((x - left) * scale, (y - top) * scale, 1, 1).data);
    expect(image.width).toBe(Math.ceil((end.maxX - left + SELECTION_COPY_PADDING) * scale));
    expect(image.height).toBe(Math.ceil((end.maxY - top + SELECTION_COPY_PADDING) * scale));
    expect(pixel(start.minX + 2, start.minY + 2)).toEqual(black);
    expect(pixel(left, top)).toEqual(paper ? [248, 247, 240, 255] : blank);
    if (captures) {
      expect(pixel(3, 2)).toEqual(pageColor);
      expect(pixel(4, 2)).toEqual([255, 0, 0, 255]);
      expect(pixel(6, 2)).toEqual(pageColor);
      expect(pixel(4, 8)).toEqual(black);
      expect(pixel(8, 8)).toEqual(pageColor);
      expect(pixel(8, 99)).toEqual(pageColor);
      for (const [x, y] of [[-1, 25], [pageWidth, 25], [10, -1], [10, pageHeight]]) {
        expect(pixel(x, y)).toEqual(blank);
      }
    }
  } finally {
    await act(() => root.unmount());
    mount.remove();
    previewBitmapCache.clear();
    localStorage.clear();
    useInkStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
