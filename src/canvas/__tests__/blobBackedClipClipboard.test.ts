// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { createCanvas, Image, loadImage, Path2D, type Canvas } from '@napi-rs/canvas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { createDefaultLayers } from '../../store/layers';
import { clearEntityImageUrlCache, extractInlineImageToBlob } from '../../sync/clipBlobStorage';
import type { CanvasImage, InkSelection, PdfClipCard } from '../../types/ink';
import { copySelection, readClipboard, renderRegionCopyPng, renderSelectionCopyPng, validateSelection } from '../clipboard';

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
  return {
    width: canvas.width,
    height: canvas.height,
    pixel: (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data),
  };
}

function solidPngDataUrl(hex: string, width = 40, height = 24): string {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = hex;
  ctx.fillRect(0, 0, width, height);
  return canvas.toDataURL('image/png');
}

describe('blob-backed PDF clips and canvas images in clipboard rendering and copy/paste', () => {
  const objectUrlMap = new Map<string, Blob>();
  const storedBlobs = new Map<string, { sha256: string; blob: Blob }>();
  let urlCounter = 0;

  beforeEach(async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal('createImageBitmap', async (blob: Blob) => Object.assign(await loadImage(new Uint8Array(await readBlob(blob))), { close() {} }));
    await inkDb.open();
    clearEntityImageUrlCache();
    objectUrlMap.clear();
    storedBlobs.clear();
    urlCounter = 0;

    // jsdom's fake-indexeddb structuredClone strips jsdom Blob prototypes to `{}`; preserve real Blob objects in-memory.
    vi.spyOn(inkDb.blobs, 'put').mockImplementation((async (record: { sha256: string; blob: Blob }) => {
      storedBlobs.set(record.sha256, record);
      return record.sha256;
    }) as typeof inkDb.blobs.put);
    vi.spyOn(inkDb.blobs, 'get').mockImplementation((async (sha256: string) => storedBlobs.get(sha256)) as typeof inkDb.blobs.get);

    // @napi-rs/canvas Image cannot load jsdom blob: URLs directly, so map object URLs back to data URLs in test Image shim
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      const url = `blob:test-clip-${++urlCounter}`;
      objectUrlMap.set(url, blob as Blob);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      objectUrlMap.delete(url);
    });
    vi.stubGlobal('Path2D', Path2D);
    vi.stubGlobal('ClipboardItem', TestClipboardItem);
    const rasters = new WeakMap<HTMLCanvasElement, Canvas>();
    const drawnTexts: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      const raster = createCanvas(this.width, this.height);
      rasters.set(this, raster);
      const ctx = raster.getContext('2d');
      const rawFillText = ctx.fillText.bind(ctx);
      ctx.fillText = ((text: string, ...args: unknown[]) => {
        drawnTexts.push(text);
        return (rawFillText as (...params: unknown[]) => void)(text, ...args);
      }) as typeof ctx.fillText;
      return ctx;
    } as unknown as HTMLCanvasElement['getContext']);
    (globalThis as unknown as { __drawnTexts?: string[] }).__drawnTexts = drawnTexts;
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
      const raster = rasters.get(this)!;
      callback(new Blob([new Uint8Array(raster.encodeSync('png'))], { type: 'image/png' }));
    });

    const nativeSrcSetter = Object.getOwnPropertyDescriptor(Image.prototype, 'src')?.set;
    class BlobAwareImage extends Image {
      private ready: Promise<void> = Promise.resolve();
      constructor() {
        super();
        Object.defineProperty(this, 'src', {
          configurable: true,
          set: (value: string) => {
            const blob = objectUrlMap.get(value);
            if (blob) {
              this.ready = readBlob(blob).then((buffer) => {
                const bytes = new Uint8Array(buffer);
                let binary = '';
                for (const byte of bytes) binary += String.fromCharCode(byte);
                nativeSrcSetter?.call(this, `data:${blob.type || 'image/png'};base64,${btoa(binary)}`);
                return super.decode();
              });
            } else {
              nativeSrcSetter?.call(this, value);
              this.ready = super.decode();
            }
          },
        });
      }
      override decode() { return this.ready; }
    }

    vi.stubGlobal('Image', BlobAwareImage);
  });

  afterEach(async () => {
    clearEntityImageUrlCache();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves blob-backed PdfClipCard and CanvasImage pixels and renders the clip card + page badge in renderSelectionCopyPng and renderRegionCopyPng', async () => {
    const clipMeta = await extractInlineImageToBlob(solidPngDataUrl('#2563EB', 80, 40));
    const imgMeta = await extractInlineImageToBlob(solidPngDataUrl('#16A34A', 60, 40));

    const clip: PdfClipCard = {
      id: 'clip-p35',
      targetId: 'board:linalg',
      layerId: 'tool:images',
      sourceDocId: 'pdf-linalg',
      sourcePage: 35,
      sourceRect: { minX: 0, minY: 0, maxX: 80, maxY: 40 },
      imageDataUrl: '',
      ...clipMeta,
      x: 10,
      y: 10,
      width: 100,
      height: 50,
      createdAt: 1,
    };
    const image: CanvasImage = {
      id: 'img-green',
      targetId: 'board:linalg',
      layerId: 'tool:images',
      imageDataUrl: '',
      ...imgMeta,
      x: 10,
      y: 80,
      width: 80,
      height: 40,
      createdAt: 2,
    };
    const selection: InkSelection = {
      strokes: [{
        id: 'ink-1',
        targetId: 'board:linalg',
        layerId: 'tool:gel',
        points: [{ x: 10, y: 140, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 }, { x: 90, y: 140, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 10 }],
        brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 3, opacity: 1, smoothing: 0 },
        bbox: { minX: 10, minY: 138, maxX: 90, maxY: 142 },
        cluster_id: null,
        dirty: false,
        createdAt: 3,
        updatedAt: 3,
      }],
      notes: [],
      images: [image],
      clips: [clip],
      pageFrames: [],
    };

    const options = { layers: createDefaultLayers(), darkPaper: false, includePaperBackground: true, padding: 10 };
    const png = await renderSelectionCopyPng(selection, options);
    const raster = await rasterize(png);
    // Clip sits at (10, 10) inside selection min=(10, 10) with padding=10 and scale=2 -> pixel (50, 70) is inside the blue clip body
    const clipPixel = raster.pixel(50, 70);
    expect(clipPixel[2]).toBeGreaterThan(180); // Strong blue channel from #2563EB
    expect(clipPixel[0]).toBeLessThan(90);
    expect((globalThis as unknown as { __drawnTexts?: string[] }).__drawnTexts).toContain('P.35');

    // CanvasImage sits at y=80 -> translated to y=80 inside output (scale=2) -> pixel (60, 190) is inside the green image
    const imagePixel = raster.pixel(60, 190);
    expect(imagePixel[1]).toBeGreaterThan(130); // Strong green channel from #16A34A
    expect(imagePixel[0]).toBeLessThan(80);

    // Region copy must also render the blob-backed PDF clip cleanly
    const regionPng = await renderRegionCopyPng({ minX: 0, minY: 0, maxX: 120, maxY: 70 }, selection, {
      layers: createDefaultLayers(), darkPaper: false, includePaperBackground: true, padding: 0,
    });
    const regionRaster = await rasterize(regionPng);
    const regionClipPixel = regionRaster.pixel(50, 70);
    expect(regionClipPixel[2]).toBeGreaterThan(180);
  });

  it('accepts blob-backed clips and images in validateSelection and copySelection -> readClipboard round-trip', async () => {
    const clipMeta = await extractInlineImageToBlob(solidPngDataUrl('#2563EB', 40, 20));
    const imgMeta = await extractInlineImageToBlob(solidPngDataUrl('#DC2626', 40, 20));

    const selection: InkSelection = {
      strokes: [],
      notes: [],
      images: [{
        id: 'blob-img', targetId: 'board:linalg', layerId: 'tool:images',
        imageDataUrl: '', ...imgMeta, x: 0, y: 0, width: 40, height: 20, createdAt: 1,
      }],
      clips: [{
        id: 'blob-clip', targetId: 'board:linalg', layerId: 'tool:images',
        sourceDocId: 'pdf-1', sourcePage: 31, sourceRect: { minX: 0, minY: 0, maxX: 40, maxY: 20 },
        imageDataUrl: '', ...clipMeta, x: 50, y: 0, width: 40, height: 20, createdAt: 2,
      }],
      pageFrames: [],
    };

    const validated = validateSelection(selection);
    expect(validated).not.toBeNull();
    expect(validated!.clips).toHaveLength(1);
    expect(validated!.images).toHaveLength(1);

    let writtenItems: TestClipboardItem[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        write: vi.fn(async (items: TestClipboardItem[]) => { writtenItems = items; }),
        read: vi.fn(async () => writtenItems.map((item) => ({
          types: Object.keys(item.formats),
          getType: async (type: string) => item.formats[type],
        }))),
      },
    });

    const ok = await copySelection(selection, { layers: createDefaultLayers() });
    expect(ok).toBe(true);
    const pasted = await readClipboard(null);
    expect(pasted?.kind).toBe('inkos');
    if (pasted?.kind === 'inkos') {
      expect(pasted.selection.clips).toEqual(selection.clips);
      expect(pasted.selection.images).toEqual(selection.images);
    }
  });
});
