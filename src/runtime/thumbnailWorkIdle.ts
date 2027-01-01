import { isWritingFrozen, subscribeWritingFreeze } from './writingFreeze';

export function thumbnailWorkPaused(pauseWhenWriting: boolean, pauseWhenHidden: boolean): boolean {
  return (pauseWhenWriting && isWritingFrozen()) ||
    (pauseWhenHidden && typeof document !== 'undefined' && document.visibilityState === 'hidden');
}

export function subscribeThumbnailWorkPause(
  pauseWhenWriting: boolean,
  pauseWhenHidden: boolean,
  listener: () => void,
): () => void {
  const tab = pauseWhenHidden && typeof document !== 'undefined' ? document : undefined;
  const unsubscribeWriting = pauseWhenWriting ? subscribeWritingFreeze(listener) : undefined;
  tab?.addEventListener('visibilitychange', listener);
  return () => {
    unsubscribeWriting?.();
    tab?.removeEventListener('visibilitychange', listener);
  };
}

export function waitForThumbnailWorkIdle(
  signal: AbortSignal | undefined,
  pauseWhenWriting: boolean,
  pauseWhenHidden: boolean,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!thumbnailWorkPaused(pauseWhenWriting, pauseWhenHidden)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const unsubscribe = subscribeThumbnailWorkPause(pauseWhenWriting, pauseWhenHidden, check);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else check();

    function cleanup() {
      unsubscribe();
      signal?.removeEventListener('abort', abort);
    }

    function abort() {
      cleanup();
      reject(signal?.reason);
    }

    function check() {
      if (thumbnailWorkPaused(pauseWhenWriting, pauseWhenHidden)) return;
      cleanup();
      resolve();
    }
  });
}

export function yieldThumbnailWork(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delayMs);
    function abort() {
      clearTimeout(timeout);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}
