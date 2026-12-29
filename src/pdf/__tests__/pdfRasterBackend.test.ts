import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  drawWithFallback,
  MAX_PDFIUM_BYTES,
  prepareRasterSource,
  rasterBackend,
  registerPdfRasterSource,
} from '../pdfRasterBackend';
import { OPS_SHADING_FILL } from '../pdfShadingProbe';

const renderPdfPage = vi.fn<(...args: unknown[]) => Promise<void>>();
const renderPdfium = vi.fn<(...args: unknown[]) => Promise<void>>();
const closePdfium = vi.fn();

vi.mock('../pdfPageLifetime', () => ({
  renderPdfPage: (...args: unknown[]) => renderPdfPage(...args),
}));

vi.mock('../pdfiumRenderer', () => ({
  renderPdfium: (...args: unknown[]) => renderPdfium(...args),
  closePdfium: (...args: unknown[]) => closePdfium(...args),
}));

function fakePdf(fingerprint = 'fp-1', data?: Uint8Array) {
  return {
    fingerprints: [fingerprint],
    getData: vi.fn().mockResolvedValue(data ?? new Uint8Array([37, 80, 68, 70])),
  } as unknown as PDFDocumentProxy;
}

function fakePage(
  pageNumber = 1,
  ir: unknown = ['Mesh', 1],
  opList: { fnArray: number[]; argsArray: unknown[] } = {
    fnArray: ir ? [OPS_SHADING_FILL] : [],
    argsArray: ir ? [['pattern_1']] : [],
  },
) {
  const objs = new Map<string, unknown>(ir ? [['pattern_1', ir]] : []);
  return {
    pageNumber,
    getOperatorList: vi.fn().mockResolvedValue(opList),
    objs: {
      has: (id: string) => objs.has(id),
      get: (id: string) => objs.get(id),
    },
    commonObjs: {
      has: () => false,
      get: () => undefined,
    },
  } as unknown as PDFPageProxy;
}

function fakeParams() {
  return { canvas: {} as HTMLCanvasElement, viewport: { transform: [1, 0, 0, -1, 0, 100] } } as Parameters<PDFPageProxy['render']>[0];
}

