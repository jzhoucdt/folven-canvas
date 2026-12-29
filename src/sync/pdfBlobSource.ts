import { inkDb } from '../db/inkDb';
import { InkPdfRangeTransport } from '../pdf/inkPdfRangeTransport';
import { useCollabStore } from '../store/collabStore';
import { cachedPdfLength, cachedPdfReader } from './pdfChunkCache';
import { sha256Bytes } from '../utils/folderDropImport';
import { getRoomBlobCache } from './roomBlobCache';
import { createSyncClient, SyncHttpError, type BlobDownloadProgress, type ShareAuthHeaders, type SyncConfig } from './syncClient';
import { RANGE_STREAM_THRESHOLD } from './transferConstants';
import { assertWorkspaceSyncAccount, downloadDocumentBlob } from './workspaceSync';
import { recordOnDemandCacheAccess, recordOnDemandChunkCacheAccess, touchWorkspaceOnDemandCache, evictOnDemandCacheLru } from './onDemandCache';
import { useInkStore } from '../store/useInkStore';
import { useTransferStore } from '../store/transferStore';

export { InkPdfRangeTransport } from '../pdf/inkPdfRangeTransport';

export interface OpenPdfSourceOptions {
  docId: string;
  workspaceId?: string;
  name: string;
  sha256: string;
  onProgress?: (progress: BlobDownloadProgress) => void;
  signal?: AbortSignal;
  shareHeaders?: ShareAuthHeaders;
}

export type PdfBlobSource =
  | { mode: 'bytes'; bytes: Uint8Array; channel: 'local' | 'direct' }
  | { mode: 'range'; rangeTransport: InkPdfRangeTransport; totalLength: number; channel: 'range';
    fallbackDownload: (signal?: AbortSignal) => Promise<Uint8Array> };

export function createLocalPdfRangeSource(blob: Blob): Extract<PdfBlobSource, { mode: 'range' }> | undefined {
  if (typeof InkPdfRangeTransport !== 'function') return undefined;
  if (typeof globalThis.Blob !== 'function' || !(blob instanceof globalThis.Blob) ||
      typeof blob.slice !== 'function' || typeof blob.arrayBuffer !== 'function') return undefined;
  try {
    const rangeTransport = new InkPdfRangeTransport(blob.size, async (begin, end, signal) => {
      signal.throwIfAborted();
      const bytes = new Uint8Array(await blob.slice(begin, end).arrayBuffer());
      signal.throwIfAborted();
      return bytes;
    });
    return {
      mode: 'range', rangeTransport, totalLength: blob.size, channel: 'range',
      fallbackDownload: async (signal) => {
        signal?.throwIfAborted();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        signal?.throwIfAborted();
        return bytes;
      },
    };
  } catch {
    return undefined;
  }
}

function isNetworkFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  return error instanceof Error && /failed to fetch|network|offline|load failed/i.test(error.message);
}

function clearZombieDownload(sha256: string): void {
  const transfers = useTransferStore.getState();
  for (const item of Object.values(transfers.items)) {
    if (item.sha256 === sha256 && item.direction === 'download' && item.status === 'error') {
      transfers.removeTransfer(item.id);
    }
  }
}

