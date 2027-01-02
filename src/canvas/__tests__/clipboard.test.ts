// @vitest-environment jsdom
import { createCanvas, Image, loadImage, Path2D, type Canvas } from '@napi-rs/canvas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultLayers } from '../../store/layers';
import type { InkSelection, PaperConfig } from '../../types/ink';
import { copySelection, readClipboard, renderRegionCopyPng, renderSelectionCopyPng, SELECTION_COPY_PADDING, selectionPng, validateSelection } from '../clipboard';
import { emptySelection } from '../geometry';

const selection: InkSelection = {
  strokes: [{
    id: 'rectangle', targetId: 'pdf-page:source:1', layerId: 'main', points: [], dirty: false, cluster_id: null, createdAt: 1, updatedAt: 1,
    bbox: { minX: 31, minY: -7, maxX: 51, maxY: 3 },
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#000000', size: 1, opacity: 1, smoothing: 0 },
    shape: { kind: 'rect', x1: 31, y1: -7, x2: 51, y2: 3, fillMode: 'fill', strokeColor: '#000000', fillColor: '#000000', strokeWidth: 1, opacity: 1 },
  }],
  notes: [], images: [], clips: [], pageFrames: [],
};
const kokuyo: PaperConfig = { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 24, opacity: 1 };
const kokuyoPixel = [248, 247, 240, 255];
const whitePixel = [255, 255, 255, 255];
const blackPixel = [0, 0, 0, 255];
const greenPixel = [32, 160, 96, 255];

class TestClipboardItem {
  constructor(readonly formats: Record<string, Blob | Promise<Blob>>) {}
}

