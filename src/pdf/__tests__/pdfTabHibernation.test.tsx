// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb, type SourceBlob } from '../../db/inkDb';
import { useCollabStore } from '../../store/collabStore';
import { createDockGroup } from '../../store/dockLayout';
import { guestDockStorageKey, resetGuestDockOverride } from '../../store/guestDockLayout';
import { newDocument } from '../../store/library';
import { defaultReadingState } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { dockTabForResource, resolveStudyWorkspace, withDockLayout } from '../../store/workspaceModel';
import { PdfWorkspace } from '../PdfWorkspace';
import { loadPdf } from '../pdfLoader';
import { pdfRasterPool } from '../pdfRasterPool';
import {
  acquirePdfActivityLock,
  hasActivePdfJobs,
  type HibernatedPdfSnapshot,
  PDF_TAB_IDLE_HIBERNATE_MS,
  PdfTabHibernationManager,
  pdfTabHibernation,
  resetPdfTabHibernationForTests,
} from '../pdfTabHibernation';

vi.mock('../pdfLoader', () => ({ loadPdf: vi.fn() }));
vi.mock('../../canvas/InkCanvas', () => ({ InkCanvas: () => null }));

const docId = 'hibernation-test';
const previewDataUrl = 'data:image/jpeg;base64,AA==';
const initialZoom = 1.25;
const initialMargin = 42;
const source = { id: docId, name: 'Hibernation.pdf', bytes: new Uint8Array([1]) };
const noop = () => undefined;
const activityReasons = ['export', 'clip-capture', 'thumbnail-backfill', 'range-download'] as const;

function snapshot(): HibernatedPdfSnapshot {
  return {
    docId,
    page: 3,
    scrollTop: 1524.25,
    offsetRatio: 46.25 / 675,
    zoom: initialZoom,
    marginPx: initialMargin,
    pageCount: 7,
    previewDataUrl,
    previewPageWidth: 400,
    previewPageHeight: 540,
    hibernatedAt: Date.now(),
  };
}

function hooks() {
  return { captureSnapshot: vi.fn(snapshot), hibernate: vi.fn() };
}

