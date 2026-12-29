import type { PDFPageProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PdfiumRequest, PdfiumWorkerMessage } from '../pdfium.worker';

class FakeImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  readonly posted: PdfiumWorkerMessage[] = [];
  terminated = 0;

  constructor(_url: URL, _options?: WorkerOptions) {
    FakeWorker.instances.push(this);
  }

  postMessage(message: PdfiumWorkerMessage) {
    this.posted.push(message);
  }

  terminate() {
    this.terminated += 1;
  }

  emitMessage(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitError() {
    this.onerror?.(new Event('error'));
  }

  emitMessageError() {
    this.onmessageerror?.({} as MessageEvent);
  }
}

function makePage(pageNumber = 1): PDFPageProxy {
  return {
    pageNumber,
    view: [0, 0, 100, 100],
    rotate: 0,
  } as unknown as PDFPageProxy;
}

function makeCanvas(width = 4, height = 4) {
  const putImageData = vi.fn();
  const canvas = {
    width,
    height,
    getContext: () => ({ putImageData }),
  } as unknown as HTMLCanvasElement;
  const params = {
    canvas,
    viewport: { transform: [1, 0, 0, -1, 0, height] },
  } as Parameters<PDFPageProxy['render']>[0];
  return { params, putImageData };
}

function makePixels(width = 4, height = 4, fill = 255) {
  const bytes = new Uint8Array(width * height * 4);
  bytes.fill(fill);
  return bytes.buffer;
}

function renderRequests(worker: FakeWorker): PdfiumRequest[] {
  return worker.posted.filter((msg): msg is PdfiumRequest => 'id' in msg);
}

