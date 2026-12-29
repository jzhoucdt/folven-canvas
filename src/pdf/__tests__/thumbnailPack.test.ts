import { afterEach, expect, it, vi } from 'vitest';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import {
  decodeThumbnailPack, encodeThumbnailPack, extractThumbnailFrame, parseThumbnailPackHeader,
  THUMBNAIL_HEADER_LIMIT, thumbnailFrameRange,
} from '../thumbnailPackFormat';
import { generateThumbnailPacks } from '../thumbnailPackImport';

afterEach(() => {
  resetWritingFreezeForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('round trips 50 variable-sized WebP frames and uses absolute little-endian offsets in a header-only read', () => {
  const frames = Array.from({ length: 50 }, (_, i) => new Uint8Array(100 + i).fill(i));
  const pack = encodeThumbnailPack(frames);
  expect(new TextDecoder().decode(pack.subarray(0, 8))).toBe('INKTHUMB');
  expect([...pack.subarray(8, 16)]).toEqual([1, 0, 50, 0, 0, 0, 0, 0]);
  const embedded = new Uint8Array(420);
  embedded.set(pack.subarray(0, THUMBNAIL_HEADER_LIMIT), 4);
  const header = parseThumbnailPackHeader(embedded.subarray(4));
  expect(header).toMatchObject({ pageCount: 50, headerSize: 416, byteLength: pack.length });
  expect(thumbnailFrameRange(header, 0)).toEqual({ start: 416, endInclusive: 515 });
  expect(thumbnailFrameRange(header, 1)).toEqual({ start: 516, endInclusive: 616 });
  expect(thumbnailFrameRange(header, 49)).toEqual({ start: pack.length - 149, endInclusive: pack.length - 1 });
  expect(extractThumbnailFrame(pack, 49)).toEqual(frames[49]);
  expect(decodeThumbnailPack(pack)).toEqual(frames);
  expect(() => thumbnailFrameRange(header, 50)).toThrow();
});

it('rejects corrupt headers, invalid page counts, overlapping frames and incomplete data', () => {
  expect(() => encodeThumbnailPack([])).toThrow();
  expect(() => encodeThumbnailPack(Array(51).fill(new Uint8Array(2)))).toThrow();
  expect(() => encodeThumbnailPack([new Uint8Array()])).toThrow();
  const bytes = encodeThumbnailPack([new Uint8Array(2), new Uint8Array(4)]);
  for (const position of [0, 8, 10, 12, 16, 20, 24]) {
    const broken = bytes.slice();
    broken[position] = position === 10 ? 51 : position === 12 ? 1 : 0;
    expect(() => parseThumbnailPackHeader(broken)).toThrow();
  }
  expect(() => parseThumbnailPackHeader(bytes.subarray(0, 31))).toThrow();
  expect(() => decodeThumbnailPack(bytes.subarray(0, -1))).toThrow();
  expect(() => extractThumbnailFrame(bytes.subarray(0, -1), 1)).toThrow();
});

it('hands the worker the imported Blob and discards partial results after an error', async () => {
  const source = new Blob(['local PDF']);
  const terminate = vi.fn();
  const postMessage = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onmessage!: (event: { data: unknown }) => void;
    postMessage(blob: Blob) {
      postMessage(blob);
      this.onmessage({ data: { type: 'batch', sha256: 'a'.repeat(64), blob: new Blob(['one']) } });
      this.onmessage({ data: { type: 'error' } });
    }
  });
  await expect(generateThumbnailPacks(source)).resolves.toEqual([]);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(source);
  expect(terminate).toHaveBeenCalledOnce();
});

it('returns an empty array without rejecting when Worker construction throws synchronously', async () => {
  const source = new Blob(['local PDF']);
  const optionsSeen: unknown[] = [];
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', class {
    constructor(_url: unknown, options?: unknown) {
      optionsSeen.push(options);
      throw new Error('Worker construction blocked');
    }
  });
  await expect(generateThumbnailPacks(source)).resolves.toEqual([]);
  expect(optionsSeen).toEqual([undefined]);
});

