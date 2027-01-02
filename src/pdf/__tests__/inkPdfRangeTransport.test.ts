import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncHttpError, SyncStallError } from '../../sync/syncErrors';
import { InkPdfRangeTransport, isRetryableRangeError, type FetchRange } from '../inkPdfRangeTransport';

const chunk = Uint8Array.of(1, 2, 3);

describe('InkPdfRangeTransport retries', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('refreshes an expired signed URL between ranges and preserves the callbacks and priority on a fork', async () => {
    const expired = new SyncHttpError(403);
    let refreshed = false;
    const fetchRange = vi.fn<FetchRange>(async (begin) => {
      if (begin === 3 && !refreshed) throw expired;
      return chunk;
    });
    const refreshUrl = vi.fn(async () => { refreshed = true; });
    const onChunkLoaded = vi.fn();
    const onError = vi.fn();
    const onRetry = vi.fn();
    const source = new InkPdfRangeTransport(6, fetchRange, { refreshUrl, onChunkLoaded, onError, onRetry, retryDelaysMs: [20] });
    const range = source.fork('low');
    const failure = vi.fn();
    void range.failure.then(failure);
    const listener = vi.fn();
    range.transportReady(listener);

    range.requestDataRange(0, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'range', begin: 0, chunk });

    range.requestDataRange(3, 6);
    await vi.advanceTimersByTimeAsync(19);
    expect(fetchRange).toHaveBeenCalledTimes(2);
    expect(refreshUrl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(refreshUrl).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), expired);
    expect(fetchRange).toHaveBeenLastCalledWith(3, 6, expect.any(AbortSignal), 'low');
    expect(onRetry).toHaveBeenCalledExactlyOnceWith(1, expired);
    expect(listener).toHaveBeenLastCalledWith({ type: 'range', begin: 3, chunk });
    expect(onChunkLoaded.mock.calls).toEqual([[3], [3]]);
    expect(failure).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off on network and server errors before delivering the range', async () => {
    const offline = new TypeError('Failed to fetch');
    const badGateway = new SyncHttpError(502);
    const unavailable = new SyncHttpError(503);
    const fetchRange = vi.fn<FetchRange>(async () => chunk)
      .mockRejectedValueOnce(offline).mockRejectedValueOnce(badGateway).mockRejectedValueOnce(unavailable);
    const onRetry = vi.fn();
    const range = new InkPdfRangeTransport(3, fetchRange, { onRetry });
    const failure = vi.fn();
    void range.failure.then(failure);
    const listener = vi.fn();
    range.transportReady(listener);

    range.requestDataRange(0, 3);
    for (const [attempt, delay] of [250, 750, 1750].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(fetchRange).toHaveBeenCalledTimes(attempt + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchRange).toHaveBeenCalledTimes(attempt + 2);
    }

    expect(onRetry.mock.calls).toEqual([[1, offline], [2, badGateway], [3, unavailable]]);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'range', begin: 0, chunk });
    expect(failure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off again when refreshing the URL fails transiently', async () => {
    const expired = new SyncHttpError(403);
    const unavailable = new SyncHttpError(503);
    const fetchRange = vi.fn<FetchRange>(async () => chunk).mockRejectedValueOnce(expired);
    const refreshUrl = vi.fn(async () => {}).mockRejectedValueOnce(unavailable);
    const onRetry = vi.fn();
    const range = new InkPdfRangeTransport(3, fetchRange, { refreshUrl, onRetry, retryDelaysMs: [10, 20] });
    const listener = vi.fn();
    range.transportReady(listener);

    range.requestDataRange(0, 3);
    await vi.advanceTimersByTimeAsync(29);
    expect(refreshUrl).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), expired);
    expect(fetchRange).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(refreshUrl).toHaveBeenLastCalledWith(expect.any(AbortSignal), unavailable);
    expect(onRetry.mock.calls).toEqual([[1, expired], [2, unavailable]]);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'range', begin: 0, chunk });
  });

  it('uses the fork retry limit and reports exhaustion only once across concurrent requests', async () => {
    const unavailable = new SyncHttpError(503);
    const fetchRange = vi.fn<FetchRange>().mockRejectedValue(unavailable);
    const onError = vi.fn();
    const source = new InkPdfRangeTransport(6, fetchRange, { onError, maxRetries: 1, retryDelaysMs: [15] });
    const range = source.fork();
    const listener = vi.fn();
    range.transportReady(listener);

    range.requestDataRange(0, 3);
    range.requestDataRange(3, 6);
    await vi.advanceTimersByTimeAsync(15);

    await expect(range.failure).resolves.toBe(unavailable);
    expect(onError).toHaveBeenCalledExactlyOnceWith(unavailable);
    expect(fetchRange.mock.calls.filter(([begin]) => begin === 0)).toHaveLength(2);
    expect(fetchRange.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears a pending backoff immediately when aborted', async () => {
    const fetchRange = vi.fn<FetchRange>().mockRejectedValue(new TypeError('Offline'));
    const refreshUrl = vi.fn();
    const onError = vi.fn();
    const range = new InkPdfRangeTransport(3, fetchRange, { refreshUrl, onError });

    range.requestDataRange(0, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    range.abort();

    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();
    await expect(range.failure).resolves.toMatchObject({ message: '已关闭文档' });
    expect(fetchRange).toHaveBeenCalledTimes(1);
    expect(refreshUrl).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('isRetryableRangeError', () => {
  it.each([401, 403, 404, 408, 429, 500, 502, 503, 524])('retries HTTP %i', (status) => {
    expect(isRetryableRangeError(new SyncHttpError(status))).toBe(true);
    expect(isRetryableRangeError({ status })).toBe(true);
  });

  it.each([400, 405, 406, 410, 413, 414, 415, 416, 422, 451])('does not retry HTTP %i', (status) => {
    expect(isRetryableRangeError(new SyncHttpError(status, 'network timeout'))).toBe(false);
  });

  it('classifies cancellation, invalid ranges, and password failures as terminal', () => {
    for (const error of [new DOMException('Network timeout', 'AbortError'), new Error('已关闭文档'),
      new Error('Invalid PDF byte range'), new Error('Incomplete PDF byte range'), { name: 'PasswordException' }]) {
      expect(isRetryableRangeError(error)).toBe(false);
    }
  });

  it('classifies transient fetch, timeout, and stream failures as retryable', () => {
    for (const error of [new TypeError(), new DOMException('Request stalled', 'TimeoutError'),
      new SyncStallError('pull', 20_000, 'request-id'), ...[
        '文件数据不完整', 'PDF 数据不完整', '文件下载失败', 'failed to fetch', 'network', 'offline', 'load failed', 'timeout', '超时',
        'Truncated stream', 'Unexpected end of stream',
      ].map((message) => new Error(message))]) {
      expect(isRetryableRangeError(error)).toBe(true);
    }
  });
});
