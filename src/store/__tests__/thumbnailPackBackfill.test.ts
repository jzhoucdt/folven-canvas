// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateAccountWork } from '../../db/accountSessionGuard';
import { type CachedDocument, inkDb, type SourceBlob } from '../../db/inkDb';
import { generateThumbnailPacks } from '../../pdf/thumbnailPackImport';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { multiWindowSync } from '../../sync/multiWindowSync';
import { createSyncOperation } from '../../sync/syncClient';
import { useCollabStore } from '../collabStore';
import { defaultReadingState, initialLibrary } from '../libraryState';
import {
  enqueueThumbnailPackBackfill,
  enqueueWorkspaceThumbnailBackfill,
  notifyPdfBlobCached,
  resetThumbnailPackBackfillForTest,
  scheduleStartupThumbnailPackBackfill,
  stopThumbnailPackBackfill,
  THUMBNAIL_PACK_BACKFILL_STARTUP_DELAY_MS,
} from '../thumbnailPackBackfill';
import { useInkStore } from '../useInkStore';

vi.mock('../../pdf/thumbnailPackImport', () => ({ generateThumbnailPacks: vi.fn() }));

const generate = vi.mocked(generateThumbnailPacks);
const immediate = { delayMs: 0, betweenPdfYieldMs: 0 };
const windowEvents: EventTarget = window;

function pdf(id: string, overrides: Partial<CachedDocument> = {}): CachedDocument {
  return {
    id, kind: 'pdf', title: id, folderId: null, tags: [], starred: false, pinned: false,
    trashedAt: null, coverDataUrl: null, sourceSha256: `${id}-source`, pageCount: 1, syncState: 'synced',
    readingState: { ...defaultReadingState }, lastOpenedAt: 0, createdAt: 1, updatedAt: 1,
    ...overrides,
  };
}

function thumbnailPack(): SourceBlob {
  return { sha256: 'thumbnail-pack', blob: new Blob(['encoded thumbnails']) };
}

async function cacheSource(doc: CachedDocument) {
  if (!doc.sourceSha256) throw new Error('PDF fixture needs a source hash');
  await inkDb.blobs.put({ sha256: doc.sourceSha256, blob: new Blob([doc.sourceSha256], { type: 'application/pdf' }) });
}

async function seed(docs: CachedDocument[], locallyCached = docs) {
  await inkDb.documents.bulkPut(docs);
  useInkStore.setState({ documents: docs });
  await Promise.all(locallyCached.map(cacheSource));
}

function pagehideCleanups() {
  return vi.mocked(windowEvents.removeEventListener).mock.calls.filter(([type]) => type === 'pagehide').length;
}

async function waitForDrain(expectedCleanups = 1) {
  await vi.waitFor(() => expect(pagehideCleanups()).toBe(expectedCleanups));
  expect(vi.getTimerCount()).toBe(0);
}

function pendingGeneration() {
  let finish!: (result: SourceBlob[]) => void;
  const result = new Promise<SourceBlob[]>((resolve) => { finish = resolve; });
  return { finish, result };
}

