import type { PDFDocumentProxy } from 'pdfjs-dist';
import { suiteConfig } from '../config/suiteConfig';
import { inkDb } from '../db/inkDb';
import { canvasMemoryGovernor } from '../runtime/canvasMemoryGovernor';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import { useInkStore } from '../store/useInkStore';
import type { InkPdfRangeTransport } from './inkPdfRangeTransport';
import type { loadPdf } from './pdfLoader';
import { prepareRasterSource, registerPdfRasterSource } from './pdfRasterBackend';

const DEFAULT_OPEN_SOURCE_ESTIMATED_BYTES = 4 * 1024 * 1024;

interface FrameSource {
  docId: string;
  sha256: string;
  workspaceId: string;
  name: string;
}

export interface FrameSourceState {
  pdf?: PDFDocumentProxy;
  error?: string;
}

type Listener = (state: FrameSourceState) => void;

interface OpenSource {
  controller: AbortController;
  state: FrameSourceState;
  listeners: Set<Listener>;
  lastUsedAt: number;
  estimatedBytes: number;
}

const openSources = new Map<string, OpenSource>();

function evictIdleOpenSources(targetReductionBytes: number, deadlineMs = Number.POSITIVE_INFINITY): number {
  if (targetReductionBytes <= 0 || openSources.size === 0) return 0;
  const idle: Array<[string, OpenSource]> = [];
  for (const entry of openSources.entries()) {
    if (entry[1].listeners.size === 0) idle.push(entry);
  }
  idle.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
  let freed = 0;
  for (const [key, source] of idle) {
    if (freed >= targetReductionBytes || performance.now() >= deadlineMs) break;
    if (source.listeners.size !== 0 || openSources.get(key) !== source) continue;
    openSources.delete(key);
    source.controller.abort();
    freed += source.estimatedBytes;
  }
  return freed;
}

canvasMemoryGovernor.register({
  id: 'pdf-open-sources',
  tier: 1,
  getBytes: () => {
    let total = 0;
    for (const source of openSources.values()) total += source.estimatedBytes;
    return total;
  },
  idleTrim: {
    targetBytes: 0,
    evictToBytes: (_targetBytes, deadlineMs) => evictIdleOpenSources(Number.POSITIVE_INFINITY, deadlineMs),
  },
  evict: (targetReductionBytes, _pressure, deadlineMs) =>
    evictIdleOpenSources(targetReductionBytes, deadlineMs),
});

async function openSource(
  options: FrameSource,
  signal: AbortSignal,
  update: Listener,
  onBytes?: (bytes: number) => void,
) {
  let task: ReturnType<typeof loadPdf> | undefined;
  let range: InkPdfRangeTransport | undefined;
  let releaseRaster: (() => void) | undefined;
  const destroyTask = () => {
    releaseRaster?.();
    releaseRaster = undefined;
    const previous = task;
    task = undefined;
    return previous?.destroy().catch(() => undefined);
  };
  const dispose = () => {
    range?.abort();
    void destroyTask();
  };
  signal.addEventListener('abort', dispose, { once: true });

  async function open(input: Parameters<typeof loadPdf>[0], original?: Blob) {
    const { loadPdf } = await import('./pdfLoader');
    signal.throwIfAborted();
    if (input instanceof Uint8Array) {
      onBytes?.(Math.max(DEFAULT_OPEN_SOURCE_ESTIMATED_BYTES, input.byteLength * 2));
    }
    const raster = input instanceof Uint8Array ? prepareRasterSource(input, original) : undefined;
    task = loadPdf(input);
    const pdf = await task.promise;
    signal.throwIfAborted();
    if (raster) releaseRaster = registerPdfRasterSource(pdf, raster);
    return pdf;
  }

  try {
    const blob = (await inkDb.blobs.get(options.sha256))?.blob;
    signal.throwIfAborted();
    if (blob) {
      update({ pdf: await open(new Uint8Array(await blob.arrayBuffer()), blob) });
      return;
    }

    const room = useCollabStore.getState();
    const shareHeaders = room.workspaceId === options.workspaceId ? getGuestShareAuthHeaders() : null;
    const settings = useInkStore.getState().workspaceSettings;
    if (!shareHeaders && (!settings.syncEnabled || !settings.serverUrl.trim() || (suiteConfig.cloud?.enabled && !settings.authToken))) {
      update({ error: '找不到 PDF 源文件' });
      return;
    }
    const sync = shareHeaders ? { serverUrl: room.serverUrl, shareHeaders }
      : { serverUrl: settings.serverUrl, authToken: settings.authToken, accountId: settings.accountId };
    const { openPdfSourceWithWaterfall } = await import('../sync/pdfBlobSource');
    signal.throwIfAborted();
    const source = await openPdfSourceWithWaterfall(sync, { ...options, signal });
    if (source.mode === 'bytes') {
      update({ pdf: await open(source.bytes) });
      return;
    }

    range = source.rangeTransport;
    signal.throwIfAborted();
    const failure = range.failure.then((error: unknown) => { throw error; });
    try {
      update({ pdf: await Promise.race([open(range), failure]) });
      await failure;
    } catch {
      signal.throwIfAborted();
      update({});
      range.abort();
      await destroyTask();
      update({ pdf: await open(await source.fallbackDownload(signal)) });
    }
  } catch (error) {
    dispose();
    if (!signal.aborted) update({ error: error instanceof Error && error.name === 'PasswordException'
      ? '这份 PDF 需要密码' : '无法打开 PDF' });
  }
}

/** Share the PDF worker among mounted frames that reference the same source. */
export function subscribePageFrameSource(options: FrameSource, listener: Listener): () => void {
  const key = JSON.stringify([options.workspaceId, options.docId, options.sha256]);
  let source = openSources.get(key);
  if (!source) {
    const entry: OpenSource = {
      controller: new AbortController(),
      state: {},
      listeners: new Set(),
      lastUsedAt: Date.now(),
      estimatedBytes: DEFAULT_OPEN_SOURCE_ESTIMATED_BYTES,
    };
    source = entry;
    openSources.set(key, entry);
    void openSource(
      options,
      entry.controller.signal,
      (state) => {
        if (entry.controller.signal.aborted) return;
        entry.state = state;
        entry.lastUsedAt = Date.now();
        for (const notify of entry.listeners) notify(state);
      },
      (bytes) => {
        if (entry.controller.signal.aborted) return;
        entry.estimatedBytes = bytes;
      },
    );
  }
  source.lastUsedAt = Date.now();
  source.listeners.add(listener);
  listener(source.state);
  return () => {
    source.listeners.delete(listener);
    source.lastUsedAt = Date.now();
    if (source.listeners.size) return;
    openSources.delete(key);
    source.controller.abort();
  };
}