function stubImportWorkers() {
  const workers: ImportWorker[] = [];
  class ImportWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror = null;
    onmessageerror = null;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() { workers.push(this); }
    send(data: unknown) { this.onmessage?.({ data }); }
  }
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', ImportWorker);
  return workers;
}

it('skips a pre-aborted job and immediately terminates an aborted worker without retaining partial results', async () => {
  const source = new Blob(['local PDF']);
  const workers = stubImportWorkers();
  const controller = new AbortController();
  await expect(generateThumbnailPacks(source, { signal: AbortSignal.abort() })).resolves.toEqual([]);
  expect(workers).toHaveLength(0);

  const result = generateThumbnailPacks(source, { signal: controller.signal });
  await vi.waitFor(() => expect(workers).toHaveLength(1));
  workers[0].send({ type: 'batch', sha256: 'a'.repeat(64), blob: new Blob(['one']) });
  controller.abort();
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(workers[0].onmessage).toBeNull();
  await expect(result).resolves.toEqual([]);
});

it('rechecks writing freeze before taking the serial slot and pauses an active worker until writing is idle', async () => {
  const workers = stubImportWorkers();
  const firstSource = new Blob(['first']);
  const pausedSource = new Blob(['paused']);
  const urgentSource = new Blob(['urgent']);
  const first = generateThumbnailPacks(firstSource);
  const paused = generateThumbnailPacks(pausedSource, { pauseWhenWriting: true });
  await vi.waitFor(() => expect(workers).toHaveLength(1));
  expect(workers[0].postMessage).toHaveBeenCalledExactlyOnceWith(firstSource);

  enterWritingFreeze();
  const urgent = generateThumbnailPacks(urgentSource);
  workers[0].send({ type: 'done' });
  await first;
  await vi.waitFor(() => expect(workers).toHaveLength(2));
  expect(workers[1].postMessage).toHaveBeenCalledExactlyOnceWith(urgentSource);
  workers[1].send({ type: 'done' });
  await urgent;
  expect(workers).toHaveLength(2);

  exitWritingFreeze(0);
  await vi.waitFor(() => expect(workers).toHaveLength(3));
  expect(workers[2].postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'start', source: pausedSource, paceBatches: false });
  enterWritingFreeze();
  expect(workers[2].postMessage).toHaveBeenLastCalledWith({ type: 'pause' });
  exitWritingFreeze(0);
  expect(workers[2].postMessage).toHaveBeenLastCalledWith({ type: 'resume' });
  workers[2].send({ type: 'done' });
  await paused;
});

