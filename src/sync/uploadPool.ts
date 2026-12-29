function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

function createLinkedAbortController(signal?: AbortSignal) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(abortReason(signal));
  if (signal?.aborted) {
    onParentAbort();
  } else {
    signal?.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    controller,
    signal: controller.signal,
    cleanup: () => signal?.removeEventListener('abort', onParentAbort),
  };
}

export async function runWorkerPool<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T, index: number, workerSignal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (!items.length) return;
  signal?.throwIfAborted();
  const { controller, signal: poolSignal, cleanup } = createLinkedAbortController(signal);
  let nextIndex = 0;
  let firstError: { value: unknown } | undefined;

  const runWorker = async () => {
    while (!firstError && !poolSignal.aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await worker(items[index], index, poolSignal);
      } catch (error) {
        if (!firstError) {
          firstError = { value: error };
          if (!poolSignal.aborted) {
            controller.abort(error instanceof Error ? error : new DOMException('Aborted', 'AbortError'));
          }
        }
        return;
      }
    }
  };

  try {
    const workerCount = Math.max(1, Math.min(concurrency, items.length));
    await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()));
    if (firstError) throw firstError.value;
    signal?.throwIfAborted();
  } finally {
    cleanup();
  }
}