describe('pdfiumRenderer cooperative cancellation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('ImageData', FakeImageData);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('preserves a single warm worker and transfers the PDF blob once across five aborts followed by a completed render', async () => {
    const { renderPdfium, closePdfium } = await import('../pdfiumRenderer');
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])]);
    const { params, putImageData } = makeCanvas();

    for (let i = 0; i < 5; i++) {
      const controller = new AbortController();
      const pending = renderPdfium(blob, makePage(i + 1), params, controller.signal);
      await Promise.resolve();
      controller.abort();
      await expect(pending).rejects.toThrow();
    }

    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0];
    expect(worker.terminated).toBe(0);
    expect(putImageData).not.toHaveBeenCalled();

    const finalController = new AbortController();
    const finalRender = renderPdfium(blob, makePage(6), params, finalController.signal);
    await Promise.resolve();

    const requests = renderRequests(worker);
    expect(requests).toHaveLength(6);
    expect(requests.filter((r) => r.blob !== undefined)).toHaveLength(1);
    expect(requests[0].blob).toBe(blob);
    expect(new Set(requests.map((r) => r.sourceId)).size).toBe(1);

    const cancels = worker.posted.filter((m): m is { cancel: number } => 'cancel' in m);
    expect(cancels.map((c) => c.cancel)).toEqual(requests.slice(0, 5).map((r) => r.id));

    worker.emitMessage({ id: requests[5].id, pixels: makePixels() });
    await finalRender;

    expect(FakeWorker.instances).toHaveLength(1);
    expect(worker.terminated).toBe(0);
    expect(putImageData).toHaveBeenCalledTimes(1);

    closePdfium(blob);
  });

  it('skips pre-aborted and queued-then-aborted requests without calling postMessage', async () => {
    const { renderPdfium, closePdfium } = await import('../pdfiumRenderer');
    const blob = new Blob([new Uint8Array([5, 6, 7])]);
    const { params, putImageData } = makeCanvas();

    // Pre-aborted before any worker exists
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(renderPdfium(blob, makePage(1), params, preAborted.signal)).rejects.toThrow();
    expect(FakeWorker.instances).toHaveLength(0);

    // First request is in-flight; second is queued and aborted while waiting
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    const p1 = renderPdfium(blob, makePage(1), params, c1.signal);
    const p2 = renderPdfium(blob, makePage(2), params, c2.signal);
    const p3 = renderPdfium(blob, makePage(3), params, c3.signal);

    await Promise.resolve();
    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0];
    expect(renderRequests(worker)).toHaveLength(1);

    // Abort p2 while queued — rejects immediately without waiting for p1
    c2.abort();
    await expect(p2).rejects.toThrow();

    // Complete p1, then p3 runs directly without p2 ever being posted
    const [req1] = renderRequests(worker);
    worker.emitMessage({ id: req1.id, pixels: makePixels() });
    await p1;

    for (let i = 0; i < 4; i++) await Promise.resolve();
    const postedRequests = renderRequests(worker);
    expect(postedRequests).toHaveLength(2);
    expect(postedRequests.map((r) => r.pageIndex)).toEqual([0, 2]);

    worker.emitMessage({ id: postedRequests[1].id, pixels: makePixels() });
    await p3;

    expect(putImageData).toHaveBeenCalledTimes(2);
    expect(worker.terminated).toBe(0);
    closePdfium(blob);
  });

  it('ignores late responses whose id does not match the active request', async () => {
    const { renderPdfium, closePdfium } = await import('../pdfiumRenderer');
    const blob = new Blob([new Uint8Array([1, 2])]);
    const { params, putImageData } = makeCanvas();

    const c1 = new AbortController();
    const p1 = renderPdfium(blob, makePage(1), params, c1.signal);
    await Promise.resolve();
    c1.abort();
    await expect(p1).rejects.toThrow();

    const c2 = new AbortController();
    const p2 = renderPdfium(blob, makePage(2), params, c2.signal);
    await Promise.resolve();

    const worker = FakeWorker.instances[0];
    const [req1, req2] = renderRequests(worker);

    // Late response for req1 arrives while req2 is active
    worker.emitMessage({ id: req1.id, pixels: makePixels(4, 4, 11) });
    await Promise.resolve();
    expect(putImageData).not.toHaveBeenCalled();

    // Matching response for req2 completes the render
    worker.emitMessage({ id: req2.id, pixels: makePixels(4, 4, 22) });
    await p2;

    expect(putImageData).toHaveBeenCalledTimes(1);
    const drawn = putImageData.mock.calls[0][0] as FakeImageData;
    expect(drawn.data[0]).toBe(22);

    closePdfium(blob);
  });

  it('resets the 30-second idle close timer after aborted activity and supports explicit closePdfium', async () => {
    const { renderPdfium, closePdfium } = await import('../pdfiumRenderer');
    const blob = new Blob([new Uint8Array([9, 8, 7])]);
    const otherBlob = new Blob([new Uint8Array([1])]);
    const { params } = makeCanvas();

    const c1 = new AbortController();
    const p1 = renderPdfium(blob, makePage(1), params, c1.signal);
    await Promise.resolve();
    const worker = FakeWorker.instances[0];
    worker.emitMessage({ id: renderRequests(worker)[0].id, pixels: makePixels() });
    await p1;

    // 20s pass, then an aborted render occurs — idle timer must reset to +30s
    await vi.advanceTimersByTimeAsync(20_000);
    const c2 = new AbortController();
    const p2 = renderPdfium(blob, makePage(2), params, c2.signal);
    await Promise.resolve();
    c2.abort();
    await expect(p2).rejects.toThrow();

    // Closing a different blob is a no-op
    closePdfium(otherBlob);

    // At +20s after the abort (40s after p1), worker is still alive
    await vi.advanceTimersByTimeAsync(20_000);
    expect(worker.posted.some((m) => 'close' in m)).toBe(false);

    // At +30s after the abort, idle timer fires and closes the worker
    await vi.advanceTimersByTimeAsync(10_000);
    expect(worker.posted.at(-1)).toEqual({ close: true });

    // Next render spawns a fresh worker and explicit closePdfium closes it
    const c3 = new AbortController();
    const p3 = renderPdfium(blob, makePage(1), params, c3.signal);
    await Promise.resolve();
    expect(FakeWorker.instances).toHaveLength(2);
    const worker2 = FakeWorker.instances[1];
    worker2.emitMessage({ id: renderRequests(worker2)[0].id, pixels: makePixels() });
    await p3;

    closePdfium(blob);
    expect(worker2.posted.at(-1)).toEqual({ close: true });
  });

  it('terminates worker and recovers on a fresh worker after onerror, onmessageerror, and 10s timeout', async () => {
    const { renderPdfium, closePdfium } = await import('../pdfiumRenderer');
    const blob = new Blob([new Uint8Array([4, 5, 6])]);
    const { params } = makeCanvas();

    // 1. onerror
    const p1 = renderPdfium(blob, makePage(1), params, new AbortController().signal);
    await Promise.resolve();
    const w1 = FakeWorker.instances[0];
    w1.emitError();
    await expect(p1).rejects.toThrow('PDFium worker failed');
    expect(w1.terminated).toBe(1);

    // 2. onmessageerror
    const p2 = renderPdfium(blob, makePage(1), params, new AbortController().signal);
    await Promise.resolve();
    expect(FakeWorker.instances).toHaveLength(2);
    const w2 = FakeWorker.instances[1];
    expect(renderRequests(w2)[0].blob).toBe(blob);
    w2.emitMessageError();
    await expect(p2).rejects.toThrow('PDFium worker failed');
    expect(w2.terminated).toBe(1);

    // 3. 10-second timeout
    const p3 = renderPdfium(blob, makePage(1), params, new AbortController().signal);
    await Promise.resolve();
    expect(FakeWorker.instances).toHaveLength(3);
    const w3 = FakeWorker.instances[2];
    const timeoutCheck = expect(p3).rejects.toThrow('PDFium timeout');
    await vi.advanceTimersByTimeAsync(10_000);
    await timeoutCheck;
    expect(w3.terminated).toBe(1);

    // 4. Recovers cleanly on a fresh worker
    const p4 = renderPdfium(blob, makePage(1), params, new AbortController().signal);
    await Promise.resolve();
    expect(FakeWorker.instances).toHaveLength(4);
    const w4 = FakeWorker.instances[3];
    expect(renderRequests(w4)[0].blob).toBe(blob);
    w4.emitMessage({ id: renderRequests(w4)[0].id, pixels: makePixels() });
    await p4;
    expect(w4.terminated).toBe(0);

    closePdfium(blob);
  });
});

