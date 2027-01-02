import { PDFDataRangeTransport } from 'pdfjs-dist/legacy/build/pdf.mjs';

export type FetchRange = (begin: number, endExclusive: number, signal: AbortSignal, priority: RequestPriority) => Promise<Uint8Array>;
export type RangeCallbacks = {
  onChunkLoaded?: (bytes: number) => void;
  onError?: (error: unknown) => void;
  maxRetries?: number;
  retryDelaysMs?: readonly number[];
  onRetry?: (attempt: number, error: unknown) => void;
  refreshUrl?: (signal: AbortSignal, error: unknown) => Promise<void> | void;
};

const DEFAULT_RETRY_DELAYS_MS = [250, 750, 1750] as const;
const RETRYABLE_HTTP_STATUSES = new Set([401, 403, 404, 408, 429]);
const TRANSIENT_ERROR_MESSAGE = /文件数据不完整|PDF 数据不完整|文件下载失败|failed to fetch|network|offline|load failed|timeout|timed? out|超时|(?:incomplete|truncated) (?:stream|download)|premature close|terminated|unexpected end of (?:stream|file|data|body)/i;

export function isRetryableRangeError(error: unknown): boolean {
  const details = error && typeof error === 'object' ? error as { name?: unknown; message?: unknown; status?: unknown; detail?: unknown } : undefined;
  const name = details?.name;
  const message = typeof error === 'string' ? error : details?.message;
  if (name === 'AbortError' || name === 'SyncAbortError' || name === 'PasswordException' ||
    message === '已关闭文档' || message === 'Invalid PDF byte range' || message === 'Incomplete PDF byte range') return false;

  const status = details?.status;
  if (typeof status === 'number' && status >= 400) return status >= 500 || RETRYABLE_HTTP_STATUSES.has(status);
  if (name === 'TypeError' || name === 'TimeoutError' || name === 'SyncStallError') return true;
  return (typeof message === 'string' && TRANSIENT_ERROR_MESSAGE.test(message)) ||
    (typeof details?.detail === 'string' && TRANSIENT_ERROR_MESSAGE.test(details.detail));
}

function sleepWithSignal(delay: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class InkPdfRangeTransport extends PDFDataRangeTransport {
  private readonly requests = new Set<AbortController>();
  private aborted = false;
  private resolveFailure!: (error: unknown) => void;
  readonly failure = new Promise<unknown>((resolve) => { this.resolveFailure = resolve; });

  constructor(length: number, private readonly fetchRange: FetchRange, private readonly callbacks?: RangeCallbacks,
    private readonly priority: RequestPriority = 'high') {
    super(length, null, true);
  }

  // Forks share the renewable URL reader but own their cancellation and PDF.js listeners.
  fork(priority = this.priority): InkPdfRangeTransport {
    return new InkPdfRangeTransport(this.length, this.fetchRange, this.callbacks, priority);
  }

  requestDataRange(begin: number, end: number): void {
    if (this.aborted) return;
    const controller = new AbortController();
    this.requests.add(controller);
    const endExclusive = Math.min(end, this.length);
    void (async () => {
      try {
        if (begin < 0 || begin >= endExclusive || !Number.isInteger(begin) || !Number.isInteger(endExclusive)) {
          throw new Error('Invalid PDF byte range');
        }
        const { signal } = controller;
        const maxRetries = this.callbacks?.maxRetries ?? DEFAULT_RETRY_DELAYS_MS.length;
        const retryDelays = this.callbacks?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        let lastError: unknown;
        let chunk: Uint8Array;
        for (let attempt = 0; ; attempt += 1) {
          try {
            if (attempt > 0) {
              this.callbacks?.onRetry?.(attempt, lastError);
              const delay = retryDelays[attempt - 1] ?? retryDelays.at(-1) ?? DEFAULT_RETRY_DELAYS_MS[0];
              await sleepWithSignal(delay, signal);
              signal.throwIfAborted();
              await this.callbacks?.refreshUrl?.(signal, lastError);
              signal.throwIfAborted();
            }
            chunk = await this.fetchRange(begin, endExclusive, signal, this.priority);
            break;
          } catch (error) {
            if (this.aborted || signal.aborted) return;
            if (attempt >= maxRetries || !isRetryableRangeError(error)) throw error;
            lastError = error;
          }
        }
        if (this.aborted || signal.aborted) return;
        if (chunk.byteLength !== endExclusive - begin) throw new Error('Incomplete PDF byte range');
        const size = chunk.byteLength;
        this.onDataRange(begin, chunk);
        if (!this.aborted && !signal.aborted) this.callbacks?.onChunkLoaded?.(size);
      } catch (error) {
        if (this.aborted || controller.signal.aborted) return;
        // PDF.js waits for the data and has no range error callback of its own.
        this.resolveFailure(error);
        this.abort();
        this.callbacks?.onError?.(error);
      } finally {
        this.requests.delete(controller);
      }
    })();
  }

  abort(): void {
    if (this.aborted) return;
    const reason = new Error('已关闭文档');
    this.resolveFailure(reason);
    this.aborted = true;
    for (const request of this.requests) request.abort(reason);
    this.requests.clear();
  }
}