describe('PDF thumbnail pack backfill', () => {
  let visibilityState: DocumentVisibilityState;

  beforeEach(async () => {
    const nodeBuffer = 'node:buffer';
    vi.stubGlobal('Blob', (await import(nodeBuffer)).Blob);
    resetThumbnailPackBackfillForTest();
    resetWritingFreezeForTest();
    useInkStore.setState({ ...initialLibrary, libraryReady: true });
    useCollabStore.setState({ mode: 'idle' });
    visibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState);
    vi.spyOn(windowEvents, 'removeEventListener');
    vi.spyOn(multiWindowSync, 'publish').mockImplementation(() => {});
    generate.mockReset().mockResolvedValue([thumbnailPack()]);
    await inkDb.open();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(async () => {
    resetThumbnailPackBackfillForTest();
    resetWritingFreezeForTest();
    useCollabStore.setState({ mode: 'idle' });
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await inkDb.delete();
  });

  it('waits 20 seconds at startup, then saves the pack, updates the store and queues a coalesced document sync', async () => {
    const doc = pdf('cloud', { updatedAt: Date.now() + 30_000 });
    await seed([doc]);
    await inkDb.syncOps.put(createSyncOperation('documents', doc.id, doc.id, doc, doc.updatedAt));
    expect(THUMBNAIL_PACK_BACKFILL_STARTUP_DELAY_MS).toBe(20_000);
    scheduleStartupThumbnailPackBackfill({ betweenPdfYieldMs: 0 });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(generate).not.toHaveBeenCalled();
    expect(await inkDb.blobs.get('thumbnail-pack')).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await waitForDrain();

    const metadata = { pdfSha256: doc.sourceSha256, batches: ['thumbnail-pack'] };
    const saved = await inkDb.documents.get(doc.id);
    expect(saved).toMatchObject({ thumbnailPacks: metadata, syncState: 'unsynced', updatedAt: doc.updatedAt + 1 });
    expect(await (await inkDb.blobs.get('thumbnail-pack'))?.blob.text()).toBe('encoded thumbnails');
    expect(useInkStore.getState().documents).toEqual([saved]);
    expect(await inkDb.syncOps.count()).toBe(1);
    expect(await inkDb.syncOps.toArray()).toMatchObject([{
      action: 'put', collection: 'documents', entityId: doc.id, value: { syncState: 'unsynced', thumbnailPacks: metadata },
    }]);
    expect(multiWindowSync.publish).toHaveBeenCalledWith({ type: 'workspace-state-updated', workspaceId: doc.id });
    expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'application/pdf' }), expect.objectContaining({
      signal: expect.any(AbortSignal), pauseWhenWriting: true, pauseWhenHidden: true, paceBatches: true, beforeBatch: expect.any(Function),
    }));
  });

  it('saves packs locally for local-only PDFs, local-only sources and PDFs in local-only workspaces', async () => {
    const local = pdf('local', { syncState: 'local-only' });
    const localSource = pdf('local-source', { sourceLocalOnly: true });
    const parent = pdf('local-workspace', { kind: 'board', sourceSha256: null, syncState: 'local-only' });
    const child = pdf('child', { parentWorkspaceId: parent.id });
    await seed([local, localSource, parent, child], [local, localSource, child]);
    scheduleStartupThumbnailPackBackfill(immediate);
    await waitForDrain();

    expect(generate).toHaveBeenCalledTimes(3);
    expect(await inkDb.blobs.get('thumbnail-pack')).toBeDefined();
    expect(await inkDb.documents.bulkGet([local.id, localSource.id, child.id])).toMatchObject([
      { syncState: 'local-only', thumbnailPacks: { pdfSha256: local.sourceSha256, batches: ['thumbnail-pack'] } },
      { syncState: 'synced', thumbnailPacks: { pdfSha256: localSource.sourceSha256, batches: ['thumbnail-pack'] } },
      { syncState: 'local-only', thumbnailPacks: { pdfSha256: child.sourceSha256, batches: ['thumbnail-pack'] } },
    ]);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('skips uncached cloud-only PDFs without fetching them', async () => {
    const remote = pdf('remote', { syncState: 'cloud-only' });
    await seed([remote], []);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    scheduleStartupThumbnailPackBackfill(immediate);
    await waitForDrain();

    expect(fetch).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(await inkDb.documents.get(remote.id)).toEqual(remote);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('regenerates stale or empty packs and skips valid packs, trash and other accounts', async () => {
    const valid = pdf('valid', { thumbnailPacks: { pdfSha256: 'valid-source', batches: ['valid-pack'] } });
    const trashed = pdf('trashed', { trashedAt: 2 });
    const foreign = pdf('foreign', { ownerAccountId: 'dailyos:other-account' });
    const stale = pdf('stale', { thumbnailPacks: { pdfSha256: 'old-source', batches: ['old-pack'] } });
    const empty = pdf('empty', { thumbnailPacks: { pdfSha256: 'empty-source', batches: [] } });
    await seed([valid, trashed, foreign, stale, empty]);
    scheduleStartupThumbnailPackBackfill(immediate);
    await waitForDrain();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(await inkDb.documents.bulkGet([valid.id, trashed.id, foreign.id])).toEqual([valid, trashed, foreign]);
    expect(await inkDb.documents.bulkGet([stale.id, empty.id])).toMatchObject([
      { thumbnailPacks: { pdfSha256: stale.sourceSha256, batches: ['thumbnail-pack'] } },
      { thumbnailPacks: { pdfSha256: empty.sourceSha256, batches: ['thumbnail-pack'] } },
    ]);
  });

  it.each([
    ['blob download', (doc: CachedDocument) => notifyPdfBlobCached(`${doc.id}-source`, doc.id)],
    ['blob download by hash', (doc: CachedDocument) => notifyPdfBlobCached(`${doc.id}-source`)],
    ['workspace pin', (doc: CachedDocument) => enqueueWorkspaceThumbnailBackfill([doc.id])],
  ] as const)('queues backfill after %s', async (_trigger, notify) => {
    const doc = pdf('downloaded', { syncState: 'pinned-offline' });
    await seed([doc], []);
    await cacheSource(doc);
    notify(doc);
    expect(generate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForDrain();

    expect(generate).toHaveBeenCalledOnce();
    expect((await inkDb.documents.get(doc.id))?.thumbnailPacks?.pdfSha256).toBe(doc.sourceSha256);
  });

  it('runs one generator at a time and reuses its output for documents sharing the PDF', async () => {
    const first = pdf('first');
    const sameSource = pdf('first-copy', { sourceSha256: first.sourceSha256 });
    const second = pdf('second');
    await seed([first, sameSource, second], [first, second]);
    const firstGate = pendingGeneration();
    const secondGate = pendingGeneration();
    let active = 0;
    let maxConcurrent = 0;
    const order: string[] = [];
    const work = [firstGate, secondGate];
    generate.mockImplementation(async () => {
      const run = generate.mock.calls.length;
      order.push(`start ${run}`);
      active++;
      maxConcurrent = Math.max(active, maxConcurrent);
      const packs = await work[run - 1].result;
      active--;
      order.push(`finish ${run}`);
      return packs;
    });

    scheduleStartupThumbnailPackBackfill(immediate);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
    enqueueThumbnailPackBackfill({ docId: second.id }, immediate);
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(['start 1']);
    enterWritingFreeze();
    firstGate.finish([thumbnailPack()]);
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(['start 1', 'finish 1']);
    exitWritingFreeze(0);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    secondGate.finish([thumbnailPack()]);
    await waitForDrain();

    expect(maxConcurrent).toBe(1);
    expect(order).toEqual(['start 1', 'finish 1', 'start 2', 'finish 2']);
    expect((await inkDb.documents.bulkGet([first.id, sameSource.id, second.id])).map((doc) => doc?.thumbnailPacks?.pdfSha256))
      .toEqual([first.sourceSha256, first.sourceSha256, second.sourceSha256]);
  });

  it('waits for writing idle and tab visibility before scanning or starting a PDF', async () => {
    await seed([pdf('guarded')]);
    const scan = vi.spyOn(inkDb.documents, 'toArray');
    visibilityState = 'hidden';
    enterWritingFreeze();
    scheduleStartupThumbnailPackBackfill(immediate);
    await vi.advanceTimersByTimeAsync(100);
    expect(scan).not.toHaveBeenCalled();

    visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(100);
    expect(scan).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();

    visibilityState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    exitWritingFreeze(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(scan).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();

    visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await waitForDrain();
    expect(scan).toHaveBeenCalled();
    expect(generate).toHaveBeenCalledOnce();
  });

  it('discards the generated packs if the source changes before persistence', async () => {
    const doc = pdf('replaced');
    await seed([doc]);
    const gate = pendingGeneration();
    generate.mockReturnValueOnce(gate.result);
    scheduleStartupThumbnailPackBackfill(immediate);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());

    const replacement = { ...doc, sourceSha256: 'replacement-source' };
    await seed([replacement], []);
    gate.finish([thumbnailPack()]);
    await waitForDrain();

    expect(await inkDb.documents.get(doc.id)).toEqual(replacement);
    expect(useInkStore.getState().documents).toEqual([replacement]);
    expect(await inkDb.blobs.get('thumbnail-pack')).toBeUndefined();
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it.each(['empty result', 'error'] as const)('tries a failed PDF once per account session after an %s', async (failure) => {
    const corrupt = pdf('corrupt');
    await seed([corrupt]);
    if (failure === 'error') generate.mockRejectedValueOnce(new Error('PDF could not be opened'));
    else generate.mockResolvedValueOnce([]);

    scheduleStartupThumbnailPackBackfill(immediate);
    await waitForDrain();
    const good = pdf('good');
    await seed([corrupt, good], [good]);
    enqueueThumbnailPackBackfill({ docIds: [corrupt.id, good.id] }, immediate);
    await waitForDrain(2);

    expect(generate).toHaveBeenCalledTimes(2);
    expect(await inkDb.documents.get(corrupt.id)).toEqual(corrupt);
    expect((await inkDb.documents.get(good.id))?.thumbnailPacks?.pdfSha256).toBe(good.sourceSha256);
    invalidateAccountWork();
    scheduleStartupThumbnailPackBackfill(immediate);
    await waitForDrain(3);
    expect(generate).toHaveBeenCalledTimes(3);
    expect((await inkDb.documents.get(corrupt.id))?.thumbnailPacks?.pdfSha256).toBe(corrupt.sourceSha256);
  });

  it.each([
    ['account invalidation', invalidateAccountWork],
    ['explicit teardown', stopThumbnailPackBackfill],
    ['pagehide', () => window.dispatchEvent(new Event('pagehide'))],
    ['beforeunload', () => window.dispatchEvent(new Event('beforeunload'))],
  ] as const)('aborts on %s, ignores late generation results and lets the same PDF retry', async (_cause, cancel) => {
    const doc = pdf('in-flight');
    await seed([doc]);
    const gate = pendingGeneration();
    generate.mockReturnValueOnce(gate.result);
    scheduleStartupThumbnailPackBackfill(immediate);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
    const signal = generate.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);

    cancel();
    expect(signal?.aborted).toBe(true);
    expect(pagehideCleanups()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    gate.finish([thumbnailPack()]);
    await vi.advanceTimersByTimeAsync(0);

    expect(await inkDb.documents.get(doc.id)).toEqual(doc);
    expect(await inkDb.blobs.get('thumbnail-pack')).toBeUndefined();
    expect(await inkDb.syncOps.count()).toBe(0);
    expect(useInkStore.getState().documents).toEqual([doc]);

    enqueueThumbnailPackBackfill({ docId: doc.id }, immediate);
    await waitForDrain(2);
    expect(generate).toHaveBeenCalledTimes(2);
    expect((await inkDb.documents.get(doc.id))?.thumbnailPacks?.pdfSha256).toBe(doc.sourceSha256);
  });

  it.each([invalidateAccountWork, stopThumbnailPackBackfill])('clears the pending startup timer on %s', async (cancel) => {
    await seed([pdf('scheduled')]);
    scheduleStartupThumbnailPackBackfill();
    expect(vi.getTimerCount()).toBe(1);
    cancel();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(generate).not.toHaveBeenCalled();
  });

  it('removes the tab visibility listener when stopped while waiting for idle', async () => {
    await seed([pdf('hidden')]);
    visibilityState = 'hidden';
    const listen = vi.spyOn(document, 'addEventListener');
    const unlisten = vi.spyOn(document, 'removeEventListener');
    scheduleStartupThumbnailPackBackfill(immediate);
    await vi.waitFor(() => expect(listen.mock.calls.some(([type]) => type === 'visibilitychange')).toBe(true));

    stopThumbnailPackBackfill();
    const added = listen.mock.calls.filter(([type]) => type === 'visibilitychange').map(([, listener]) => listener);
    const removed = unlisten.mock.calls.filter(([type]) => type === 'visibilitychange').map(([, listener]) => listener);
    expect(removed).toEqual(expect.arrayContaining(added));
    expect(vi.getTimerCount()).toBe(0);

    visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(generate).not.toHaveBeenCalled();
  });

  it('never schedules a startup run in guest mode', async () => {
    useCollabStore.setState({ mode: 'guest' });
    scheduleStartupThumbnailPackBackfill(immediate);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(generate).not.toHaveBeenCalled();
  });
});
