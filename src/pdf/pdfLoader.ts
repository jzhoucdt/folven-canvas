import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { RANGE_CHUNK_SIZE } from '../sync/transferConstants';
import { LocalPdfResources } from './pdfResources';
import { resolvePdfWasmUrl, supportsPdfWasm } from './pdfWasmSupport';

function ensureClassicWorkerPorts(): boolean {
  if (typeof Worker === 'undefined') return false;
  if (!GlobalWorkerOptions.workerPort) {
    try {
      GlobalWorkerOptions.workerPort = new Worker(new URL('./pdfjs.worker.ts', import.meta.url));
    } catch {
      // Fall back to PDF.js fake worker if classic worker construction fails.
    }
  }
  if (typeof OffscreenCanvas === 'undefined') return false;
  if (!GlobalWorkerOptions.rendererPorts?.length) {
    try {
      GlobalWorkerOptions.rendererPorts = [
        new Worker(new URL('./pdfjsRenderer.worker.ts', import.meta.url)),
      ];
    } catch {
      return false;
    }
  }
  return Boolean(GlobalWorkerOptions.rendererPorts?.length);
}

export function loadPdf(source: Uint8Array | PDFDataRangeTransport, password?: string) {
  const hasRendererPort = ensureClassicWorkerPorts();
  const input = source instanceof PDFDataRangeTransport
    ? { range: source, rangeChunkSize: RANGE_CHUNK_SIZE, disableAutoFetch: true, disableStream: true }
    : { data: source };
  return getDocument({
    ...input,
    ...(password !== undefined ? { password } : {}),
    BinaryDataFactory: LocalPdfResources,
    enableHWA: true,
    useWasm: supportsPdfWasm(),
    wasmUrl: resolvePdfWasmUrl(),
    disableWorkerRendering: typeof OffscreenCanvas === 'undefined' || !hasRendererPort,
  });
}