describe('pdfium.worker serialized execution and cancel handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('serializes initialize/openDocument across aborts, skips cancelled renders, and closes cleanly', async () => {
    let resolveWasm!: (value: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      resolveWasm = resolve;
    }));
    vi.stubGlobal('fetch', fetchMock);

    const heap = new Uint8Array(4096);
    const renderCalls = vi.fn();
    const closeDocCalls = vi.fn();
    const destroyLibCalls = vi.fn();
    const loadDocCalls = vi.fn(() => 101);
    const freeCalls = vi.fn();
    let nextAlloc = 64;

    const fakePdfium = {
      PDFiumExt_Init: vi.fn(),
      FPDF_DestroyLibrary: destroyLibCalls,
      FPDF_LoadMemDocument: loadDocCalls,
      FPDF_CloseDocument: closeDocCalls,
      FPDF_GetLastError: vi.fn(() => 0),
      FPDF_GetPageCount: vi.fn(() => 10),
      FPDF_LoadPage: vi.fn(() => 201),
      FPDF_ClosePage: vi.fn(),
      FPDFPage_GetAnnotCount: vi.fn(() => 0),
      FPDFPage_GetRotation: vi.fn(() => 0),
      FPDF_GetPageBoundingBox: vi.fn((_page: number, clipPtr: number) => {
        new Float32Array(heap.buffer, clipPtr, 4).set([0, 100, 100, 0]);
        return 1;
      }),
      FPDFBitmap_Create: vi.fn(() => 301),
      FPDFBitmap_GetStride: vi.fn((_bitmap: number) => 16),
      FPDFBitmap_FillRect: vi.fn(() => 1),
      FPDF_RenderPageBitmapWithMatrix: renderCalls,
      FPDFBitmap_GetBuffer: vi.fn(() => 512),
      FPDFBitmap_Destroy: vi.fn(),
      pdfium: {
        HEAPU8: heap,
        wasmExports: {
          malloc: vi.fn((size: number) => {
            const ptr = nextAlloc;
            nextAlloc += Math.ceil(size / 16) * 16;
            return ptr;
          }),
          free: freeCalls,
        },
      },
    };

    const initMock = vi.fn(async () => fakePdfium);
    vi.doMock('@embedpdf/pdfium', () => ({ init: initMock }));
    vi.doMock('@embedpdf/pdfium/pdfium.wasm?url&no-inline', () => ({ default: 'https://example.test/pdfium.wasm' }));

    const posted: unknown[] = [];
    const closeScope = vi.fn();
    const fakeScope = {
      onmessage: null as ((event: MessageEvent<PdfiumWorkerMessage>) => void) | null,
      postMessage: vi.fn((data: unknown) => {
        posted.push(data);
      }),
      close: closeScope,
    };
    vi.stubGlobal('self', fakeScope);

    await import('../pdfium.worker');
    expect(fakeScope.onmessage).toBeTypeOf('function');

    const blob = new Blob([new Uint8Array([37, 80, 68, 70])]);
    const baseRequest = {
      sourceId: 1,
      width: 4,
      height: 4,
      matrix: [1, 0, 0, -1, 0, 4],
      view: [0, 0, 100, 100],
      rotation: 0,
    };

    // Req 1 arrives with blob and starts async initialize()
    fakeScope.onmessage!({ data: { ...baseRequest, id: 1, pageIndex: 0, blob } } as MessageEvent<PdfiumWorkerMessage>);
    await Promise.resolve();
    // Req 1 is cancelled while initialize() is still awaiting fetch
    fakeScope.onmessage!({ data: { cancel: 1 } } as MessageEvent<PdfiumWorkerMessage>);
    // Req 2 arrives (queued, then also cancelled before running)
    fakeScope.onmessage!({ data: { ...baseRequest, id: 2, pageIndex: 1 } } as MessageEvent<PdfiumWorkerMessage>);
    fakeScope.onmessage!({ data: { cancel: 2 } } as MessageEvent<PdfiumWorkerMessage>);
    // Req 3 arrives without blob (relying on req 1 having opened sourceId 1)
    fakeScope.onmessage!({ data: { ...baseRequest, id: 3, pageIndex: 2 } } as MessageEvent<PdfiumWorkerMessage>);

    // Resolve WASM fetch so serialized queue drains
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveWasm({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(8),
    } as Response);

    // Wait for microtask chain to finish
    await vi.waitFor(() => {
      expect(posted).toHaveLength(1);
    });

    // Only one WASM fetch/init and one document load — no overlapping WASM loads
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(initMock).toHaveBeenCalledTimes(1);
    expect(loadDocCalls).toHaveBeenCalledTimes(1);
    // Synchronous render was skipped for cancelled req 1 and req 2, executed only for req 3
    expect(renderCalls).toHaveBeenCalledTimes(1);
    expect((posted[0] as { id: number; pixels: ArrayBuffer }).id).toBe(3);
    expect((posted[0] as { id: number; pixels: ArrayBuffer }).pixels.byteLength).toBe(64);

    // Close message cleans up document, library, and closes worker scope
    fakeScope.onmessage!({ data: { close: true } } as MessageEvent<PdfiumWorkerMessage>);
    await vi.waitFor(() => {
      expect(closeScope).toHaveBeenCalledTimes(1);
    });
    expect(closeDocCalls).toHaveBeenCalledWith(101);
    expect(destroyLibCalls).toHaveBeenCalledTimes(1);
    expect(freeCalls).toHaveBeenCalled();
  });
});