function readBlob(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

async function rasterize(png: Blob) {
  const image = await loadImage(new Uint8Array(await readBlob(png)));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  return { width: canvas.width, height: canvas.height, pixel: (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data) };
}

describe('PNG and native clipboard selection', () => {
  it('uses the copy-selection PNG defaults for the reusable drag renderer', async () => {
    const options = { layers: createDefaultLayers(), paper: kokuyo, darkPaper: false, docRefCover: () => undefined };
    const [copyPng, directPng] = await Promise.all([
      renderSelectionCopyPng(selection, options),
      selectionPng(selection, { ...options, includePaperBackground: true, padding: 18 }),
    ]);
    expect(Array.from(new Uint8Array(await readBlob(copyPng)))).toEqual(Array.from(new Uint8Array(await readBlob(directPng))));
  });

  it('renders a substrate-only region when no ink objects intersect it', async () => {
    vi.stubGlobal('Image', Image);
    const source = createCanvas(20, 20);
    source.getContext('2d').fillStyle = '#20a060';
    source.getContext('2d').fillRect(0, 0, 20, 20);
    const captureSubstrate = vi.fn(async () => null);
    const png = await renderRegionCopyPng({ minX: 5, minY: 7, maxX: 15, maxY: 17 }, emptySelection, {
      captureSubstrate,
      substrate: { imageDataUrl: source.toDataURL('image/png'), bounds: { minX: 5, minY: 7, maxX: 15, maxY: 17 }, opacity: 0.5 },
    });
    const { width, height, pixel } = await rasterize(png);
    expect([width, height]).toEqual([20, 20]);
    expect(pixel(10, 10)).toEqual([142, 207, 174, 255]);
    expect(captureSubstrate).not.toHaveBeenCalled();
  });

  let write: ReturnType<typeof vi.fn<(items: TestClipboardItem[]) => Promise<void>>>;

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal('createImageBitmap', async (blob: Blob) => Object.assign(await loadImage(new Uint8Array(await readBlob(blob))), { close() {} }));
    vi.stubGlobal('Path2D', Path2D);
    vi.stubGlobal('ClipboardItem', TestClipboardItem);
    write = vi.fn(async (items: TestClipboardItem[]) => { await items[0].formats['image/png']; });
    vi.stubGlobal('navigator', { clipboard: { write } });
    // Keep the native raster in sync when the tiled renderer resizes its canvas.
    const rasters = new WeakMap<HTMLCanvasElement, Canvas>();
    for (const dimension of ['width', 'height'] as const) {
      const setDimension = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, dimension)!.set!;
      vi.spyOn(HTMLCanvasElement.prototype, dimension, 'set').mockImplementation(function (this: HTMLCanvasElement, value: number) {
        setDimension.call(this, value);
        const raster = rasters.get(this);
        if (raster) raster[dimension] = this[dimension];
      });
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      const raster = createCanvas(this.width, this.height);
      rasters.set(this, raster);
      return raster.getContext('2d');
    } as unknown as HTMLCanvasElement['getContext']);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
      const raster = rasters.get(this)!;
      callback(new Blob([new Uint8Array(raster.encodeSync('png'))], { type: 'image/png' }));
    });
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function copy(options?: Parameters<typeof copySelection>[1]) {
    await copySelection(selection, options);
    const { formats } = write.mock.lastCall![0][0];
    const png = await formats['image/png'];
    expect(png.type).toBe('image/png');
    return { formats, png, raster: await rasterize(png) };
  }

  it('does not write after a blur even if focus has returned by PNG completion', async () => {
    let finishCapture!: (value: null) => void;
    const captureSubstrate = vi.fn(() => new Promise<null>((resolve) => { finishCapture = resolve; }));
    const copied = copySelection(selection, { captureSubstrate });
    window.dispatchEvent(new Event('blur'));
    finishCapture(null);
    await expect(copied).resolves.toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'Kokuyo', options: { paper: kokuyo }, rgba: kokuyoPixel },
    { name: 'white paper', options: { paper: { ...kokuyo, tone: 'white', pattern: 'blank' }, includePaperBackground: true }, rgba: whitePixel },
    { name: 'light PDF fallback', options: undefined, rgba: whitePixel },
    { name: 'dark PDF fallback', options: { darkPaper: true }, rgba: [24, 26, 31, 255] },
  ] satisfies { name: string; options?: Parameters<typeof copySelection>[1]; rgba: number[] }[])(
    'adds an opaque $name background and 18 units of padding per edge', async ({ options, rgba }) => {
      const { raster } = await copy(options);
      expect([raster.width, raster.height]).toEqual([(20 + 2 * 18) * 2, (10 + 2 * 18) * 2]);
      expect(raster.pixel(0, 0)).toEqual(rgba);
      expect(raster.pixel(35, 40)).toEqual(rgba);
      expect(raster.pixel(36, 40)).toEqual([0, 0, 0, 255]);
    },
  );

  it.each(['dot-ruled', 'grid', 'dot', 'ruled'] as const)('aligns the %s pattern to selection world coordinates', async (pattern) => {
    const { raster } = await copy({ paper: { ...kokuyo, pattern } });
    expect(raster.pixel(22, 2)).toEqual([207, 220, 226, 255]); // World point (24, -24).
    expect(raster.pixel(21, 1)).toEqual(kokuyoPixel);
  });

  it('keeps PNG padding transparent when disabled, even with a paper configuration', async () => {
    const { raster } = await copy({ paper: kokuyo, darkPaper: true, includePaperBackground: false, padding: 5 });
    expect([raster.width, raster.height]).toEqual([60, 40]);
    expect(raster.pixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(raster.pixel(10, 15)).toEqual([0, 0, 0, 255]);
  });

  it('composites the PDF through the selection padding and preserves exact vectors in HTML and image-only paste', async () => {
    vi.stubGlobal('Image', Image);
    const page = createCanvas(112, 42);
    const context = page.getContext('2d');
    context.fillStyle = '#20a060';
    context.fillRect(0, 0, page.width, page.height);
    const captureSubstrate = vi.fn(async () => ({
      imageDataUrl: page.toDataURL('image/png'), bounds: { minX: 13, minY: 0, maxX: 69, maxY: 21 },
    }));
    const { formats, png, raster } = await copy({ paper: kokuyo, captureSubstrate });
    expect(captureSubstrate).toHaveBeenCalledExactlyOnceWith({ minX: 13, minY: -25, maxX: 69, maxY: 21 }, expect.any(AbortSignal));
    const html = new TextDecoder().decode(await readBlob(await formats['text/html']));
    const file = new File([png], 'selection.png', { type: png.type });
    const data = {
      types: ['text/html', 'image/png'], getData: (type: string) => type === 'text/html' ? html : '',
      items: [], files: [file],
    } as unknown as DataTransfer;

    expect(raster.pixel(0, 0)).toEqual(kokuyoPixel);
    expect(raster.pixel(0, 49)).toEqual(kokuyoPixel);
    expect(raster.pixel(0, 50)).toEqual(greenPixel); // World (13, 0), in the left padding.
    expect(raster.pixel(111, 91)).toEqual(greenPixel); // Last pixel of the right and bottom padding.
    expect(raster.pixel(36, 50)).toEqual(blackPixel); // World (31, 0), where the ink covers the PDF.
    const document = new DOMParser().parseFromString(html, 'text/html');
    expect(JSON.parse(document.querySelector('div')!.getAttribute('data-inkos-clipboard')!)).toEqual({ version: 1, selection });
    const pasted = await readClipboard(data);
    expect(pasted).toEqual({ kind: 'inkos', selection });
    const imageOnly = { types: ['image/png'], getData: () => '', items: [], files: [file] } as unknown as DataTransfer;
    expect(await readClipboard(imageOnly)).toEqual(pasted);
    if (pasted?.kind !== 'inkos') throw new Error('Expected an editable InkOS selection');
    const internal = await rasterize(await selectionPng(pasted.selection, { padding: SELECTION_COPY_PADDING }));
    expect(internal.pixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(internal.pixel(36, 40)).toEqual(blackPixel);
  });

  it('aligns the PDF pixels and ink when the selection extends beyond all four page edges', async () => {
    vi.stubGlobal('Image', Image);
    const page = createCanvas(180, 128);
    const context = page.getContext('2d');
    context.fillStyle = '#20a060';
    context.fillRect(0, 0, page.width, page.height);
    context.fillStyle = '#ff0000';
    context.fillRect(178, 126, 2, 2);
    const stroke = selection.strokes[0];
    const expanded: InkSelection = { ...selection, strokes: [stroke,
      { ...stroke, id: 'left', bbox: { minX: -6, minY: 20, maxX: -3, maxY: 24 },
        shape: { ...stroke.shape!, x1: -6, y1: 20, x2: -3, y2: 24 } },
      { ...stroke, id: 'right', bbox: { minX: 94, minY: 67, maxX: 100, maxY: 73 },
        shape: { ...stroke.shape!, x1: 94, y1: 67, x2: 100, y2: 73 } },
    ] };
    const captureSubstrate = vi.fn(async () => ({
      imageDataUrl: page.toDataURL('image/png'), bounds: { minX: 0, minY: 0, maxX: 90, maxY: 64 },
    }));
    const png = await renderSelectionCopyPng(expanded, { captureSubstrate });
    expect(captureSubstrate).toHaveBeenCalledExactlyOnceWith({ minX: -24, minY: -25, maxX: 118, maxY: 91 }, expect.any(AbortSignal));
    const { width, height, pixel } = await rasterize(png);
    expect([width, height]).toEqual([284, 232]);
    expect(pixel(47, 50)).toEqual(whitePixel); // Left of the page.
    expect(pixel(48, 49)).toEqual(whitePixel); // Above the page.
    expect(pixel(48, 50)).toEqual(greenPixel); // First PDF pixel.
    expect(pixel(109, 50)).toEqual(greenPixel); // Last PDF pixel before the stroke.
    expect(pixel(110, 50)).toEqual(blackPixel); // First stroke pixel on the PDF.
    expect(pixel(227, 177)).toEqual([255, 0, 0, 255]); // Last PDF pixel.
    expect(pixel(228, 177)).toEqual(whitePixel); // Right of the page.
    expect(pixel(227, 178)).toEqual(whitePixel); // Below the page.
    expect(pixel(36, 90)).toEqual(blackPixel); // Ink in the left margin.
    expect(pixel(236, 184)).toEqual(blackPixel); // Ink in the right/bottom margin.
  });

  it.each([false, true])('fills only the transparent PDF bounds when paper background is disabled (tiled: %s)', async (tiled) => {
    vi.stubGlobal('Image', Image);
    const page = createCanvas(60, 32);
    const context = page.getContext('2d');
    context.fillStyle = '#20a060';
    context.fillRect(0, 0, 4, 4);
    const bounds = { minX: 25, minY: 0, maxX: 55, maxY: 16 };
    const captureSubstrate = vi.fn(async () => ({ imageDataUrl: page.toDataURL('image/png'), bounds }));
    const png = await selectionPng(selection, {
      padding: SELECTION_COPY_PADDING, includePaperBackground: false, captureSubstrate,
      ...(tiled ? { maxSingleCanvasDim: 64, maxTileWidth: 40, maxStripHeight: 40 } : {}),
    });
    const { pixel } = await rasterize(png);
    expect(pixel(23, 50)).toEqual([0, 0, 0, 0]);
    expect(pixel(24, 50)).toEqual(greenPixel);
    expect(pixel(28, 50)).toEqual(whitePixel);
    expect(pixel(36, 50)).toEqual(blackPixel);
    expect(pixel(83, 81)).toEqual(whitePixel);
    expect(pixel(84, 81)).toEqual([0, 0, 0, 0]);
    expect(pixel(83, 82)).toEqual([0, 0, 0, 0]);
  });

  it('still writes the ink PNG when backdrop capture fails', async () => {
    const captureSubstrate = vi.fn(async () => { throw new Error('Capture failed'); });
    const { raster } = await copy({ captureSubstrate });
    expect(captureSubstrate).toHaveBeenCalledOnce();
    expect(raster.pixel(0, 50)).toEqual(whitePixel);
    expect(raster.pixel(36, 50)).toEqual(blackPixel);
  });

  it('mirrors the vectors immediately and cancels superseded capture even when copying the same selection', async () => {
    const captureSubstrate = vi.fn((_region, signal: AbortSignal) => new Promise<null>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const stale = copySelection(selection, { captureSubstrate });
    expect(JSON.parse(localStorage.getItem('inkos-clipboard-v1')!)).toEqual({ version: 1, selection });
    expect(await readClipboard(null)).toEqual({ kind: 'inkos', selection });
    expect(write).not.toHaveBeenCalled();
    const newest = copySelection(selection, { captureSubstrate: async () => null });
    expect(captureSubstrate.mock.calls[0][1].aborted).toBe(true);
    expect(await stale).toBe(false);
    expect(await newest).toBe(true);
    expect(write).toHaveBeenCalledOnce();
  });

  it('propagates a cancelled region capture and honours cancellation of a clipboard capture', async () => {
    const region = { minX: -5, minY: 7, maxX: 10, maxY: 17 };
    const controller = new AbortController();
    const captureSubstrate = vi.fn(async (_bounds, signal: AbortSignal) => {
      controller.abort();
      signal.throwIfAborted();
      return null;
    });
    await expect(renderRegionCopyPng(region, emptySelection, { captureSubstrate, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(captureSubstrate).toHaveBeenCalledExactlyOnceWith(region, controller.signal);

    const copyController = new AbortController();
    expect(await copySelection(selection, { signal: copyController.signal, captureSubstrate: async () => {
      copyController.abort();
      return null;
    } })).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it('paints a covered mask over the PDF clip in the clipboard PNG and keeps both editable', async () => {
    vi.stubGlobal('Image', Image);
    const page = createCanvas(120, 80);
    const context = page.getContext('2d');
    context.fillStyle = '#00ff00';
    context.fillRect(0, 0, page.width, page.height);
    const stroke = selection.strokes[0];
    const masked: InkSelection = {
      ...emptySelection,
      strokes: [{ ...stroke, layerId: 'tool:shape', bbox: { minX: 10, minY: 20, maxX: 90, maxY: 70 },
        shape: { ...stroke.shape!, x1: 10, y1: 20, x2: 90, y2: 70, maskReveal: true, revealed: false, fillColor: '#ff0000' } }],
      clips: [{ id: 'clip', targetId: stroke.targetId, layerId: 'tool:images', x: 0, y: 0, width: 120, height: 80,
        sourceDocId: 'source', sourcePage: 144, sourceRect: { minX: 0, minY: 0, maxX: 120, maxY: 80 },
        imageDataUrl: page.toDataURL('image/png'), createdAt: 1 }],
    };
    const png = await selectionPng(masked, { padding: 0 });
    const { pixel } = await rasterize(png);
    expect(pixel(200, 100)).toEqual([0, 255, 0, 255]);
    expect(pixel(60, 100)).toEqual([255, 0, 0, 255]);
    const html = `<div data-inkos-clipboard='${JSON.stringify({ version: 1, selection: masked })}'></div>`;
    const data = { getData: (type: string) => type === 'text/html' ? html : '' } as DataTransfer;
    expect(await readClipboard(data)).toEqual({ kind: 'inkos', selection: masked });

    const reversed = await rasterize(await selectionPng(masked, { padding: 0, layers: createDefaultLayers().reverse() }));
    expect(reversed.pixel(60, 100)).toEqual([255, 0, 0, 255]);
  });

  it.each(['flat', 'normal', 'reversed'] as const)('copies page frames under ink and text with masks on top (%s)', async (order) => {
    vi.stubGlobal('Image', Image);
    const preview = createCanvas(120, 80);
    const context = preview.getContext('2d');
    context.fillStyle = '#00ff00';
    context.fillRect(0, 0, 120, 80);
    const stroke = selection.strokes[0];
    const targetId = stroke.targetId;
    const source: InkSelection = {
      ...emptySelection,
      pageFrames: [{ id: 'frame', targetId, docId: 'source', page: 2, x: 0, y: 0, w: 120, h: 80, z: 3,
        layerId: 'tool:images', createdAt: 1 }],
      notes: [{ id: 'note', targetId, layerId: 'tool:text', content: 'answer', collapsed: true,
        x: 70, y: 35, width: 40, height: 32, createdAt: 1, updatedAt: 1 }],
      strokes: [{ ...stroke, id: 'mask', layerId: 'tool:shape', bbox: { minX: 10, minY: 20, maxX: 60, maxY: 70 },
        shape: { ...stroke.shape!, x1: 10, y1: 20, x2: 60, y2: 70, maskReveal: true, revealed: false, fillColor: '#ff0000' } },
      { ...stroke, layerId: 'tool:gel', bbox: { minX: 15, minY: 15, maxX: 95, maxY: 33 },
        shape: { ...stroke.shape!, x1: 15, y1: 15, x2: 95, y2: 33, fillColor: '#0000ff' } }],
    };
    const layers = order === 'flat' ? undefined : createDefaultLayers();
    if (order === 'reversed') layers!.reverse();
    const png = await selectionPng(source, { padding: 0, layers, pageFramePreview: () => preview.toDataURL('image/png') });
    const { pixel } = await rasterize(png);
    expect(pixel(200, 150)).toEqual([0, 255, 0, 255]);
    expect(pixel(160, 50)).toEqual([0, 0, 255, 255]);
    expect(pixel(160, 80)).toEqual([246, 246, 248, 255]);
    expect(pixel(60, 50)).toEqual([255, 0, 0, 255]);
    expect(pixel(60, 100)).toEqual([255, 0, 0, 255]);
    const html = `<div data-inkos-clipboard='${JSON.stringify({ version: 1, selection: source })}'></div>`;
    expect(await readClipboard({ getData: () => html } as unknown as DataTransfer)).toEqual({ kind: 'inkos', selection: source });
  });

  it('preserves a referenced PDF page in a native clipboard selection and paints a PNG placeholder', async () => {
    const frame = { id: 'frame', targetId: 'board:test' as const, docId: 'source', page: 2, x: 5, y: 10, w: 60, h: 80, z: 2, createdAt: 0 };
    const framesOnly = { ...emptySelection, pageFrames: [frame] };
    await copySelection(framesOnly, { includePaperBackground: false, padding: 0 });
    const { formats } = write.mock.lastCall![0][0];
    const html = new TextDecoder().decode(await readBlob(await formats['text/html']));
    const data = { types: ['text/html'], getData: () => html, items: [], files: [] } as unknown as DataTransfer;
    expect(await readClipboard(data)).toEqual({ kind: 'inkos', selection: framesOnly });
    const { pixel } = await rasterize(await formats['image/png']);
    expect(pixel(100, 100)).toEqual(whitePixel);
    expect(validateSelection({ strokes: [], notes: [], images: [], clips: [] })).toEqual(emptySelection);
  });
});