async function advance(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  resetPdfTabHibernationForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PDF hibernation deadlines', () => {
  it('captures the reading snapshot once and hibernates at the default idle deadline', async () => {
    const manager = new PdfTabHibernationManager();
    const callbacks = hooks();
    const deadline = Date.now() + PDF_TAB_IDLE_HIBERNATE_MS;
    expect(PDF_TAB_IDLE_HIBERNATE_MS).toBe(60_000);
    manager.markActive(docId);
    manager.markBackground(docId, callbacks);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(manager.getState(docId)).toBe('background-warm');
    expect(callbacks.captureSnapshot).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    const saved = { ...snapshot(), hibernatedAt: deadline };
    expect(callbacks.captureSnapshot).toHaveBeenCalledOnce();
    expect(callbacks.hibernate).toHaveBeenCalledOnce();
    expect(manager.getState(docId)).toBe('hibernated');
    expect(manager.getSnapshot(docId)).toEqual(saved);
    expect(manager.markActive(docId)).toEqual(saved);
    expect(manager.getSnapshot(docId)).toEqual(saved);
    expect(manager.getState(docId)).toBe('active');
  });

  it('cancels the idle deadline when the tab becomes active at 59 seconds', async () => {
    const manager = new PdfTabHibernationManager();
    const callbacks = hooks();
    manager.markActive(docId);
    manager.markBackground(docId, callbacks);
    await vi.advanceTimersByTimeAsync(59_000);
    manager.markActive(docId);

    await vi.advanceTimersByTimeAsync(121_000);
    expect(callbacks.captureSnapshot).not.toHaveBeenCalled();
    expect(callbacks.hibernate).not.toHaveBeenCalled();
    expect(manager.getState(docId)).toBe('active');
  });

  it('keeps a split PDF warm while a second pane displays the same document', async () => {
    const manager = new PdfTabHibernationManager();
    const left = `left:${docId}`;
    const right = `right:${docId}`;
    const callbacks = hooks();
    manager.setVisiblePdfDocs(new Set([docId]));
    manager.markActive(left, docId);
    manager.markActive(right, docId);
    manager.markBackground(left, callbacks, undefined, docId);

    await vi.advanceTimersByTimeAsync(121_000);
    expect(callbacks.captureSnapshot).not.toHaveBeenCalled();
    expect(callbacks.hibernate).not.toHaveBeenCalled();
    expect(manager.getState(right)).toBe('active');
  });

  it.each(activityReasons)('waits for the last %s lock before hibernating', async (reason) => {
    const manager = new PdfTabHibernationManager();
    const callbacks = hooks();
    const releaseFirst = acquirePdfActivityLock(docId, reason);
    const releaseLast = acquirePdfActivityLock(docId, reason);
    const releaseUnrelated = acquirePdfActivityLock('other-pdf', reason);
    try {
      manager.markBackground(docId, callbacks);
      await vi.advanceTimersByTimeAsync(PDF_TAB_IDLE_HIBERNATE_MS);
      expect(manager.getState(docId)).toBe('background-warm');
      expect(callbacks.captureSnapshot).not.toHaveBeenCalled();
      expect(callbacks.hibernate).not.toHaveBeenCalled();

      releaseFirst();
      releaseFirst();
      await vi.advanceTimersByTimeAsync(0);
      expect(hasActivePdfJobs(docId)).toBe(true);
      expect(callbacks.hibernate).not.toHaveBeenCalled();

      releaseLast();
      await vi.advanceTimersByTimeAsync(0);
      expect(hasActivePdfJobs(docId)).toBe(false);
      expect(callbacks.hibernate).toHaveBeenCalledOnce();
      expect(manager.getState(docId)).toBe('hibernated');
    } finally {
      releaseFirst();
      releaseLast();
      releaseUnrelated();
    }
  });

  it.each(['activate', 'close'] as const)('cancels job-deferred hibernation on %s', async (action) => {
    const manager = new PdfTabHibernationManager({ idleMs: 50 });
    const callbacks = hooks();
    const release = acquirePdfActivityLock(docId, 'export');
    try {
      manager.markBackground(docId, callbacks);
      await vi.advanceTimersByTimeAsync(50);
      if (action === 'activate') manager.markActive(docId);
      else manager.clearTab(docId);
    } finally {
      release();
    }
    await vi.advanceTimersByTimeAsync(121_000);
    expect(callbacks.captureSnapshot).not.toHaveBeenCalled();
    expect(callbacks.hibernate).not.toHaveBeenCalled();
    expect(manager.getSnapshot(docId)).toBeUndefined();
  });
});

