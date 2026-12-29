import type { PDFPageProxy } from 'pdfjs-dist';
import { canvasMemoryGovernor } from '../runtime/canvasMemoryGovernor';
import type { PdfiumRequest } from './pdfium.worker';

type DrawParams = Parameters<PDFPageProxy['render']>[0];
const PDFIUM_WASM_ESTIMATED_BYTES = 48 * 1024 * 1024;
let worker: Worker | undefined;
let loaded: Blob | undefined;
let loadedBytes = 0;
let inFlight = 0;
let sequence = 0;
let sourceId = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
let queue = Promise.resolve();

function terminateWorker(target: Worker) {
  target.terminate();
  if (worker === target) {
    clearTimeout(idle);
    idle = undefined;
    worker = undefined;
    loaded = undefined;
    loadedBytes = 0;
  }
}

function scheduleIdleClose(target: Worker, blob: Blob) {
  if (worker !== target || loaded !== blob) return;
  clearTimeout(idle);
  idle = setTimeout(() => closePdfium(blob), 30_000);
}

export function closePdfium(blob: Blob) {
  if (loaded !== blob) return;
  clearTimeout(idle);
  idle = undefined;
  worker?.postMessage({ close: true });
  worker = undefined;
  loaded = undefined;
  loadedBytes = 0;
}

function closeIdlePdfium(): number {
  if (!worker || inFlight > 0) return 0;
  const freed = PDFIUM_WASM_ESTIMATED_BYTES + loadedBytes;
  clearTimeout(idle);
  idle = undefined;
  worker.postMessage({ close: true });
  worker = undefined;
  loaded = undefined;
  loadedBytes = 0;
  return freed;
}

canvasMemoryGovernor.register({
  id: 'pdfium-worker',
  tier: 2,
  getBytes: () => (worker ? PDFIUM_WASM_ESTIMATED_BYTES + loadedBytes : 0),
  evict: () => closeIdlePdfium(),
});

function deviceMatrix({ transform, viewport }: DrawParams): number[] {
  if (!transform) return viewport.transform;
  const [xx, yx, xy, yy, dx, dy] = transform;
  const [scaleX, skewY, skewX, scaleY, left, top] = viewport.transform;
  return [xx * scaleX + xy * skewY, yx * scaleX + yy * skewY,
    xx * skewX + xy * scaleY, yx * skewX + yy * scaleY,
    xx * left + xy * top + dx, yx * left + yy * top + dy];
}

async function draw(blob: Blob, page: PDFPageProxy, params: DrawParams, signal: AbortSignal) {
  signal.throwIfAborted();
  const canvas = params.canvas;
  const context = canvas?.getContext('2d');
  if (!canvas || !context) throw new Error('Missing raster canvas');
  clearTimeout(idle);
  idle = undefined;
  const target = worker ?? new Worker(new URL('./pdfium.worker.ts', import.meta.url), { type: 'module' });
  worker = target;
  const alreadyLoaded = loaded === blob;
  const requestSourceId = alreadyLoaded ? sourceId : ++sourceId;
  const request: PdfiumRequest = {
    id: ++sequence, pageIndex: page.pageNumber - 1, view: page.view, rotation: page.rotate,
    width: canvas.width, height: canvas.height, matrix: deviceMatrix(params),
    sourceId: requestSourceId, blob: alreadyLoaded ? undefined : blob,
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  let settled = false;
  let aborted = false;
  inFlight++;
  const cleanup = () => {
    settled = true;
    clearTimeout(timeout);
    timeout = undefined;
    if (cancel) signal.removeEventListener('abort', cancel);
    target.onmessage = null;
    target.onerror = null;
    target.onmessageerror = null;
  };
  try {
    const pixels = await new Promise<ArrayBuffer>((resolve, reject) => {
      cancel = () => {
        if (settled) return;
        aborted = true;
        cleanup();
        if (worker === target) target.postMessage({ cancel: request.id });
        reject(signal.reason);
      };
      const failWorker = (message: string) => {
        if (settled) return;
        cleanup();
        reject(new Error(message));
      };
      signal.addEventListener('abort', cancel, { once: true });
      timeout = setTimeout(() => failWorker('PDFium timeout'), 10_000);
      target.onerror = () => failWorker('PDFium worker failed');
      target.onmessageerror = () => failWorker('PDFium worker failed');
      target.onmessage = ({ data }) => {
        if (settled || data?.id !== request.id) return;
        if (data.error || data.pixels?.byteLength !== request.width * request.height * 4) {
          failWorker(data.error || 'Invalid PDFium raster');
        } else {
          cleanup();
          resolve(data.pixels);
        }
      };
      target.postMessage(request);
      loaded = blob;
      loadedBytes = blob.size;
    });
    if (signal.aborted) {
      aborted = true;
      signal.throwIfAborted();
    }
    context.putImageData(new ImageData(new Uint8ClampedArray(pixels), request.width, request.height), 0, 0);
  } catch (error) {
    if (!aborted) {
      terminateWorker(target);
    }
    throw error;
  } finally {
    inFlight--;
    cleanup();
    scheduleIdleClose(target, blob);
  }
}

export function renderPdfium(blob: Blob, page: PDFPageProxy, params: DrawParams, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const run = queue.then(() => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) return;
      return draw(blob, page, params, signal);
    });
    queue = run.catch(() => undefined);
    run.then(resolve, reject);
  });
}