it('waits for visibility and the pacing callback before continuing a batch', async () => {
  vi.useFakeTimers();
  const workers = stubImportWorkers();
  const tab = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', tab);
  const source = new Blob(['paced']);
  const controller = new AbortController();
  let releaseBatch!: () => void;
  const beforeBatch = vi.fn(() => new Promise<void>((resolve) => { releaseBatch = resolve; }));
  const result = generateThumbnailPacks(source, {
    signal: controller.signal, pauseWhenHidden: true, paceBatches: true, beforeBatch,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(workers[0].postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'start', source, paceBatches: true });

  tab.visibilityState = 'hidden';
  tab.dispatchEvent(new Event('visibilitychange'));
  expect(workers[0].postMessage).toHaveBeenLastCalledWith({ type: 'pause' });
  const batch = { sha256: 'a'.repeat(64), blob: new Blob(['one']) };
  workers[0].send({ type: 'batch', ...batch });
  await vi.advanceTimersByTimeAsync(100);
  expect(beforeBatch).not.toHaveBeenCalled();

  tab.visibilityState = 'visible';
  tab.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(100);
  expect(beforeBatch).toHaveBeenCalledExactlyOnceWith(1);
  expect(workers[0].postMessage).toHaveBeenLastCalledWith({ type: 'resume' });
  releaseBatch();
  await vi.advanceTimersByTimeAsync(100);
  expect(workers[0].postMessage).toHaveBeenLastCalledWith({ type: 'continue' });

  workers[0].send({ type: 'done' });
  await expect(result).resolves.toEqual([batch]);
  expect(vi.getTimerCount()).toBe(0);
});

it('renders 51 local pages as two 320 by 440 WebP batches at quality 0.75', async () => {
  const render = vi.fn(() => ({ promise: Promise.resolve() }));
  const cleanup = vi.fn();
  const destroy = vi.fn();
  const getPage = vi.fn(async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 640 * scale, height: 480 * scale }), render, cleanup,
  }));
  const getDocument = vi.fn(() => ({ promise: Promise.resolve({ numPages: 51, getPage }), destroy }));
  vi.doMock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ getDocument, GlobalWorkerOptions: {} }));
  const convertToBlob = vi.fn(async () => new Blob(['RIFF1234WEBP'], { type: 'image/webp' }));
  const dimensions = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(width: number, height: number) { dimensions(width, height); }
    getContext() { return {}; }
    convertToBlob = convertToBlob;
  });
  vi.stubGlobal('Worker', class { terminate() {} });
  const messages: Array<{ type: string; blob: Blob }> = [];
  const scope = { postMessage: (data: typeof messages[number]) => messages.push(data), onmessage: vi.fn() };
  vi.stubGlobal('self', scope);
  try {
    await import('../thumbnailPack.worker');
    scope.onmessage({ data: new Blob(['pdf']) });
    await vi.waitFor(() => expect(messages.at(-1)?.type).toBe('done'));
    expect(messages.map(({ type }) => type)).toEqual(['batch', 'batch', 'done']);
    for (const [index, count] of [50, 1].entries()) {
      const bytes = new Uint8Array(await messages[index].blob.arrayBuffer());
      expect(decodeThumbnailPack(bytes)).toHaveLength(count);
    }
    expect(getPage).toHaveBeenCalledTimes(51);
    expect(dimensions).toHaveBeenCalledWith(320, 440);
    expect(convertToBlob).toHaveBeenCalledWith({ type: 'image/webp', quality: 0.75 });
    expect(cleanup).toHaveBeenCalledTimes(51);
    expect(destroy).toHaveBeenCalledOnce();
  } finally {
    vi.doUnmock('pdfjs-dist/legacy/build/pdf.mjs');
  }
});

it('waits for resume between pages and continue between paced worker batches', async () => {
  vi.resetModules();
  const messages: string[] = [];
  const scope = { postMessage: ({ type }: { type: string }) => messages.push(type), onmessage: vi.fn() };
  const render = vi.fn(() => {
    if (render.mock.calls.length === 1) scope.onmessage({ data: { type: 'pause' } });
    return { promise: Promise.resolve() };
  });
  const cleanup = vi.fn();
  const getPage = vi.fn(async () => ({
    getViewport: () => ({ width: 640, height: 480 }), render, cleanup,
  }));
  vi.doMock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
    getDocument: () => ({ promise: Promise.resolve({ numPages: 51, getPage }), destroy: vi.fn() }),
    GlobalWorkerOptions: {},
  }));
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() { return {}; }
    async convertToBlob() { return new Blob(['RIFF1234WEBP'], { type: 'image/webp' }); }
  });
  vi.stubGlobal('Worker', class { terminate() {} });
  vi.stubGlobal('self', scope);
  try {
    await import('../thumbnailPack.worker');
    scope.onmessage({ data: { type: 'start', source: new Blob(['pdf']), paceBatches: true } });
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
    expect(getPage).toHaveBeenCalledOnce();
    expect(messages).toEqual([]);

    scope.onmessage({ data: { type: 'resume' } });
    await vi.waitFor(() => expect(messages).toEqual(['batch']));
    expect(getPage).toHaveBeenCalledTimes(50);

    scope.onmessage({ data: { type: 'pause' } });
    scope.onmessage({ data: { type: 'continue' } });
    await Promise.resolve();
    expect(getPage).toHaveBeenCalledTimes(50);

    scope.onmessage({ data: { type: 'resume' } });
    await vi.waitFor(() => expect(messages).toEqual(['batch', 'batch', 'done']));
    expect(getPage).toHaveBeenCalledTimes(51);
  } finally {
    vi.doUnmock('pdfjs-dist/legacy/build/pdf.mjs');
  }
});
