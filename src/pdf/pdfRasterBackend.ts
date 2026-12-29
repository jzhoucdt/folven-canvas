import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { renderPdfPage } from './pdfPageLifetime';
import { pageHasType1Shading } from './pdfShadingProbe';

export const MAX_PDFIUM_BYTES = 32 * 1024 * 1024;
type Backend = 'pdfjs' | 'pdfium';
export type RasterBackend = Backend | 'pending';

export interface LazyRasterSource {
  readonly size: number;
  getBlob: (pdf: PDFDocumentProxy) => Blob | Promise<Blob>;
}

export type RasterSourceInput = Blob | Uint8Array | LazyRasterSource;

interface RasterSource {
  blob?: Blob;
  blobPromise?: Promise<Blob>;
  getBlob: (pdf: PDFDocumentProxy) => Blob | Promise<Blob>;
  controller: AbortController;
  pages: Map<number, Backend>;
  close?: () => void;
}

const sources = new WeakMap<PDFDocumentProxy, RasterSource>();

function bytesToBlob(bytes: Uint8Array): Blob {
  return new Blob([new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)]);
}

function lazyBlobFromBytes(bytes: Uint8Array): (pdf: PDFDocumentProxy) => Promise<Blob> {
  return async (pdf) => {
    const raw = bytes.byteLength > 0 ? bytes : await pdf.getData();
    return bytesToBlob(raw);
  };
}

export function prepareRasterSource(bytes: Uint8Array, original?: Blob): LazyRasterSource | undefined {
  const size = original?.size ?? bytes.byteLength;
  if (size > MAX_PDFIUM_BYTES) {
    console.debug('[PDF] Over 32 MiB; using PDF.js only.');
    return;
  }
  if (original) {
    return { size, getBlob: () => original };
  }
  return { size, getBlob: lazyBlobFromBytes(bytes) };
}

export function registerPdfRasterSource(pdf: PDFDocumentProxy, input: RasterSourceInput) {
  let size: number;
  let blob: Blob | undefined;
  let getBlob: (doc: PDFDocumentProxy) => Blob | Promise<Blob>;

  if (input instanceof Blob) {
    size = input.size;
    blob = input;
    getBlob = () => input;
  } else if (input instanceof Uint8Array) {
    size = input.byteLength;
    getBlob = lazyBlobFromBytes(input);
  } else {
    size = input.size;
    getBlob = input.getBlob;
  }

  if (size > MAX_PDFIUM_BYTES) {
    console.debug('[PDF] Over 32 MiB; using PDF.js only.');
    return;
  }

  const source: RasterSource = {
    blob,
    getBlob,
    controller: new AbortController(),
    pages: new Map(),
  };
  sources.set(pdf, source);
  return () => {
    if (sources.get(pdf) !== source) return;
    sources.delete(pdf);
    source.controller.abort();
    source.close?.();
  };
}

export function rasterBackend(pdf: PDFDocumentProxy, pageNumber: number): RasterBackend {
  const source = sources.get(pdf);
  return source ? source.pages.get(pageNumber) ?? 'pending' : 'pdfjs';
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function resolveSourceBlob(source: RasterSource, pdf: PDFDocumentProxy): Promise<Blob> {
  if (source.blob) return source.blob;
  if (!source.blobPromise) {
    source.blobPromise = Promise.resolve(source.getBlob(pdf)).then(
      (blob) => {
        source.blob = blob;
        return blob;
      },
      (error) => {
        source.blobPromise = undefined;
        throw error;
      },
    );
  }
  return source.blobPromise;
}

export async function drawWithFallback(
  page: PDFPageProxy,
  params: Parameters<PDFPageProxy['render']>[0],
  signal: AbortSignal,
  pdf: PDFDocumentProxy,
): Promise<Backend> {
  signal.throwIfAborted();
  const source = sources.get(pdf);
  const pageNumber = page.pageNumber;
  if (source && source.pages.get(pageNumber) !== 'pdfjs') {
    const active = AbortSignal.any([signal, source.controller.signal]);
    try {
      let cached = source.pages.get(pageNumber);
      if (!cached) {
        const hit = await raceAbort(pageHasType1Shading(page), active);
        active.throwIfAborted();
        if (!hit) {
          source.pages.set(pageNumber, 'pdfjs');
          cached = 'pdfjs';
        }
      }
      if (cached !== 'pdfjs') {
        const blob = await raceAbort(resolveSourceBlob(source, pdf), active);
        active.throwIfAborted();
        const { renderPdfium, closePdfium } = await import('./pdfiumRenderer');
        active.throwIfAborted();
        source.close = () => closePdfium(blob);
        await renderPdfium(blob, page, params, active);
        active.throwIfAborted();
        source.pages.set(pageNumber, 'pdfium');
        return 'pdfium';
      }
    } catch (error) {
      active.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      source.pages.set(pageNumber, 'pdfjs');
    }
  }
  await renderPdfPage(page, params, signal);
  return 'pdfjs';
}