describe('pdfRasterBackend fallback policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    renderPdfPage.mockResolvedValue(undefined);
    renderPdfium.mockResolvedValue(undefined);
  });

  it('skips PDFium and logs when source exceeds 32 MiB', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const huge = new Uint8Array(MAX_PDFIUM_BYTES + 1);
    expect(prepareRasterSource(huge)).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('32 MiB'));

    const pdf = fakePdf();
    const hugeBlob = new Blob([new Uint8Array(1)]);
    Object.defineProperty(hugeBlob, 'size', { value: MAX_PDFIUM_BYTES + 1 });
    expect(registerPdfRasterSource(pdf, hugeBlob)).toBeUndefined();
    expect(registerPdfRasterSource(pdf, huge)).toBeUndefined();
    expect(rasterBackend(pdf, 1)).toBe('pdfjs');
    debug.mockRestore();
  });

  it('uses PDFium when Type 1 shading IR is detected and caches backend per page', async () => {
    const pdf = fakePdf();
    const bytes = new Uint8Array([1, 2, 3]);
    const raster = prepareRasterSource(bytes)!;
    const getBlob = vi.spyOn(raster, 'getBlob');
    const release = registerPdfRasterSource(pdf, raster);
    const page = fakePage(8, ['Mesh', 1]);
    const controller = new AbortController();

    expect(rasterBackend(pdf, 8)).toBe('pending');
    expect(getBlob).not.toHaveBeenCalled();

    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfium');
    expect(rasterBackend(pdf, 8)).toBe('pdfium');
    expect(page.getOperatorList).toHaveBeenCalledTimes(1);
    expect(getBlob).toHaveBeenCalledTimes(1);
    expect(renderPdfium).toHaveBeenCalledTimes(1);
    expect(renderPdfPage).not.toHaveBeenCalled();

    // Second render reuses cached 'pdfium' decision and materialized Blob without re-inspecting.
    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfium');
    expect(page.getOperatorList).toHaveBeenCalledTimes(1);
    expect(getBlob).toHaveBeenCalledTimes(1);
    expect(renderPdfium).toHaveBeenCalledTimes(2);

    const materializedBlob = renderPdfium.mock.calls[0][0] as Blob;
    expect(renderPdfium.mock.calls[1][0]).toBe(materializedBlob);

    release?.();
    expect(closePdfium).toHaveBeenCalledWith(materializedBlob);
  });

  it('keeps RadialAxial shading on PDF.js without materializing a Blob and caches decision', async () => {
    const pdf = fakePdf();
    const raster = prepareRasterSource(new Uint8Array([1, 2, 3]))!;
    const getBlob = vi.spyOn(raster, 'getBlob');
    const release = registerPdfRasterSource(pdf, raster);
    const page = fakePage(1, ['RadialAxial', 'axial']);
    const controller = new AbortController();

    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfjs');
    expect(rasterBackend(pdf, 1)).toBe('pdfjs');
    expect(page.getOperatorList).toHaveBeenCalledTimes(1);
    expect(getBlob).not.toHaveBeenCalled();
    expect(renderPdfium).not.toHaveBeenCalled();
    expect(renderPdfPage).toHaveBeenCalledTimes(1);

    // Repeat render skips operator list inspection completely.
    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfjs');
    expect(page.getOperatorList).toHaveBeenCalledTimes(1);
    expect(renderPdfPage).toHaveBeenCalledTimes(2);

    release?.();
    expect(closePdfium).not.toHaveBeenCalled();
  });

  it('reuses an existing Blob when provided and falls back to pdf.getData() for detached buffers', async () => {
    const originalBlob = new Blob([new Uint8Array([9, 8, 7])]);
    const pdf1 = fakePdf('fp-blob');
    const raster1 = prepareRasterSource(new Uint8Array([9, 8, 7]), originalBlob)!;
    registerPdfRasterSource(pdf1, raster1);
    const controller = new AbortController();

    await expect(drawWithFallback(fakePage(1, ['Mesh', 1]), fakeParams(), controller.signal, pdf1)).resolves.toBe('pdfium');
    expect(renderPdfium).toHaveBeenCalledWith(originalBlob, expect.anything(), expect.anything(), expect.anything());

    // Simulate a Uint8Array whose buffer was transferred to the PDF.js worker (byteLength becomes 0).
    const transferred = new Uint8Array(0);
    const pdf2 = fakePdf('fp-detached', new Uint8Array([4, 5, 6]));
    registerPdfRasterSource(pdf2, {
      size: 3,
      getBlob: prepareRasterSource(transferred)!.getBlob,
    });
    await expect(drawWithFallback(fakePage(1, ['Mesh', 1]), fakeParams(), controller.signal, pdf2)).resolves.toBe('pdfium');
    expect(pdf2.getData).toHaveBeenCalledTimes(1);
  });

  it('falls back to PDF.js gracefully and locks the page when PDFium fails', async () => {
    renderPdfium.mockRejectedValueOnce(new Error('WASM init failed'));
    const pdf = fakePdf();
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    registerPdfRasterSource(pdf, blob);
    const page = fakePage(8, ['Mesh', 1]);
    const controller = new AbortController();

    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfjs');
    expect(rasterBackend(pdf, 8)).toBe('pdfjs');
    expect(renderPdfium).toHaveBeenCalledTimes(1);
    expect(renderPdfPage).toHaveBeenCalledTimes(1);

    // Subsequent render stays on PDF.js without retrying PDFium or re-inspecting operator list.
    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfjs');
    expect(renderPdfium).toHaveBeenCalledTimes(1);
    expect(page.getOperatorList).toHaveBeenCalledTimes(1);
    expect(renderPdfPage).toHaveBeenCalledTimes(2);
  });

  it('propagates AbortError during operator list inspection and PDFium render without falling back to PDF.js', async () => {
    const pdf = fakePdf();
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    registerPdfRasterSource(pdf, blob);

    // Abort while awaiting getOperatorList().
    const opController = new AbortController();
    const slowPage = {
      pageNumber: 3,
      getOperatorList: vi.fn(() => new Promise(() => undefined)),
    } as unknown as PDFPageProxy;
    const pendingDraw = drawWithFallback(slowPage, fakeParams(), opController.signal, pdf);
    opController.abort();
    await expect(pendingDraw).rejects.toThrow();
    expect(rasterBackend(pdf, 3)).toBe('pending');
    expect(renderPdfPage).not.toHaveBeenCalled();

    // Abort during renderPdfium().
    const controller = new AbortController();
    renderPdfium.mockImplementationOnce(async () => {
      controller.abort();
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    });

    await expect(drawWithFallback(fakePage(8, ['Mesh', 1]), fakeParams(), controller.signal, pdf)).rejects.toThrow();
    expect(renderPdfPage).not.toHaveBeenCalled();
  });
});