export async function openPdfSourceWithWaterfall(sync: SyncConfig, options: OpenPdfSourceOptions): Promise<PdfBlobSource> {
  const { docId, workspaceId, name, sha256, onProgress, signal } = options;
  const config = options.shareHeaders ? { ...sync, shareHeaders: options.shareHeaders } : sync;
  const shared = config.shareHeaders;
  const room = useCollabStore.getState();
  const matchesRoom = shared ? room.mode === 'guest' && shared['X-InkOS-Share-Token'] === room.shareToken &&
    (shared['X-InkOS-Share-Session'] ?? null) === room.shareSessionToken : room.mode === 'owner';
  const roomCache = matchesRoom && config.serverUrl === room.serverUrl
    ? await getRoomBlobCache(sha256, docId, workspaceId) : undefined;
  signal?.throwIfAborted();
  const cached = shared ? await roomCache?.read() : (await inkDb.blobs.get(sha256))?.blob;
  const sourceDoc = !shared ? await inkDb.documents.get(workspaceId ?? docId) : undefined;
  const cloudOnly = sourceDoc?.syncState === 'cloud-only';
  if (cloudOnly) await touchWorkspaceOnDemandCache(workspaceId ?? docId);
  if (cached) {
    roomCache?.markSource('local', name);
    clearZombieDownload(sha256);
    if (typeof globalThis.Blob === 'function' && cached instanceof globalThis.Blob) {
      const rangeSource = createLocalPdfRangeSource(cached);
      if (rangeSource) return rangeSource;
    }
    return { mode: 'bytes', bytes: new Uint8Array(await cached.arrayBuffer()), channel: 'local' };
  }

  if (!shared) await assertWorkspaceSyncAccount(config);
  signal?.throwIfAborted();
  const requestSignal = roomCache && signal ? AbortSignal.any([signal, roomCache.signal]) : roomCache?.signal ?? signal;
  const client = createSyncClient(config);
  let head: Awaited<ReturnType<typeof client.headBlob>> | undefined;
  let headNetworkFailure = false;
  try {
    head = await client.headBlob(sha256, requestSignal);
  } catch (error: unknown) {
    requestSignal?.throwIfAborted();
    if (error instanceof SyncHttpError && (error.status === 401 || (shared && [403, 429].includes(error.status)))) throw error;
    if (isNetworkFailure(error)) headNetworkFailure = true;
  }
  const cachedLengthDb = shared ? roomCache?.db : inkDb;
  const cachedLength = headNetworkFailure && cachedLengthDb ? await cachedPdfLength(cachedLengthDb, sha256) : undefined;
  const totalLength = head?.contentLength ?? cachedLength;
  const fallbackDownload = async (fallbackSignal?: AbortSignal) => {
    const downloadSignal = requestSignal && fallbackSignal
      ? AbortSignal.any([requestSignal, fallbackSignal]) : requestSignal ?? fallbackSignal;
    downloadSignal?.throwIfAborted();
    const saved = await roomCache?.read();
    if (saved) return new Uint8Array(await saved.arrayBuffer());
    const blob = shared || roomCache
      ? await client.downloadBlob(sha256, onProgress, { signal: downloadSignal })
      : await downloadDocumentBlob(config, sha256, onProgress, {
        documentId: docId, name, signal: downloadSignal, pdf: true, totalBytes: totalLength,
      });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (cloudOnly) {
      const id = workspaceId ?? docId;
      await recordOnDemandCacheAccess(id, sha256, blob.size, 'pdf');
      const settings = useInkStore.getState().workspaceSettings;
      void evictOnDemandCacheLru({ maxBytes: settings.onDemandCacheMaxBytes, ttlDays: settings.onDemandCacheTtlDays,
        activeWorkspaceId: id }).catch(() => undefined);
    }
    if (roomCache) {
      if (await sha256Bytes(bytes.buffer) !== sha256) throw new Error('PDF 文件校验失败，请重新下载');
      downloadSignal?.throwIfAborted();
      await roomCache.write(blob).catch(() => undefined);
      roomCache.markSource('direct', name);
    }
    return bytes;
  };

  const canUseCachedRange = headNetworkFailure && cachedLength != null;
  if (totalLength != null &&
      (totalLength > (shared || roomCache ? 0 : RANGE_STREAM_THRESHOLD) || canUseCachedRange) &&
      ((head?.exists && head.acceptRanges) || canUseCachedRange)) {
    const fetchBytes = client.createBlobRangeReader(sha256, 'pdf_range', totalLength);
    const db = shared ? roomCache?.db : inkDb;
    const read = db ? cachedPdfReader(db, sha256, totalLength, fetchBytes) : fetchBytes;
    const rangeTransport = new InkPdfRangeTransport(totalLength, async (begin, end, rangeSignal, priority) => {
      const chunkSignal = requestSignal ? AbortSignal.any([requestSignal, rangeSignal]) : rangeSignal;
      const bytes = await read(begin, end, chunkSignal, priority);
      if (cloudOnly && !shared) {
        const id = workspaceId ?? docId;
        await recordOnDemandChunkCacheAccess(id, sha256).catch(() => undefined);
        const settings = useInkStore.getState().workspaceSettings;
        void evictOnDemandCacheLru({
          maxBytes: settings.onDemandCacheMaxBytes,
          ttlDays: settings.onDemandCacheTtlDays,
          activeWorkspaceId: id,
        }).catch(() => undefined);
      }
      return bytes;
    });
    roomCache?.markSource('range', name);
    clearZombieDownload(sha256);
    return { mode: 'range', rangeTransport, totalLength, channel: 'range', fallbackDownload };
  }

  const bytes = await fallbackDownload();
  clearZombieDownload(sha256);
  return { mode: 'bytes', bytes, channel: 'direct' };
}