function fakePdf() {
  return {
    numPages: 7,
    getPage: vi.fn(async (pageNumber: number) => ({
      pageNumber,
      getViewport: ({ scale }: { scale: number }) => ({ width: 400 * scale, height: 540 * scale }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      cleanup: vi.fn(),
    })),
  };
}

function loadingTask(promise: Promise<ReturnType<typeof fakePdf>>) {
  const destroy = vi.fn(async () => undefined);
  return { task: { promise, destroy } as unknown as ReturnType<typeof loadPdf>, destroy };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function reader(isActiveTab: boolean, zoom = initialZoom, marginPx = initialMargin,
  onPageChange: (page: number, pageId: number) => void = noop, setZoom: (zoom: number) => void = noop) {
  return (
    <CanvasInteractionProvider onOpenPdf={noop}>
      <div hidden={!isActiveTab}>
        <PdfWorkspace source={source} zoom={zoom} setZoom={setZoom} registerFit={noop} onOpen={noop}
          readOnly embeddedInMultiPane isActiveTab={isActiveTab} isFocusedPane={isActiveTab}
          readingState={{ ...defaultReadingState, zoom, marginPx }} onPageChange={onPageChange} />
      </div>
    </CanvasInteractionProvider>
  );
}

describe('PDF workspace hibernation', () => {
  beforeEach(() => {
    vi.mocked(loadPdf).mockReset();
    useInkStore.setState({ ...useInkStore.getInitialState(), activePdfDocId: source.id, scratchpadOpen: false });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: noop, removeEventListener: noop }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: noop } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(previewDataUrl);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540);
  });

  it('keeps the same worker and viewport through a warm switch and never hibernates while active', async () => {
    const first = loadingTask(Promise.resolve(fakePdf()));
    vi.mocked(loadPdf).mockReturnValue(first.task);
    const view = render(reader(true));
    await act(async () => {});
    const viewport = screen.getByLabelText('PDF 阅读区');

    await advance(121_000);
    expect(first.destroy).not.toHaveBeenCalled();
    view.rerender(reader(false));
    await advance(59_000);
    view.rerender(reader(true));
    await advance(121_000);

    expect(first.destroy).not.toHaveBeenCalled();
    expect(loadPdf).toHaveBeenCalledOnce();
    expect(screen.getByLabelText('PDF 阅读区')).toBe(viewport);
    expect(view.container.querySelector('[data-pdf-hibernating="waking"]')).toBeNull();
  });

  it.each(['preview image', 'skeleton'] as const)('releases the worker and rasters, then keeps a %s while reopening the saved page', async (preview) => {
    if (preview === 'skeleton') {
      vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockImplementation(() => {
        throw new DOMException('Tainted canvas', 'SecurityError');
      });
    }
    const first = loadingTask(Promise.resolve(fakePdf()));
    const wake = deferred<ReturnType<typeof fakePdf>>();
    const reopened = loadingTask(wake.promise);
    vi.mocked(loadPdf).mockReturnValueOnce(first.task).mockReturnValueOnce(reopened.task);
    const onPageChange = vi.fn();
    const setZoom = vi.fn();
    const markBackground = vi.spyOn(pdfTabHibernation, 'markBackground');
    const view = render(reader(true, initialZoom, initialMargin, onPageChange));
    await act(async () => {});
    const viewport = screen.getByLabelText('PDF 阅读区');
    const scrollTop = 1524.25;
    viewport.scrollTop = scrollTop;
    fireEvent.scroll(viewport);
    await advance(20);
    expect(onPageChange).toHaveBeenLastCalledWith(3, 3);
    expect(pdfRasterPool.usage.retainedPixels).toBeGreaterThan(0);

    view.rerender(reader(false, initialZoom, initialMargin, onPageChange));
    await advance(PDF_TAB_IDLE_HIBERNATE_MS);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(view.container.querySelector('.pdf-page-raster')).toBeNull();
    expect(pdfRasterPool.usage.retainedPixels).toBe(0);
    const tabKey = markBackground.mock.lastCall?.[0];
    expect(tabKey).toBeDefined();
    expect(pdfTabHibernation.getSnapshot(tabKey!)).toMatchObject({
      page: 3,
      pageCount: 7,
      scrollTop,
      offsetRatio: expect.closeTo(46.25 / 675),
      zoom: initialZoom,
      marginPx: initialMargin,
    });

    view.rerender(reader(true, 1, 0, onPageChange, setZoom));
    await act(async () => {});
    expect(setZoom).toHaveBeenCalledExactlyOnceWith(initialZoom);
    expect(loadPdf).toHaveBeenCalledTimes(2);
    const waking = view.container.querySelector('[data-pdf-hibernating="waking"]');
    expect(waking).not.toBeNull();
    expect(waking?.textContent).toContain('第 3 页');
    if (preview === 'preview image') {
      expect(waking?.querySelector('img')?.getAttribute('src')).toBe(previewDataUrl);
    } else {
      expect(waking?.querySelector('.pdf-waking-skeleton')).not.toBeNull();
    }
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByLabelText('正在打开 PDF')).toBeNull();

    view.rerender(reader(true, initialZoom, 0, onPageChange, setZoom));
    await act(() => wake.resolve(fakePdf()));
    const restored = screen.getByLabelText('PDF 阅读区');
    const currentPage = restored.querySelector<HTMLElement>('[data-page="3"]');
    expect(view.container.querySelector('[data-pdf-hibernating="waking"]')).toBeNull();
    expect(restored.scrollTop).toBe(scrollTop);
    expect(onPageChange).toHaveBeenLastCalledWith(3, 3);
    expect(currentPage?.style.height).toBe('675px');
    expect(currentPage?.style.width).toBe('605px');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('preserves warm dock tabs, rereads a hibernated source, and cancels cleanup when a hidden dock tab closes', async () => {
    const { StudyWorkspaceView } = await import('../../components/StudyWorkspaceView');
    const first = { ...newDocument('pdf', 'Alpha chapter.pdf', 'dock-alpha'), sourceSha256: 'alpha-hash',
      coverDataUrl: previewDataUrl, pageCount: 7, readingState: { ...defaultReadingState, zoom: initialZoom, marginPx: initialMargin } };
    const second = { ...newDocument('pdf', 'Beta chapter.pdf', 'dock-beta'), parentWorkspaceId: first.id,
      sourceSha256: 'beta-hash', coverDataUrl: previewDataUrl, pageCount: 7 };
    const config = resolveStudyWorkspace(first, [first, second]);
    const group = createDockGroup('chapters', config.resources.filter(({ kind }) => kind === 'pdf')
      .map((resource) => dockTabForResource(resource, config)));
    const workspace = withDockLayout(config, group, group.id);
    const doc = { ...first, workspace };
    const documents = [doc, second];
    const shareToken = 'dock-hibernation-share';
    const layoutKey = guestDockStorageKey(doc.id, shareToken);
    useInkStore.setState({ documents });
    useCollabStore.setState({ mode: 'guest', workspaceId: doc.id, shareToken,
      serverUrl: 'https://sync.example.test', permission: 'view' });

    const reopenedBytes = deferred<ArrayBuffer>();
    const firstBlob = { arrayBuffer: vi.fn()
      .mockResolvedValueOnce(new Uint8Array([1]).buffer)
      .mockReturnValueOnce(reopenedBytes.promise) };
    const secondBlob = { arrayBuffer: vi.fn(async () => new Uint8Array([2]).buffer) };
    const sourceBlobs: { get(key: string): Promise<SourceBlob | undefined> } = inkDb.blobs;
    const readBlob = vi.spyOn(sourceBlobs, 'get').mockImplementation(async (sha) => {
      if (sha === first.sourceSha256) return { sha256: sha, blob: firstBlob as unknown as Blob };
      if (sha === second.sourceSha256) return { sha256: sha, blob: secondBlob as unknown as Blob };
    });
    vi.spyOn(inkDb.kv, 'get').mockResolvedValue(undefined);
    const alpha = loadingTask(Promise.resolve(fakePdf()));
    const beta = loadingTask(Promise.resolve(fakePdf()));
    const reopened = loadingTask(Promise.resolve(fakePdf()));
    vi.mocked(loadPdf).mockReturnValueOnce(alpha.task).mockReturnValueOnce(beta.task).mockReturnValueOnce(reopened.task);
    const markBackground = vi.spyOn(pdfTabHibernation, 'markBackground');

    const view = render(<CanvasInteractionProvider onOpenPdf={noop}>
      <StudyWorkspaceView doc={doc} documents={documents} readOnly allowedResourceIds={null} />
    </CanvasInteractionProvider>);
    const activeViewport = () => view.queryByLabelText('PDF 阅读区');
    const clickTab = async (name: string) => {
      const tab = view.getByRole('tab', { name });
      await act(async () => { fireEvent.click(tab); });
      expect(tab.getAttribute('aria-selected')).toBe('true');
    };
    try {
      await act(async () => { await import('../PdfWorkspace'); });
      const viewport = activeViewport()!;
      const scrollTop = 1524.25;
      expect(viewport).not.toBeNull();
      viewport.scrollTop = scrollTop;
      fireEvent.scroll(viewport);
      await advance(20);
      expect(viewport.querySelector('[data-page="3"]')?.getAttribute('aria-current')).toBe('page');

      await clickTab('Beta chapter');
      expect(viewport.isConnected).toBe(false);
      expect(activeViewport()).not.toBe(viewport);
      await advance(59_000);
      await clickTab('Alpha chapter');
      expect(activeViewport()).toBe(viewport);
      expect(activeViewport()?.scrollTop).toBe(scrollTop);
      expect(loadPdf).toHaveBeenCalledTimes(2);
      expect(firstBlob.arrayBuffer).toHaveBeenCalledOnce();
      expect(alpha.destroy).not.toHaveBeenCalled();

      await clickTab('Beta chapter');
      await advance(PDF_TAB_IDLE_HIBERNATE_MS);
      expect(alpha.destroy).toHaveBeenCalledOnce();
      expect(beta.destroy).not.toHaveBeenCalled();
      expect(viewport.isConnected).toBe(false);
      expect(firstBlob.arrayBuffer).toHaveBeenCalledOnce();

      await clickTab('Alpha chapter');
      expect(readBlob.mock.calls.filter(([key]) => key === first.sourceSha256)).toHaveLength(2);
      expect(firstBlob.arrayBuffer).toHaveBeenCalledTimes(2);
      expect(loadPdf).toHaveBeenCalledTimes(2);
      const waking = view.container.querySelector('[data-pdf-hibernating="waking"]');
      expect(waking?.textContent).toContain('第 3 页');
      expect(waking?.querySelector('img')?.getAttribute('src')).toBe(previewDataUrl);

      await act(() => reopenedBytes.resolve(new Uint8Array([3]).buffer));
      expect(loadPdf).toHaveBeenNthCalledWith(3, new Uint8Array([3]));
      const restoredViewport = activeViewport();
      expect(restoredViewport?.scrollTop).toBe(scrollTop);
      const restoredPage = restoredViewport?.querySelector<HTMLElement>('[data-page="3"]');
      expect(restoredPage?.getAttribute('aria-current')).toBe('page');
      expect(restoredPage?.style.height).toBe('675px');
      expect(restoredPage?.style.width).toBe('605px');
      expect(view.container.querySelector('[data-pdf-hibernating="waking"]')).toBeNull();

      await clickTab('Beta chapter');
      const tabKey = markBackground.mock.calls.slice().reverse().find((call) => call[3] === first.id)?.[0];
      expect(tabKey).toBeDefined();
      expect(pdfTabHibernation.getState(tabKey!)).toBe('background-warm');
      expect(restoredViewport?.isConnected).toBe(false);
      fireEvent.click(view.getByRole('button', { name: '关闭 Alpha chapter' }));
      expect(view.queryByRole('tab', { name: 'Alpha chapter' })).toBeNull();
      expect(pdfTabHibernation.getState(tabKey!)).toBeUndefined();
      expect(reopened.destroy).toHaveBeenCalledOnce();

      await advance(121_000);
      expect(pdfTabHibernation.getSnapshot(tabKey!)).toBeUndefined();
      expect(reopened.destroy).toHaveBeenCalledOnce();
      expect(beta.destroy).not.toHaveBeenCalled();
      expect(secondBlob.arrayBuffer).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      resetGuestDockOverride(layoutKey, workspace);
      useCollabStore.setState(useCollabStore.getInitialState(), true);
    }
  }, 20_000);
});
