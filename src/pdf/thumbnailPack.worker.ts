import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { sha256Bytes } from '../utils/folderDropImport';
import { LocalPdfResources } from './pdfResources';
import { resolvePdfWasmUrl, supportsPdfWasm } from './pdfWasmSupport';
import { encodeThumbnailPack, THUMBNAIL_BATCH_SIZE } from './thumbnailPackFormat';

const width = 320;
const height = 440;

type WorkerRequest = Blob | { type: 'start'; source: Blob; paceBatches?: boolean } |
  { type: 'pause' } | { type: 'resume' } | { type: 'continue' };

let paused = false;
let resume: (() => void) | undefined;
let continueBatch: (() => void) | undefined;

async function waitUntilResumed() {
  while (paused) await new Promise<void>((resolve) => { resume = resolve; });
}

function waitForContinue() {
  return new Promise<void>((resolve) => { continueBatch = resolve; });
}

async function generate(source: Blob, paceBatches: boolean) {
  // PDF.js normally uses window.location and document.createElement on the viewer thread.
  const port = new Worker(new URL('./pdfjs.worker.ts', import.meta.url));
  GlobalWorkerOptions.workerPort = port;
  port.onerror = () => self.postMessage({ type: 'error' });
  const ownerDocument = {
    fonts: self.fonts,
    createElement: () => new OffscreenCanvas(1, 1),
  } as unknown as Document;
  const task = getDocument({
    data: new Uint8Array(await source.arrayBuffer()),
    ownerDocument,
    BinaryDataFactory: LocalPdfResources,
    useWasm: supportsPdfWasm(),
    wasmUrl: resolvePdfWasmUrl(),
  });
  try {
    const pdf = await task.promise;
    for (let start = 1; start <= pdf.numPages; start += THUMBNAIL_BATCH_SIZE) {
      const frames: Uint8Array[] = [];
      for (let index = start; index < start + THUMBNAIL_BATCH_SIZE && index <= pdf.numPages; index++) {
        if (paused) await waitUntilResumed();
        const page = await pdf.getPage(index);
        try {
          if (paused) await waitUntilResumed();
          const size = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: Math.min(width / size.width, height / size.height) });
          const canvas = new OffscreenCanvas(width, height);
          const context = canvas.getContext('2d')!;
          await page.render({ canvas: null, canvasContext: context as unknown as CanvasRenderingContext2D, viewport,
            transform: [1, 0, 0, 1, (width - viewport.width) / 2, (height - viewport.height) / 2] }).promise;
          const frame = await canvas.convertToBlob({ type: 'image/webp', quality: 0.75 });
          if (frame.type !== 'image/webp') throw new Error('WebP unavailable');
          frames.push(new Uint8Array(await frame.arrayBuffer()));
        } finally {
          page.cleanup();
        }
      }
      const bytes = encodeThumbnailPack(frames);
      const sha256 = await sha256Bytes(bytes.buffer);
      self.postMessage({ type: 'batch', sha256, blob: new Blob([bytes], { type: 'application/octet-stream' }) });
      if (paceBatches && start + THUMBNAIL_BATCH_SIZE <= pdf.numPages) await waitForContinue();
    }
  } finally {
    await task.destroy();
    port.terminate();
  }
}

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  if (data instanceof Blob || data.type === 'start') {
    const [source, paceBatches] = data instanceof Blob ? [data, false] : [data.source, data.paceBatches ?? false];
    void generate(source, paceBatches).then(() => self.postMessage({ type: 'done' }), () => self.postMessage({ type: 'error' }));
  } else if (data.type === 'pause') {
    paused = true;
  } else if (data.type === 'resume') {
    paused = false;
    resume?.();
    resume = undefined;
  } else if (data.type === 'continue') {
    continueBatch?.();
    continueBatch = undefined;
  }
};
