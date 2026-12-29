import type { SourceBlob } from '../db/inkDb';
import {
  subscribeThumbnailWorkPause, thumbnailWorkPaused, waitForThumbnailWorkIdle, yieldThumbnailWork,
} from '../runtime/thumbnailWorkIdle';

export interface GenerateThumbnailPacksOptions {
  signal?: AbortSignal;
  pauseWhenWriting?: boolean;
  pauseWhenHidden?: boolean;
  paceBatches?: boolean;
  beforeBatch?: (batchIndex: number) => Promise<void> | void;
}

type WorkerResult = ({ type: 'batch' } & SourceBlob) | { type: 'done' } | { type: 'error' };

const BATCH_YIELD_MS = 25;
const retryWhenIdle = Symbol('retryWhenIdle');
// Only one worker may render thumbnails at a time.
let pending = Promise.resolve();

function runWorker(source: Blob, options?: GenerateThumbnailPacksOptions): Promise<SourceBlob[]> {
  const { signal, pauseWhenWriting = false, pauseWhenHidden = false, paceBatches = false, beforeBatch } = options ?? {};
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./thumbnailPack.worker.ts', import.meta.url));
    const pacing = paceBatches ? new AbortController() : undefined;
    const batches: SourceBlob[] = [];
    let finished = false;
    let paused = false;
    const unsubscribe = subscribeThumbnailWorkPause(pauseWhenWriting, pauseWhenHidden, updatePause);

    function finish(result: SourceBlob[]) {
      if (finished) return;
      finished = true;
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      signal?.removeEventListener('abort', abort);
      unsubscribe();
      pacing?.abort();
      resolve(result);
    }

    function abort() { finish([]); }

    function updatePause() {
      const nextPaused = thumbnailWorkPaused(pauseWhenWriting, pauseWhenHidden);
      if (finished || nextPaused === paused) return;
      paused = nextPaused;
      try {
        worker.postMessage({ type: paused ? 'pause' : 'resume' });
      } catch {
        abort();
      }
    }

    async function continueAfterBatch(batchIndex: number, paceSignal: AbortSignal) {
      await waitForThumbnailWorkIdle(paceSignal, pauseWhenWriting, pauseWhenHidden);
      if (paceSignal.aborted) return;
      await beforeBatch?.(batchIndex);
      await yieldThumbnailWork(paceSignal, BATCH_YIELD_MS);
      await waitForThumbnailWorkIdle(paceSignal, pauseWhenWriting, pauseWhenHidden);
      if (!paceSignal.aborted) worker.postMessage({ type: 'continue' });
    }

    worker.onmessage = ({ data }: MessageEvent<WorkerResult>) => {
      if (data.type === 'batch') {
        batches.push({ sha256: data.sha256, blob: data.blob });
        if (pacing) void continueAfterBatch(batches.length, pacing.signal).catch(abort);
      } else {
        finish(data.type === 'done' ? batches : []);
      }
    };
    worker.onerror = worker.onmessageerror = abort;
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    try {
      worker.postMessage(options ? { type: 'start', source, paceBatches } : source);
      updatePause();
    } catch {
      abort();
    }
  });
}

export async function generateThumbnailPacks(source: Blob, options?: GenerateThumbnailPacksOptions): Promise<SourceBlob[]> {
  const { signal, pauseWhenWriting = false, pauseWhenHidden = false } = options ?? {};
  if (signal?.aborted || !source.size || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return [];
  try {
    while (!signal?.aborted) {
      if (thumbnailWorkPaused(pauseWhenWriting, pauseWhenHidden)) {
        await waitForThumbnailWorkIdle(signal, pauseWhenWriting, pauseWhenHidden);
      }
      if (signal?.aborted) return [];
      const result = await new Promise<SourceBlob[] | typeof retryWhenIdle>((resolve) => {
        const abort = () => resolve([]);
        signal?.addEventListener('abort', abort, { once: true });
        const job = pending.then<SourceBlob[] | typeof retryWhenIdle>(() => {
          signal?.removeEventListener('abort', abort);
          if (signal?.aborted) return [];
          // Release the slot if a pause began while another job was running.
          if (thumbnailWorkPaused(pauseWhenWriting, pauseWhenHidden)) return retryWhenIdle;
          return runWorker(source, options);
        });
        pending = job.then(resolve, abort);
      });
      if (result !== retryWhenIdle) return result;
    }
  } catch {
    // A cancelled idle wait is equivalent to an aborted worker.
  }
  return [];
}
