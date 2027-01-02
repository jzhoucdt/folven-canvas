import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { BBox } from '../types/ink';
import { retainPdfPage } from './pdfPageLifetime';
import { drawWithFallback } from './pdfRasterBackend';
import { pdfRasterPool, PdfRasterPriority } from './pdfRasterPool';
import { acquirePdfActivityLock } from './pdfTabHibernation';

const documentIds = new WeakMap<PDFDocumentProxy, string>();

export function registerPdfClipCaptureDocument(pdf: PDFDocumentProxy, docId: string) {
  documentIds.set(pdf, docId);
}

export function computeClipCaptureScale(width: number, height: number, dpr: number): number {
  const target = Math.min(4, Math.max(3.5, Math.ceil((dpr || 1) * 2.5)));
  return Math.min(target, 2800 / Math.max(1, width), 2800 / Math.max(1, height));
}

export function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

export async function capturePdfRegionToDataUrl(pdf: PDFDocumentProxy, page: PDFPageProxy, rect: BBox, dpr: number,
  signal: AbortSignal, getRaster?: () => HTMLCanvasElement | null): Promise<string> {
  const width = Math.max(1, rect.maxX - rect.minX);
  const height = Math.max(1, rect.maxY - rect.minY);
  const scale = computeClipCaptureScale(width, height, dpr);
  const scaledWidth = width * scale;
  const scaledHeight = height * scale;
  const pixelWidth = Math.min(2800, Math.ceil(scaledWidth));
  const pixelHeight = Math.min(2800, Math.ceil(scaledHeight));
  const releasePage = retainPdfPage(page);
  const docId = documentIds.get(pdf);
  const releaseActivity = docId === undefined ? undefined : acquirePdfActivityLock(docId, 'clip-capture');
  try {
    signal.throwIfAborted();
    return await pdfRasterPool.schedule({
      pixels: pixelWidth * pixelHeight,
      priority: getRaster ? PdfRasterPriority.Clip : PdfRasterPriority.Background,
      signal,
      run: async (renderSignal) => {
        const output = document.createElement('canvas');
        output.width = pixelWidth;
        output.height = pixelHeight;
        try {
          const ctx = output.getContext('2d');
          if (ctx && typeof ctx.fillRect === 'function') {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, pixelWidth, pixelHeight);
          }
          const raster = getRaster?.();
          const pageSize = raster && page.getViewport({ scale: 1 });
          const scaleX = raster && pageSize ? raster.width / pageSize.width : 0;
          const scaleY = raster && pageSize ? raster.height / pageSize.height : 0;
          if (raster && Math.min(scaleX, scaleY) >= scale * 0.98) {
            ctx?.drawImage(raster,
              rect.minX * scaleX, rect.minY * scaleY, width * scaleX, height * scaleY,
              0, 0, pixelWidth, pixelHeight);
          } else {
            const params: Parameters<PDFPageProxy['render']>[0] = {
              canvas: output,
              viewport: page.getViewport({ scale, offsetX: -rect.minX * scale, offsetY: -rect.minY * scale }),
            };
            if (pixelWidth !== scaledWidth || pixelHeight !== scaledHeight) {
              params.transform = [pixelWidth / scaledWidth, 0, 0, pixelHeight / scaledHeight, 0, 0];
            }
            await drawWithFallback(page, params, renderSignal, pdf);
          }
          renderSignal.throwIfAborted();
          return output.toDataURL('image/png');
        } finally {
          releaseCanvas(output);
        }
      },
    }).promise;
  } finally {
    try {
      releasePage();
    } finally {
      releaseActivity?.();
    }
  }
}
