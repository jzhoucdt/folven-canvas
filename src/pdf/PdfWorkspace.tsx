import { ArrowRight, BookOpen, FileUp, Grid2X2, LoaderCircle } from 'lucide-react';
import { ClipModeBanner, addDocumentClip } from '../components/DocumentClip';
import type { PDFDataRangeTransport, PDFDocumentProxy } from 'pdfjs-dist';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isEditing, useCanvasSurfaceCommands } from '../canvas/canvasInteraction';
import { createCameraMotionController, prefersReducedMotion, type CameraMotionController } from '../canvas/cameraMotion';
import { documentViewport, pauseFollowingViewport, publishRoomViewport, useDocumentFollow } from '../canvas/collabViewport';
import { useScrollPan } from '../canvas/useScrollPan';
import { computeWheelZoomScale, normalizeWheelDelta, ROUTED_WHEEL_EVENT, type WheelInput } from '../canvas/wheelRouter';
import { CompanionScratchpad, ScratchpadExpandTab } from '../components/CompanionScratchpad';
import { computePdfBarDodgeOffset, getPenWheelObstacle, rectsOverlap, subscribePenWheelObstacle, type PenWheelObstacle } from '../components/penWheelGeometryBus';
import { createScratchpadCameraMemory } from '../components/scratchpadCamera';
import { useSpatialLinkContext } from '../components/spatialLinkContext';
import { indexPdfPageAnchors, resolveAnchorJump, scratchpadPageIdOf, scratchpadTargetId, type ScratchpadAnchor } from '../components/scratchpadAnchors';
import { inkDb } from '../db/inkDb';
import { registerLiveViewportCapturer, useCollabStore } from '../store/collabStore';
import { openDockTarget } from '../store/library';
import { useTransferStore } from '../store/transferStore';
import { selectCanRedo, selectCanUndo, useInkStore } from '../store/useInkStore';
import type { BBox, CanvasTargetId, PaperConfig, PaperPattern, ReadingState, VirtualPdfPage } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { PdfPageFrame, type PageFrame, type PageSize } from './PdfPageFrame';
import { effectiveMarginPx } from './margin';
import { pdfRasterPool, PdfRasterPriority } from './pdfRasterPool';
import { registerPdfClipCaptureDocument } from './pdfClipCapture';
import { acquirePdfActivityLock, pdfTabHibernation, type HibernatedPdfSnapshot } from './pdfTabHibernation';
import { prepareRasterSource, registerPdfRasterSource } from './pdfRasterBackend';
import { createReadingPositionWriter, readingFocusPosition, readingOffsetRatio, restoreReadingScrollTop } from './readingPosition';
import { pageRenderWindow } from './pageRenderWindow';
import { listPdfPages, resolveActivePdfPage, VIRTUAL_PDF_PAGE_SIZE, type OrderedPdfPage } from './pdfPageOrder';
import { InkPdfRangeTransport } from './inkPdfRangeTransport';
import { createPdfPrefetch } from './pdfPrefetchController';
import type { loadPdf } from './pdfLoader';
import { loadPdfThumbnail } from './pdfThumbnail';
import { PdfThumbnailGrid } from './PdfThumbnailGrid';
import { clearPageFrameDrag, measureImportPage, startPageFrameDrag } from './canvasPageFrameImport';
import type { ImportPageSize } from './pageFrameImport';
import { upgradeLegacyClips } from './upgradeLegacyClips';
import './pdfWorkspace.css';

export interface PdfSource {
  id: string;
  name: string;
  bytes?: Uint8Array;
  rangeTransport?: PDFDataRangeTransport;
  fallbackDownload?: (signal?: AbortSignal) => Promise<Uint8Array>;
  sha256?: string;
}

interface PdfWorkspaceProps extends PdfDocumentOptions {
  source: PdfSource | null;
  isActiveTab?: boolean;
  hibernationDocumentId?: string;
  hibernatedPreview?: HibernatedPdfSnapshot | null;
  hibernationDelayMs?: number;
  onHibernate?: () => void;
  sourceStatus?: ReactNode;
  sourceUnavailable?: boolean;
  zoom: number;
  setZoom: (zoom: number) => void;
  registerFit: (fit: (() => void) | null) => void;
  onOpen: () => void;
  /** When true: hides internal CompanionScratchpad and floating 页面管理 button (pane header provides them). */
  embeddedInMultiPane?: boolean;
  /** Short label for the PDF resource, used in clip-mode toggle pill. */
  docLabel?: string;
  /** Called when the pane should become focused. */
  onFocusPane?: () => void;
  /** Called with 1-based page number and the stable page ID on each page navigation. */
  onPageChange?: (pageNumber: number, stablePageId: number) => void;
  /** Controlled organizer (页面管理) state — used by pane header button. */
  organizerOpen?: boolean;
  /** Called to toggle organizer state from outside (pane header). */
  onOrganizerChange?: () => void;
  /** Resolve clip destination target when in multi-pane context. */
  resolveClipTarget?: (sourceDocId: string, sourcePageId: number) => CanvasTargetId;
  /** Jump to a spatial link anchor in another pane. */
  onSpatialLinkJump?: (link: import('../types/ink').SpatialLink, remoteAnchor: import('../types/ink').SpatialAnchor) => void;
  /** Register a PDF region as a spatial link anchor. */
  onPdfLinkRegion?: (anchor: import('../types/ink').SpatialAnchor) => void;
}

interface PdfDocumentOptions {
  onOpenPageNotes?: () => void;
  readOnly?: boolean;
  paneId?: string;
  onClipSource?: (docId: string, page: number) => void;
  readingState?: ReadingState;
  onReadingStateChange?: (patch: Partial<ReadingState>) => void;
  onPageCount?: (count: number) => void;
  onCover?: (dataUrl: string) => void;
  virtualPages?: VirtualPdfPage[];
  hiddenPages?: readonly number[];
  onPdfPagesChange?: (next: PdfPagesSnapshot) => void;
  onVirtualPagesChange?: (pages: VirtualPdfPage[]) => void;
  onExportPages?: (logicalPages: number[]) => void;
  onImportPageFrames?: (docId: string, pages: readonly ImportPageSize[]) => Promise<void>;
  onShowImportCanvas?: () => Promise<void>;
  thumbnailConcurrency?: number;
  embeddedInMultiPane?: boolean;
  isFocusedPane?: boolean;
  organizerOpen?: boolean;
  onOrganizerChange?: () => void;
  onPageChange?: (pageNumber: number, stablePageId: number) => void;
}

interface LoadedPdf {
  pdf: PDFDocumentProxy;
  firstPageSize: PageSize;
  range?: InkPdfRangeTransport;
  measured: Map<number, PageSize>;
  sizeKey?: string;
}

interface PdfLoadTask {
  task: ReturnType<typeof loadPdf>;
  range?: PDFDataRangeTransport;
  releaseRaster?: () => void;
}

function destroyPdfTask(resource: PdfLoadTask) {
  resource.range?.abort();
  resource.releaseRaster?.();
  return resource.task.destroy().catch(() => undefined);
}

// PDF.js can reject new loading tasks while its shared worker port is being torn down.
const hibernationTeardowns = new Set<ReturnType<typeof destroyPdfTask>>();

function guardRangeDownloads(range: InkPdfRangeTransport, docId: string) {
  const pending = new Map<number, Array<() => void>>();
  const request = range.requestDataRange.bind(range);
  const deliver = range.onDataRange.bind(range);
  const abort = range.abort.bind(range);
  let aborted = false;
  range.onDataRange = (begin, chunk) => {
    const releases = pending.get(begin);
    const release = releases?.shift();
    if (!releases?.length) pending.delete(begin);
    try {
      deliver(begin, chunk);
    } finally {
      if (release) queueMicrotask(release);
    }
  };
  range.requestDataRange = (begin, end) => {
    if (aborted) return;
    const releases = pending.get(begin) ?? [];
    releases.push(acquirePdfActivityLock(docId, 'range-download'));
    pending.set(begin, releases);
    request(begin, end);
  };
  range.abort = () => {
    aborted = true;
    abort();
    // A failed range can hand off to the full download before releasing the failed requests.
    for (const releases of pending.values()) for (const release of releases) queueMicrotask(release);
    pending.clear();
  };
  return range;
}

function capturePagePreview(canvas?: HTMLCanvasElement | null): string | undefined {
  if (!canvas?.width || !canvas.height) return;
  const scale = Math.min(1, 480 / Math.max(canvas.width, canvas.height));
  const preview = document.createElement('canvas');
  try {
    preview.width = Math.max(1, Math.round(canvas.width * scale));
    preview.height = Math.max(1, Math.round(canvas.height * scale));
    const context = preview.getContext('2d');
    if (!context) return;
    context.drawImage(canvas, 0, 0, preview.width, preview.height);
    const dataUrl = preview.toDataURL('image/webp', 0.72);
    if (dataUrl.startsWith('data:image/') && dataUrl.length <= 180_000) return dataUrl;
  } catch {
    // Tainted or unavailable canvases can use the stored document cover instead.
  } finally {
    preview.width = 0;
    preview.height = 0;
  }
}

function PdfWakePreview({ snapshot }: { snapshot: HibernatedPdfSnapshot }) {
  const width = snapshot.previewPageWidth || 595;
  const height = snapshot.previewPageHeight || 842;
  return <div className="pdf-hibernated-preview" data-pdf-hibernating="waking" role="status">
    <div className="pdf-waking-skeleton" style={{ aspectRatio: width / height, width: `min(80cqw, 480px, ${60 * width / height}cqh)` }} aria-hidden="true">
      {snapshot.previewDataUrl && <img src={snapshot.previewDataUrl} alt="" />}
    </div>
    <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-waking-indicator">正在恢复第 {snapshot.page} 页…</LiquidSurface>
  </div>;
}

function requiresPdfPassword(error: unknown) {
  return error instanceof Error && error.name === 'PasswordException';
}

const pdfStreamError = '云端连接中断，部分页面暂时无法加载';

const recentPageSizes = new Map<string, ReadonlyMap<number, PageSize>>();

interface Layout {
  frames: PageFrame[];
  width: number;
  height: number;
}

interface ScrollState {
  top: number;
  left: number;
  width: number;
  height: number;
  zoom: number;
}

interface ScrollAnchor {
  pageId: number;
  xInPage: number;
  yInPage: number;
  mouseX: number;
  mouseY: number;
}

interface PdfPagesSnapshot {
  virtualPages: VirtualPdfPage[];
  hiddenPages: number[];
}

interface LocalPageHistoryEntry {
  before: PdfPagesSnapshot;
  after: PdfPagesSnapshot;
}

const emptyVirtualPages: VirtualPdfPage[] = [];
const emptyHiddenPages: number[] = [];
const pageGap = 42;
const sideInset = 20;
const scrollIdleMs = 150;
const pageLockMs = 650;
const minimumZoom = 0.1;
const maximumZoom = 5;
const clampZoom = (zoom: number) => Math.max(minimumZoom, Math.min(maximumZoom, zoom));

function pageScrollTop(frame: PageFrame, height: number): number {
  return Math.max(0, frame.top - Math.max(pageGap / 2, (height - frame.height) / 2));
}

function pageAt(layout: Layout, y: number): number {
  let low = 0;
  let high = layout.frames.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const frame = layout.frames[middle];
    if (frame.top + frame.height + pageGap / 2 < y) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function createLayout(pages: readonly OrderedPdfPage[], defaultSize: PageSize, measured: ReadonlyMap<number, PageSize>, zoom: number, margin: number, firstPageTop = pageGap): Layout {
  let top = firstPageTop;
  let widest = 0;
  const frames = pages.map(({ id, paper }) => {
    const page = paper ? VIRTUAL_PDF_PAGE_SIZE : measured.get(id) ?? defaultSize;
    const contentWidth = page.width * zoom;
    const contentHeight = page.height * zoom;
    const frame = { top, contentWidth, contentHeight, width: contentWidth + margin * 2, height: contentHeight };
    top += frame.height + pageGap;
    widest = Math.max(frame.width, widest);
    return frame;
  });
  return { frames, width: widest + sideInset * 2, height: top - pageGap / 2 };
}

export const PdfWorkspace = memo(function PdfWorkspace({ source, zoom, setZoom, registerFit, onOpen,
  embeddedInMultiPane, isFocusedPane = true, docLabel, onFocusPane, onPageChange, organizerOpen, onOrganizerChange,
  isActiveTab = true, hibernationDocumentId, hibernatedPreview, hibernationDelayMs, onHibernate, sourceStatus, sourceUnavailable,
  resolveClipTarget, onSpatialLinkJump, onPdfLinkRegion, readOnly = false, ...options }: PdfWorkspaceProps) {
  const [load, setLoad] = useState<{
    source: PdfSource; loaded?: LoadedPdf; error?: string; recoverable?: boolean; streamError?: string;
  } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const handleReconnect = useCallback(() => setRetryNonce((n) => n + 1), []);
  const activeTask = useRef<PdfLoadTask | null>(null);
  const activeTaskSource = useRef<PdfSource | null>(null);
  const activeLoading = useRef<AbortController | null>(null);
  const loadedForFocus = useRef<LoadedPdf | null>(null);
  const instanceId = useId();
  const docId = source?.id ?? hibernationDocumentId ?? hibernatedPreview?.docId;
  const tabKey = docId && `${instanceId}:${docId}`;
  const captureViewport = useRef<(() => HibernatedPdfSnapshot) | null>(null);
  const [sleepingTab, setSleepingTab] = useState<string>();
  const [wakeSnapshot, setWakeSnapshot] = useState<HibernatedPdfSnapshot | null>(null);
  const appliedPreview = useRef<HibernatedPdfSnapshot | null>(null);
  const sleeping = tabKey !== undefined && sleepingTab === tabKey;
  const waking = isActiveTab && wakeSnapshot?.docId === docId ? wakeSnapshot : null;
  const lastUsed = useRef({ zoom, setZoom, onHibernate, readingState: options.readingState });
  useLayoutEffect(() => {
    lastUsed.current = { zoom, setZoom, onHibernate, readingState: options.readingState };
  });
  useLayoutEffect(() => {
    if (tabKey) return () => pdfTabHibernation.clearTab(tabKey);
  }, [tabKey]);
  useLayoutEffect(() => {
    if (!tabKey || !docId) return;
    if (isActiveTab) {
      const supplied = hibernatedPreview?.docId === docId && hibernatedPreview !== appliedPreview.current
        ? hibernatedPreview : null;
      if (supplied) appliedPreview.current = supplied;
      const saved = pdfTabHibernation.markActive(tabKey, docId) ?? supplied;
      if (sleeping) setSleepingTab(undefined);
      if (saved?.docId === docId) {
        setWakeSnapshot(saved);
        if (lastUsed.current.zoom !== saved.zoom) lastUsed.current.setZoom(saved.zoom);
      }
      return;
    }
    if (sleeping) return;
    pdfTabHibernation.markBackground(tabKey, {
      captureSnapshot: () => {
        if (captureViewport.current) return captureViewport.current();
        const saved = pdfTabHibernation.getSnapshot(tabKey);
        if (saved) return { ...saved, hibernatedAt: Date.now() };
        const reading = lastUsed.current.readingState;
        const document = useInkStore.getState().documents.find(({ id }) => id === docId);
        return {
          docId, page: reading?.page ?? 1, scrollTop: reading?.scrollY ?? 0, offsetRatio: reading?.offsetRatio,
          zoom: lastUsed.current.zoom, marginPx: effectiveMarginPx(reading, useInkStore.getState().pdfMarginPx),
          pageCount: document?.pageCount, previewDataUrl: document?.coverDataUrl, hibernatedAt: Date.now(),
        };
      },
      hibernate: () => {
        activeLoading.current?.abort();
        activeLoading.current = null;
        const active = activeTask.current;
        activeTask.current = null;
        activeTaskSource.current = null;
        loadedForFocus.current = null;
        setLoad(null);
        setWakeSnapshot(null);
        setSleepingTab(tabKey);
        lastUsed.current.onHibernate?.();
        if (active) {
          const teardown = destroyPdfTask(active);
          hibernationTeardowns.add(teardown);
          return teardown.then(() => { hibernationTeardowns.delete(teardown); });
        }
      },
    }, hibernationDelayMs, docId);
  }, [tabKey, docId, isActiveTab, sleeping, hibernationDelayMs, hibernatedPreview]);
  useLayoutEffect(() => {
    if (sleeping) pdfRasterPool.evictToBytes(0);
  }, [sleeping]);
  const finishWake = useCallback(() => {
    if (tabKey) pdfTabHibernation.clearSnapshot(tabKey);
    setWakeSnapshot(null);
  }, [tabKey]);
  useEffect(() => {
    if (!source || !isActiveTab || (embeddedInMultiPane && !isFocusedPane)) return;
    const state = useInkStore.getState();
    if (state.activePdfDocId !== source.id) state.setActivePdf(source.name, source.id, loadedForFocus.current?.pdf.numPages);
  }, [source, embeddedInMultiPane, isFocusedPane, isActiveTab]);
  useEffect(() => () => {
    const active = activeTask.current;
    activeTask.current = null;
    if (active) void destroyPdfTask(active);
  }, []);
  useEffect(() => {
    setLoad((previous) => previous?.source === source && previous.loaded ? { source, loaded: previous.loaded } : null);
    if (activeTask.current && activeTaskSource.current !== source) {
      void destroyPdfTask(activeTask.current);
      activeTask.current = null;
      activeTaskSource.current = null;
    }
    if (!source || sleeping) return;
    const controller = new AbortController();
    activeLoading.current = controller;
    const range = source.rangeTransport instanceof InkPdfRangeTransport
      ? guardRangeDownloads(source.rangeTransport.fork(), source.id) : source.rangeTransport;
    const isRangeSource = range instanceof InkPdfRangeTransport;
    let opened = false;
    let pendingTask: PdfLoadTask | undefined;
    const destroyPendingTask = () => {
      const pending = pendingTask;
      pendingTask = undefined;
      if (pending) return destroyPdfTask(pending);
    };
    async function loadSource(input: Uint8Array | PDFDataRangeTransport, start: typeof loadPdf) {
      while (hibernationTeardowns.size) {
        await Promise.all(hibernationTeardowns);
        controller.signal.throwIfAborted();
      }
      controller.signal.throwIfAborted();
      // pdf.js transfers the input buffer to its worker. Sibling panes reuse the original.
      const resource: PdfLoadTask = {
        task: start(input instanceof Uint8Array ? input.slice() : input),
        range: input instanceof Uint8Array ? undefined : input,
      };
      pendingTask = resource;
      const pdf = await resource.task.promise;
      controller.signal.throwIfAborted();
      const firstPage = await pdf.getPage(1);
      controller.signal.throwIfAborted();
      const raster = input instanceof Uint8Array ? prepareRasterSource(input) : undefined;
      if (raster) resource.releaseRaster = registerPdfRasterSource(pdf, raster);
      return { pdf, firstPage, resource };
    }
    const fallback = async (error: unknown, start: typeof loadPdf) => {
      if (!range || !source.fallbackDownload || controller.signal.aborted || requiresPdfPassword(error)) throw error;
      const release = acquirePdfActivityLock(source.id, 'range-download');
      try {
        if (!opened) {
          range.abort();
          await destroyPendingTask();
        }
        controller.signal.throwIfAborted();
        const bytes = await source.fallbackDownload(controller.signal);
        await show(await loadSource(bytes, start));
      } finally {
        release();
      }
    };
    const show = async ({ pdf, firstPage, resource }: Awaited<ReturnType<typeof loadSource>>) => {
      if (controller.signal.aborted) return;
      const { width, height } = firstPage.getViewport({ scale: 1 });
      firstPage.cleanup?.();
      const sizeKey = source.sha256 ? `pdf-page-sizes:${source.sha256}` : undefined;
      const cached = sizeKey ? recentPageSizes.get(sizeKey) ??
        (await inkDb.kv.get(sizeKey).catch(() => undefined))?.value as Map<number, PageSize> | undefined : undefined;
      if (controller.signal.aborted) return;
      const measured = new Map(cached instanceof Map ? cached : []);
      measured.set(1, { width, height });
      const previous = activeTask.current;
      activeTask.current = resource;
      activeTaskSource.current = source;
      pendingTask = undefined;
      const transport = resource.range instanceof InkPdfRangeTransport ? resource.range : undefined;
      registerPdfClipCaptureDocument(pdf, source.id);
      setLoad({ source, loaded: { pdf, range: transport, firstPageSize: { width, height }, measured, sizeKey } });
      if (previous) void destroyPdfTask(previous);
    };
    void (async () => {
      const input = range ?? source.bytes;
      if (!input) throw new Error('Missing PDF source');
      const { loadPdf } = await import('./pdfLoader');
      controller.signal.throwIfAborted();
      if (isRangeSource) {
        const release = acquirePdfActivityLock(source.id, 'range-download');
        try {
          const opening = loadSource(input, loadPdf);
          const result = await Promise.race([opening.then((pdf) => ({ pdf })), range.failure.then((error) => ({ error }))])
            .catch((error: unknown) => ({ error }));
          if ('error' in result) {
            await fallback(result.error, loadPdf);
            return;
          }
          await show(result.pdf);
          opened = true;
        } finally {
          release();
        }
        await fallback(await range.failure, loadPdf);
      } else {
        try {
          await show(await loadSource(input, loadPdf));
        } catch (error) {
          await fallback(error, loadPdf);
        }
      }
    })().catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (!opened) range?.abort();
      void destroyPendingTask();
      const requiresPassword = requiresPdfPassword(error);
      const recoverable = isRangeSource && !requiresPassword;
      setLoad((previous) => {
        if (isRangeSource && previous?.source === source && previous.loaded) {
          return { source, loaded: previous.loaded, streamError: pdfStreamError };
        }
        const message = requiresPassword ? '这份 PDF 需要密码，请打开已解锁的文件。'
          : recoverable ? '云端 PDF 连接中断，请重试连接。' : '无法打开 PDF，请重新选择文件。';
        return { source, error: message, recoverable };
      });
    });
    return () => {
      if (activeLoading.current === controller) activeLoading.current = null;
      controller.abort(new Error('已关闭文档'));
      if (!opened && activeTask.current?.range !== range) range?.abort();
      void destroyPendingTask();
    };
  // retryNonce deliberately restarts this effect with the same source.
  }, [source, retryNonce, sleeping]);

  const current = load?.source === source ? load : null;
  useLayoutEffect(() => {
    if (!isActiveTab || !isFocusedPane || !current) return;
    const message = current.error ?? current.streamError;
    if (!message) return;
    const pdfOpenError = { documentId: current.source.id, sha256: current.source.sha256, message };
    useTransferStore.setState({ pdfOpenError });
    return () => {
      if (useTransferStore.getState().pdfOpenError === pdfOpenError) useTransferStore.setState({ pdfOpenError: null });
    };
  }, [current, isFocusedPane, isActiveTab]);
  const loaded = sleeping ? undefined : current?.loaded;
  loadedForFocus.current = loaded ?? null;
  const loadedPdf = loaded?.pdf;
  const sourceId = source?.id;
  useEffect(() => {
    if (!loadedPdf || !sourceId || readOnly) return;
    const controller = new AbortController();
    const release = acquirePdfActivityLock(sourceId, 'clip-capture');
    void upgradeLegacyClips(loadedPdf, sourceId, controller.signal).finally(release);
    return () => controller.abort();
  }, [loadedPdf, readOnly, sourceId]);
  if (sleeping && !isActiveTab) return null;
  const preview = waking && <PdfWakePreview snapshot={waking} />;
  if (source && loaded) return <PdfDocumentViewport key={source.id} {...{ source, loaded, setZoom, registerFit }} {...options}
    zoom={waking?.zoom ?? zoom} captureViewport={captureViewport} isActiveTab={isActiveTab}
    wakeSnapshot={waking} onWakeReady={finishWake} wakePreview={preview}
    readOnly={readOnly} streamError={current?.streamError} onReconnect={handleReconnect}
    embeddedInMultiPane={embeddedInMultiPane} isFocusedPane={isActiveTab && isFocusedPane} docLabel={docLabel} onFocusPane={onFocusPane} onPageChange={onPageChange}
    organizerOpen={organizerOpen} onOrganizerChange={onOrganizerChange}
    resolveClipTarget={resolveClipTarget} onSpatialLinkJump={onSpatialLinkJump} onPdfLinkRegion={onPdfLinkRegion} />;
  if (preview && !current?.error && !sourceUnavailable) return <div className="pdf-workspace">{preview}</div>;
  if (!source && sourceStatus) return sourceStatus;
  const loading = Boolean(source && !current?.error);
  return <div className="pdf-empty">
    {loading ? <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-empty-mark" role="status" aria-label="正在打开 PDF"><LoaderCircle className="pdf-spinner" size={23} strokeWidth={1.5} aria-hidden="true" /></LiquidSurface> : <div className="pdf-empty-body">
      <LiquidSurface tier="control" className="pdf-empty-mark"><BookOpen size={23} strokeWidth={1.5} aria-hidden="true" /></LiquidSurface>
      <h1>PDF 精读</h1>
      {current?.error && <p role="alert">{current.error}</p>}
      {(current?.recoverable || !readOnly) && <div className="pdf-empty-actions">
        {current?.recoverable && <button type="button" className="pdf-open-button" onClick={handleReconnect}>重新连接</button>}
        {!readOnly && <button type="button" className={current?.recoverable ? undefined : 'pdf-open-button'} onClick={onOpen}>
          <FileUp size={16} strokeWidth={1.5} aria-hidden="true" />打开 PDF
        </button>}
      </div>}
    </div>}
  </div>;
});

function PdfDocumentViewport({ source, loaded, zoom, setZoom, registerFit, onClipSource, readingState, onReadingStateChange,
  onPageCount, onCover, virtualPages: suppliedVirtualPages, hiddenPages: suppliedHiddenPages, onPdfPagesChange,
  onVirtualPagesChange, onExportPages, onImportPageFrames, onShowImportCanvas,
  thumbnailConcurrency = 3, readOnly = false, paneId,
  embeddedInMultiPane = false, isFocusedPane = true, docLabel, onFocusPane, onPageChange, onOpenPageNotes, organizerOpen: externalOrganizerOpen,
  onOrganizerChange, resolveClipTarget, onSpatialLinkJump: _onSpatialLinkJump, onPdfLinkRegion: _onPdfLinkRegion,
  streamError, onReconnect, captureViewport, isActiveTab, wakeSnapshot, onWakeReady, wakePreview }:
  Pick<PdfWorkspaceProps, 'zoom' | 'setZoom' | 'registerFit'> & PdfDocumentOptions & { source: PdfSource; loaded: LoadedPdf } & {
    docLabel?: string; onFocusPane?: () => void;
    streamError?: string; onReconnect: () => void;
    captureViewport: { current: (() => HibernatedPdfSnapshot) | null };
    isActiveTab: boolean;
    wakeSnapshot: HibernatedPdfSnapshot | null;
    onWakeReady: () => void;
    wakePreview: ReactNode;
    resolveClipTarget?: (sourceDocId: string, sourcePageId: number) => CanvasTargetId;
    onSpatialLinkJump?: (link: import('../types/ink').SpatialLink, remoteAnchor: import('../types/ink').SpatialAnchor) => void;
    onPdfLinkRegion?: (anchor: import('../types/ink').SpatialAnchor) => void;
  }) {
  const preferredMargin = useInkStore((state) => effectiveMarginPx(readingState, state.pdfMarginPx));
  const [restoredMargin, setRestoredMargin] = useState(wakeSnapshot?.marginPx);
  const wakeMarginPreference = useRef(preferredMargin);
  const marginPx = preferredMargin === wakeMarginPreference.current ? restoredMargin ?? preferredMargin : preferredMargin;
  useLayoutEffect(() => {
    if (preferredMargin !== wakeMarginPreference.current) setRestoredMargin(undefined);
  }, [preferredMargin]);
  const wheelZoomSensitivity = useInkStore((state) => state.workspaceSettings.wheelZoomSensitivity);
  const scratchpadOpen = useInkStore((state) => !embeddedInMultiPane && state.scratchpadOpen);
  const pinnedPageId = useInkStore((state) => embeddedInMultiPane ? null : state.scratchpadPinnedPageId);
  const standalonePage = useInkStore((state) => embeddedInMultiPane ? null : state.pdfCurrentPage);
  const document = useInkStore((state) => state.documents.find(({ id }) => id === source.id));
  const parentWorkspaceId = document?.parentWorkspaceId;
  const historyWorkspaceId = parentWorkspaceId ?? source.id;
  const [localHiddenPages, setLocalHiddenPages] = useState<number[]>();
  const virtualPages = (!readOnly && document ? document.virtualPages : suppliedVirtualPages) ?? emptyVirtualPages;
  const hiddenPages = (!readOnly && document ? document.hiddenPages : localHiddenPages ?? suppliedHiddenPages) ?? emptyHiddenPages;
  const canEditPages = !readOnly && Boolean(document || onPdfPagesChange || onVirtualPagesChange);
  const pages = useMemo(() => listPdfPages(loaded.pdf.numPages, virtualPages, hiddenPages), [loaded.pdf.numPages, virtualPages, hiddenPages]);
  const [embeddedPage, setEmbeddedPage] = useState(wakeSnapshot?.page ?? readingState?.page ?? 1);
  const requestedPage = useRef(standalonePage ?? embeddedPage);
  requestedPage.current = standalonePage ?? embeddedPage;
  const currentPage = Math.max(1, Math.min(requestedPage.current, pages.length));
  const activePageId = pages[currentPage - 1]?.id;
  const prefetch = useMemo(() => loaded.range && createPdfPrefetch(pages, loaded.pdf, loaded.range), [loaded, pages]);
  useEffect(() => {
    if (!prefetch || !isFocusedPane) return;
    prefetch.onPageChange(currentPage);
    return () => prefetch.dispose();
  }, [prefetch, currentPage, isFocusedPane]);
  const historyTarget = activePageId === undefined ? undefined : `pdf-page:${source.id}:${activePageId}` as const;
  const storeCanUndo = useInkStore((state) => Boolean(document && selectCanUndo(state, historyTarget, historyWorkspaceId)));
  const storeCanRedo = useInkStore((state) => Boolean(document && selectCanRedo(state, historyTarget, historyWorkspaceId)));
  const jump = useInkStore((state) => {
    const request = state.pdfJumpRequest;
    if (!request) return null;
    if (request.paneId && request.paneId !== paneId) return null;
    if (request.docId) return request.docId === source.id ? request : null;
    return !embeddedInMultiPane || (isFocusedPane && state.activePdfDocId === source.id) ? request : null;
  });
  const clips = useInkStore(useShallow((state) => {
    const entries: typeof state.clipsByTarget = {};
    const docTarget = `pdf-scratch-doc:${source.id}`;
    for (const targetId of Object.keys(state.clipsByTarget) as CanvasTargetId[]) {
      if (targetId === docTarget || scratchpadPageIdOf(targetId, source.id) !== null) entries[targetId] = state.clipsByTarget[targetId];
    }
    return entries;
  }));
  const clipMode = useInkStore((state) => !readOnly && state.clipMode);
  const pdfLinkMode = useInkStore((state) => state.pdfLinkMode);
  const linkContext = useSpatialLinkContext();
  const draftInWorkspace = useInkStore((state) => Boolean(state.linkingDraft && state.linkingDraft.workspaceId === linkContext?.workspaceId));
  // Picking a link endpoint: explicit 牵线 mode while clipping, or any active draft in this workspace.
  const linkMode = !readOnly && Boolean(linkContext) && ((clipMode && pdfLinkMode === 'link')
    || draftInWorkspace);
  const { getCanvasCenter, getCanvasCamera, getActiveTarget, isWriting, setActiveTarget, revealSearchResult, notify } = useCanvasSurfaceCommands();
  const callbacks = useRef({ onPageCount, onCover, onReadingStateChange, onPageChange, onClipSource });
  callbacks.current = { onPageCount: readOnly ? undefined : onPageCount, onCover: readOnly ? undefined : onCover,
    onReadingStateChange, onPageChange, onClipSource };
  const readingWriter = useRef<ReturnType<typeof createReadingPositionWriter> | null>(null);
  if (!readingWriter.current) readingWriter.current = createReadingPositionWriter((patch) => callbacks.current.onReadingStateChange?.(patch));
  const changePageReadingState = useCallback((patch: Partial<ReadingState>) => {
    if (patch.marginPx !== undefined) setRestoredMargin(undefined);
    const write = callbacks.current.onReadingStateChange;
    if (write) write(patch);
    else if (patch.marginPx !== undefined) useInkStore.getState().setPdfMarginPx(patch.marginPx);
  }, []);
  const [liveMarginPx, setLiveMarginPx] = useState<number | null>(null);
  const liveMarginRef = useRef<number | null>(null);
  const suppressMarginScrollPublish = useRef(false);
  liveMarginRef.current = liveMarginPx;
  const workspaceId = linkContext?.workspaceId;
  const targetPrefix = `pdf-page:${source.id}:`;
  const roomConnected = useCollabStore((state) => state.workspaceId === workspaceId && state.connectionStatus === 'connected');
  const follow = useCollabStore((state) => isActiveTab && state.workspaceId === workspaceId &&
    state.followedViewport?.activeTargetId.startsWith(targetPrefix) ? state.followedViewport : null);
  const focused = useRef(isFocusedPane);
  focused.current = isFocusedPane;
  const clipTarget = useRef(resolveClipTarget);
  clipTarget.current = resolveClipTarget;
  const workspaceRef = useRef<HTMLDivElement>(null);
  const scrollStageRef = useRef<HTMLDivElement>(null);
  const quickJumpRef = useRef<HTMLElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const isPanning = useRef(false);
  const organizerButton = useRef<HTMLButtonElement>(null);
  const [organizer, setOrganizer] = useState(false);
  const organizerOpen = externalOrganizerOpen !== undefined ? externalOrganizerOpen : organizer;
  const annotated = useInkStore(useShallow((state) => {
    const ids = new Set<number>();
    if (!organizerOpen) return ids;
    const prefix = `pdf-page:${source.id}:`;
    for (const collection of [state.strokesByTarget, state.notesByTarget, state.imagesByTarget, state.clipsByTarget,
      state.docRefsByTarget, state.pageFramesByTarget]) {
      for (const target of Object.keys(collection) as CanvasTargetId[]) {
        if (target.startsWith(prefix) && collection[target].length) ids.add(Number(target.slice(prefix.length)));
      }
    }
    return ids;
  }));
  const toggleOrganizer = useCallback(() => {
    if (onOrganizerChange) onOrganizerChange();
    else setOrganizer((open) => !open);
  }, [onOrganizerChange]);
  // Page 1 must clear the floating 页面管理 pill at any UI scale. Standalone: pill top 12px + 30px height
  // = 42px plus breathing room; embedded: the pane header hosts the button, so only the label needs clearance.
  const firstPageTop = embeddedInMultiPane ? 44 : 82;
  const [measured, setMeasured] = useState<ReadonlyMap<number, PageSize>>(loaded.measured);
  const [scroll, setScroll] = useState<ScrollState>({ top: 0, left: 0, width: 0, height: 0, zoom });
  const [isScrolling, setIsScrolling] = useState(false);
  const [jumpInput, setJumpInput] = useState<string | null>(null);
  const [pulse, setPulse] = useState<{ page: number; nonce: number; bbox?: BBox } | null>(null);
  const [localHistory, setLocalHistory] = useState<{ undo: LocalPageHistoryEntry[]; redo: LocalPageHistoryEntry[] }>({ undo: [], redo: [] });
  const [toast, setToast] = useState<{ message: string; canUndo: boolean } | null>(null);
  const canUndo = !readOnly && (document ? storeCanUndo : localHistory.undo.length > 0);
  const canRedo = !readOnly && (document ? storeCanRedo : localHistory.redo.length > 0);
  const animationFrame = useRef(0);
  const scrollIdleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const deferredJump = useRef<number | null>(null);
  const pageLock = useRef<{ page: number; until: number } | null>(null);
  const reportedPage = useRef<number | null>(null);
  const inserted = useRef<number | null>(null);
  const lastVirtualPageId = useRef(loaded.pdf.numPages);
  const anchor = useRef<ScrollAnchor | null>(null);
  const initialJump = useRef(jump?.nonce);
  const initialPosition = useRef(readingState);
  const initialWake = useRef(wakeSnapshot);
  const [cameraMemory] = useState(createScratchpadCameraMemory);
  const savedPageCameras = useRef(readingState?.pageScratchpadCameras);
  savedPageCameras.current = readingState?.pageScratchpadCameras;
  const publishedScroll = useRef<Pick<ReadingState, 'page' | 'scrollY' | 'cameraX' | 'cameraY' | 'offsetRatio'> | undefined>(undefined);
  const restored = useRef(false);
  const effectiveLiveMarginPx = liveMarginPx ?? marginPx;
  const margin = effectiveLiveMarginPx * zoom;
  const pinnedIndex = pinnedPageId === null ? -1 : pages.findIndex((page) => page.id === pinnedPageId);
  const pinnedPageNumber = pinnedIndex < 0 ? null : pinnedIndex + 1;
  const anchorsByPage = useMemo(() => indexPdfPageAnchors(clips, source.id, new Set(pages.map(({ id }) => id))), [clips, pages, source.id]);
  const anchorsRef = useRef(anchorsByPage);
  anchorsRef.current = anchorsByPage;
  const layout = useMemo(() => createLayout(pages, loaded.firstPageSize, measured, zoom, margin, firstPageTop), [loaded, measured, pages, zoom, margin, firstPageTop]);
  const currentView = useRef({ layout, margin, zoom, pages });
  const pendingZoom = useRef(zoom);
  const tabVisible = useRef(isActiveTab);
  const lastVisibleScroll = useRef({ top: wakeSnapshot?.scrollTop ?? readingState?.scrollY ?? 0, left: readingState?.cameraX ?? 0 });
  const visibleReading = useRef({ page: currentPage, zoom, marginPx: effectiveLiveMarginPx, frame: layout.frames[currentPage - 1] });
  useLayoutEffect(() => {
    tabVisible.current = isActiveTab;
    if (!isActiveTab) {
      readingWriter.current?.flush();
      return;
    }
    visibleReading.current = { page: currentPage, zoom, marginPx: effectiveLiveMarginPx, frame: layout.frames[currentPage - 1] };
  }, [isActiveTab, currentPage, zoom, effectiveLiveMarginPx, layout]);
  useLayoutEffect(() => {
    captureViewport.current = () => {
      const { page, zoom, marginPx, frame } = visibleReading.current;
      const scrollTop = lastVisibleScroll.current.top;
      const canvas = pane.current?.querySelector<HTMLCanvasElement>(`.pdf-page-frame[data-page="${page}"] .pdf-raster-host canvas`);
      const cover = useInkStore.getState().documents.find(({ id }) => id === source.id)?.coverDataUrl;
      return {
        docId: source.id, page, scrollTop, offsetRatio: frame && readingOffsetRatio(scrollTop, frame),
        zoom, marginPx, pageCount: loaded.pdf.numPages,
        previewDataUrl: capturePagePreview(canvas) ?? cover,
        previewPageWidth: frame && frame.contentWidth / zoom,
        previewPageHeight: frame && frame.height / zoom,
        hibernatedAt: Date.now(),
      };
    };
    return () => { captureViewport.current = null; };
  }, [captureViewport, loaded.pdf.numPages, source.id]);
  useLayoutEffect(() => {
    callbacks.current.onPageCount?.(loaded.pdf.numPages);
  }, [loaded.pdf.numPages]);

  useLayoutEffect(() => {
    if (isActiveTab && (!embeddedInMultiPane || isFocusedPane)) useInkStore.getState().setPdfPageCount(pages.length);
  }, [embeddedInMultiPane, isFocusedPane, isActiveTab, pages.length]);

  useLayoutEffect(() => {
    const state = useInkStore.getState();
    if (pinnedPageId !== null && pinnedPageNumber === null &&
      state.activePdfDocId === source.id && state.scratchpadPinnedPageId === pinnedPageId) {
      state.setScratchpadPinnedPageId(null);
    }
  }, [pinnedPageId, pinnedPageNumber, source.id]);

  useEffect(() => {
    if (!loaded.sizeKey || measured === loaded.measured) return;
    recentPageSizes.delete(loaded.sizeKey);
    recentPageSizes.set(loaded.sizeKey, measured);
    if (recentPageSizes.size > 6) recentPageSizes.delete(recentPageSizes.keys().next().value!);
    void inkDb.kv.put({ key: loaded.sizeKey, value: measured }).catch(() => undefined);
  }, [loaded, measured]);

  useEffect(() => {
    if (!callbacks.current.onCover) return;
    const controller = new AbortController();
    const release = acquirePdfActivityLock(source.id, 'thumbnail-backfill');
    void loadPdfThumbnail(loaded.pdf, source.sha256, 1, controller.signal).then((cover) => {
      if (!controller.signal.aborted) callbacks.current.onCover?.(cover);
    }).catch(() => undefined).finally(release);
    return () => controller.abort();
  }, [loaded.pdf, readOnly, source.id, source.sha256]);

  const saveAnchor = useCallback((x?: number, y?: number, index?: number) => {
    const element = pane.current;
    if (!element || isPanning.current || (useCollabStore.getState().followingClientId && !useCollabStore.getState().followPaused)) return;
    const current = currentView.current;
    const mouseX = x ?? element.clientWidth / 2;
    const mouseY = y ?? (element.scrollTop < pageGap ? 0 : Math.min(120, element.clientHeight / 2));
    const pageIndex = index ?? pageAt(current.layout, element.scrollTop + mouseY);
    const frame = current.layout.frames[pageIndex];
    if (!frame) return;
    const contentWidth = Math.max(current.layout.width, element.clientWidth);
    anchor.current = {
      pageId: current.pages[pageIndex].id, mouseX, mouseY,
      xInPage: (element.scrollLeft + mouseX - (contentWidth - frame.width) / 2 - current.margin) / current.zoom,
      yInPage: (element.scrollTop + mouseY - frame.top) / current.zoom,
    };
  }, []);

  const saveAnchorRef = useRef(saveAnchor);
  saveAnchorRef.current = saveAnchor;
  const setZoomRef = useRef(setZoom);
  setZoomRef.current = setZoom;
  const zoomFitAnchorIndexRef = useRef<number | null>(null);
  const scrollMotionRef = useRef<CameraMotionController | null>(null);
  const zoomMotionRef = useRef<CameraMotionController | null>(null);
  if (!scrollMotionRef.current) {
    scrollMotionRef.current = createCameraMotionController({
      read: () => {
        const element = pane.current;
        return { x: element?.scrollLeft ?? 0, y: element?.scrollTop ?? 0, zoom: 1 };
      },
      apply: (camera) => {
        const element = pane.current;
        if (!element) return { x: 0, y: 0, zoom: 1 };
        const maxLeft = element.scrollWidth - element.clientWidth;
        const maxTop = element.scrollHeight - element.clientHeight;
        element.scrollLeft = maxLeft > 0 ? Math.max(0, Math.min(maxLeft, camera.x)) : Math.max(0, camera.x);
        element.scrollTop = maxTop > 0 ? Math.max(0, Math.min(maxTop, camera.y)) : Math.max(0, camera.y);
        return { x: element.scrollLeft, y: element.scrollTop, zoom: 1 };
      },
    });
  }
  if (!zoomMotionRef.current) {
    zoomMotionRef.current = createCameraMotionController({
      read: () => ({ x: 0, y: 0, zoom: currentView.current.zoom }),
      apply: (camera) => {
        const nextZoom = clampZoom(camera.zoom);
        const element = pane.current;
        if (element && zoomFitAnchorIndexRef.current !== null) {
          saveAnchorRef.current(undefined, element.clientHeight * 0.5, zoomFitAnchorIndexRef.current);
        }
        setZoomRef.current(nextZoom);
        return { x: 0, y: 0, zoom: nextZoom };
      },
    });
  }
  useEffect(() => () => {
    scrollMotionRef.current?.dispose();
    zoomMotionRef.current?.dispose();
  }, []);

  const interruptNavigation = useCallback(() => {
    scrollMotionRef.current?.cancel();
    zoomMotionRef.current?.cancel();
    zoomFitAnchorIndexRef.current = null;
    pageLock.current = null;
    if (deferredJump.current === null) return;
    clearTimeout(jumpTimer.current);
    deferredJump.current = null;
    const element = pane.current;
    if (element) element.scrollTo({ top: element.scrollTop, left: element.scrollLeft, behavior: 'instant' });
  }, []);

  const updateScroll = useCallback((activatedPage?: number) => {
    const element = pane.current;
    if (!element || !tabVisible.current) return;
    const next = { top: element.scrollTop, left: element.scrollLeft, width: element.clientWidth, height: element.clientHeight,
      zoom: currentView.current.zoom };
    lastVisibleScroll.current = next;
    setScroll((previous) => previous.top === next.top && previous.left === next.left && previous.width === next.width &&
      previous.height === next.height && previous.zoom === next.zoom ? previous : next);
    if (liveMarginRef.current !== null) return;
    if (!isPanning.current && (deferredJump.current === null || activatedPage !== undefined)) {
      const current = currentView.current;
      const lock = pageLock.current;
      const lockedPage = lock && lock.until > performance.now() ? lock.page : undefined;
      const page = activatedPage ?? lockedPage ?? resolveActivePdfPage(current.layout.frames, next.top, next.height, element.scrollHeight);
      const frame = current.layout.frames[page - 1];
      if (!frame) return;
      visibleReading.current.page = page;
      visibleReading.current.frame = frame;
      const state = useInkStore.getState();
      if (embeddedInMultiPane) setEmbeddedPage(page);
      if (!embeddedInMultiPane || (focused.current && state.activePdfDocId === source.id)) {
        if (page !== state.pdfCurrentPage) state.setPdfCurrentPage(page);
        if (!getActiveTarget().startsWith('pdf-scratch') || !state.scratchpadOpen || embeddedInMultiPane) {
          setActiveTarget(`pdf-page:${source.id}:${current.pages[page - 1].id}`);
        }
      }
      if (reportedPage.current !== page) {
        reportedPage.current = page;
        callbacks.current.onPageChange?.(page, current.pages[page - 1].id);
      }
      if (deferredJump.current !== null) return;
      const position = {
        page,
        offsetRatio: readingOffsetRatio(next.top, frame),
        scrollY: next.top,
        cameraX: element.scrollLeft,
        cameraY: next.top - frame.top,
      };
      if (suppressMarginScrollPublish.current) {
        suppressMarginScrollPublish.current = false;
        publishedScroll.current = position;
        return;
      }
      const previous = publishedScroll.current;
      if (previous?.page === position.page && previous.scrollY === position.scrollY &&
        previous.cameraX === position.cameraX && previous.cameraY === position.cameraY &&
        previous.offsetRatio === position.offsetRatio) return;
      publishedScroll.current = position;
      if (!useCollabStore.getState().followingClientId) {
        readingWriter.current?.schedule(position);
      }
    }
  }, [embeddedInMultiPane, getActiveTarget, setActiveTarget, source.id]);

  const activatePage = useCallback((page: number) => {
    interruptNavigation();
    pageLock.current = { page, until: performance.now() + pageLockMs };
    updateScroll(page);
  }, [interruptNavigation, updateScroll]);

  const selectPage = useCallback((page: number) => {
    const changed = reportedPage.current !== page;
    activatePage(page);
    if (changed) readingWriter.current?.flush();
  }, [activatePage]);

  const scheduleScrollUpdate = useCallback(() => {
    if (animationFrame.current) return;
    animationFrame.current = requestAnimationFrame(() => {
      animationFrame.current = 0;
      updateScroll();
    });
  }, [updateScroll]);

  const handleMarginPreview = useCallback((next: number | null) => {
    if (next !== null) {
      readingWriter.current?.cancel();
    } else if (liveMarginRef.current !== null) {
      suppressMarginScrollPublish.current = true;
      cancelAnimationFrame(animationFrame.current);
      animationFrame.current = requestAnimationFrame(() => {
        animationFrame.current = 0;
        updateScroll();
      });
    }
    liveMarginRef.current = next;
    setLiveMarginPx(next);
  }, [updateScroll]);

  const handleScroll = useCallback(() => {
    if (!tabVisible.current) return;
    if (pane.current) lastVisibleScroll.current = { top: pane.current.scrollTop, left: pane.current.scrollLeft };
    setIsScrolling(true);
    clearTimeout(scrollIdleTimer.current);
    scrollIdleTimer.current = setTimeout(() => setIsScrolling(false), scrollIdleMs);
    scheduleScrollUpdate();
  }, [scheduleScrollUpdate]);

  const scrollPan = useScrollPan(pane, isPanning, {
    documentId: source.id,
    onStart: () => {
      pauseFollowingViewport();
      interruptNavigation();
      anchor.current = null;
      inserted.current = null;
      publishedScroll.current = undefined;
    },
    onMove: handleScroll,
    onEnd: () => {
      cancelAnimationFrame(animationFrame.current);
      animationFrame.current = 0;
      updateScroll();
    },
  });

  const wasHidden = useRef(!isActiveTab);
  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    if (!isActiveTab) {
      wasHidden.current = true;
      interruptNavigation();
      return;
    }
    if (wasHidden.current) {
      wasHidden.current = false;
      element.scrollTop = lastVisibleScroll.current.top;
      element.scrollLeft = lastVisibleScroll.current.left;
    }
    const previousView = currentView.current;
    if (previousView.pages !== pages) {
      pageLock.current = null;
      reportedPage.current = null;
    }
    if ((currentView.current.zoom !== zoom || currentView.current.margin !== margin) && !anchor.current && !follow) saveAnchor();
    currentView.current = { layout, margin, zoom, pages };
    pendingZoom.current = zoom;
    if (isPanning.current) { updateScroll(); return; }
    const saved = anchor.current;
    anchor.current = null;
    if (!restored.current) {
      restored.current = true;
      if (initialJump.current !== undefined) return;
      const wake = initialWake.current;
      if (wake) {
        element.scrollTop = wake.scrollTop;
        element.scrollLeft = initialPosition.current?.cameraX ?? 0;
        const page = Math.max(1, Math.min(layout.frames.length, wake.page));
        pageLock.current = { page, until: performance.now() + pageLockMs };
        updateScroll(page);
        return;
      }
      const position = initialPosition.current;
      if (position) {
        const index = Math.max(0, Math.min(layout.frames.length - 1, position.page - 1));
        element.scrollTop = restoreReadingScrollTop(position, layout.frames[index]);
        element.scrollLeft = position.cameraX;
        updateScroll(index + 1);
        return;
      }
    }
    if (saved && deferredJump.current === null) {
      const index = pages.findIndex((page) => page.id === saved.pageId);
      const frame = layout.frames[index];
      if (frame) {
        const contentWidth = Math.max(layout.width, element.clientWidth);
        element.scrollTop = Math.max(0, frame.top + saved.yInPage * zoom - saved.mouseY);
        element.scrollLeft = Math.max(0, (contentWidth - frame.width) / 2 + margin + saved.xInPage * zoom - saved.mouseX);
      }
    }
    if (inserted.current !== null) {
      const index = pages.findIndex((page) => page.id === inserted.current);
      if (index >= 0) {
        inserted.current = null;
        element.scrollTop = Math.max(0, layout.frames[index].top - pageGap / 2);
        updateScroll(index + 1);
        return;
      }
    }
    if (previousView.pages !== pages && deferredJump.current === null) {
      const previousIndex = requestedPage.current - 1;
      const previousId = previousView.pages[previousIndex]?.id;
      const index = pages.findIndex((page) => page.id === previousId);
      const nextIndex = index >= 0 ? index : Math.min(previousIndex, pages.length - 1);
      const frame = layout.frames[nextIndex];
      if (frame) {
        const previousFrame = previousView.layout.frames[previousIndex];
        const offset = index >= 0 && previousFrame ? element.scrollTop - previousFrame.top : -pageGap / 2;
        element.scrollTop = Math.max(0, frame.top + offset);
        publishedScroll.current = undefined;
        updateScroll(nextIndex + 1);
        return;
      }
    }
    updateScroll();
  }, [layout, margin, pages, zoom, isActiveTab, interruptNavigation, saveAnchor, updateScroll]);

  useLayoutEffect(() => {
    const element = pane.current;
    if (!wakeSnapshot || !element || !isActiveTab) return;
    const ready = () => {
      const activePage = reportedPage.current ?? wakeSnapshot.page;
      const frame = element.querySelector(`.pdf-page-frame[data-page="${activePage}"]`);
      if (!frame) return;
      const status = frame.querySelector('.pdf-page-status');
      if (frame.querySelector('.pdf-raster-host canvas, .pdf-raster-substrate[hidden]') ||
        (status && !status.querySelector('.pdf-spinner')) ||
        (!frame.querySelector('.pdf-raster-host') && !status)) {
        observer.disconnect();
        onWakeReady();
      }
    };
    const observer = new MutationObserver(ready);
    observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    ready();
    return () => observer.disconnect();
  }, [wakeSnapshot, isActiveTab, onWakeReady]);

  const followedFrame = useMemo(() => {
    if (!follow) return;
    const stableId = Number(follow.activeTargetId.slice(targetPrefix.length));
    const pageIndex = pages.findIndex(({ id }) => id === stableId);
    return layout.frames[pageIndex >= 0 ? pageIndex : (follow.page ?? 0) - 1];
  }, [follow, layout, pages, targetPrefix]);
  const checkManualScroll = useDocumentFollow(follow, pane, followedFrame, scroll.height, zoom, setZoom, isWriting,
    pane.current?.clientWidth ?? 0, Math.max(layout.width, pane.current?.clientWidth ?? 0));

  useEffect(() => {
    const element = pane.current;
    if (!element || !roomConnected || !isFocusedPane || follow || liveMarginRef.current !== null) return;
    const index = currentPage - 1;
    const page = pages[index];
    const frame = layout.frames[index];
    if (!page || !frame || element.clientWidth <= 0 || element.clientHeight <= 0) return;
    publishRoomViewport(workspaceId, `pdf-page:${source.id}:${page.id}`, {
      paneId,
      ...documentViewport(element.scrollLeft, element.scrollTop, element.clientWidth, element.clientHeight, zoom,
        frame, Math.max(layout.width, element.clientWidth)),
    }, index + 1);
  }, [currentPage, follow, isFocusedPane, layout, pages, paneId, roomConnected, scroll, source.id, workspaceId, zoom]);

  useEffect(() => {
    if (!workspaceId) return;
    return registerLiveViewportCapturer(() => {
      const element = pane.current;
      const room = useCollabStore.getState();
      if (!element || !isFocusedPane || room.workspaceId !== workspaceId || element.clientWidth <= 0 || element.clientHeight <= 0) return null;
      const index = Math.max(0, Math.min(pages.length - 1, currentPage - 1));
      const page = pages[index];
      const frame = layout.frames[index];
      if (!page || !frame) return null;
      return {
        activeTargetId: `pdf-page:${source.id}:${page.id}`,
        page: index + 1,
        viewport: {
          paneId,
          ...documentViewport(element.scrollLeft, element.scrollTop, element.clientWidth, element.clientHeight, zoom,
            frame, Math.max(layout.width, element.clientWidth)),
        },
      };
    });
  }, [currentPage, isFocusedPane, layout, pages, paneId, source.id, workspaceId, zoom]);

  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const flushReading = () => {
      if (animationFrame.current) {
        cancelAnimationFrame(animationFrame.current);
        animationFrame.current = 0;
        updateScroll();
      }
      readingWriter.current?.flush();
    };
    window.addEventListener('blur', flushReading);
    window.addEventListener('pagehide', flushReading);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleScrollUpdate);
    if (observer) observer.observe(element);
    else window.addEventListener('resize', scheduleScrollUpdate);
    return () => {
      window.removeEventListener('blur', flushReading);
      window.removeEventListener('pagehide', flushReading);
      flushReading();
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', scheduleScrollUpdate);
      cancelAnimationFrame(animationFrame.current);
      animationFrame.current = 0;
      clearTimeout(scrollIdleTimer.current);
      clearTimeout(jumpTimer.current);
    };
  }, [scheduleScrollUpdate, updateScroll]);

  useEffect(() => {
    const element = pane.current;
    if (!element) return;
    const zoomAt = (input: WheelInput) => {
      if (isPanning.current) return;
      const bounds = element.getBoundingClientRect();
      saveAnchor(input.clientX - bounds.left, input.clientY - bounds.top);
      const delta = normalizeWheelDelta(input.deltaY, input.deltaMode, element.clientHeight || undefined);
      pendingZoom.current = clampZoom(pendingZoom.current * computeWheelZoomScale(delta, wheelZoomSensitivity));
      setZoom(pendingZoom.current);
    };
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented) return;
      interruptNavigation();
      pauseFollowingViewport();
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      zoomAt(event);
    };
    const routedWheel = (event: Event) => {
      const { detail } = event as CustomEvent<WheelInput>;
      if (!detail || event.defaultPrevented) return;
      interruptNavigation();
      pauseFollowingViewport();
      event.preventDefault();
      event.stopPropagation();
      if (detail.ctrlKey || detail.metaKey) {
        zoomAt(detail);
      } else if (!isPanning.current) {
        element.scrollTop += normalizeWheelDelta(detail.deltaY, detail.deltaMode);
        element.scrollLeft += normalizeWheelDelta(detail.deltaX, detail.deltaMode);
      }
    };
    const cancelActiveMotion = () => {
      if (scrollMotionRef.current?.isActive() || zoomMotionRef.current?.isActive()) interruptNavigation();
    };
    element.addEventListener('wheel', wheel, { passive: false });
    element.addEventListener(ROUTED_WHEEL_EVENT, routedWheel);
    element.addEventListener('pointerdown', cancelActiveMotion, { capture: true, passive: true });
    element.addEventListener('touchstart', cancelActiveMotion, { capture: true, passive: true });
    return () => {
      element.removeEventListener('wheel', wheel);
      element.removeEventListener(ROUTED_WHEEL_EVENT, routedWheel);
      element.removeEventListener('pointerdown', cancelActiveMotion, true);
      element.removeEventListener('touchstart', cancelActiveMotion, true);
    };
  }, [interruptNavigation, saveAnchor, setZoom, wheelZoomSensitivity]);

  useEffect(() => {
    registerFit(() => {
      pauseFollowingViewport();
      interruptNavigation();
      const element = pane.current;
      if (!element) return;
      const current = currentView.current;
      const index = requestedPage.current - 1;
      const frame = current.layout.frames[index];
      if (!frame) return;
      const targetZoom = clampZoom((element.clientWidth - sideInset * 2) / (frame.width / current.zoom));
      zoomFitAnchorIndexRef.current = index;
      zoomMotionRef.current?.animateTo(
        { x: 0, y: 0, zoom: targetZoom },
        {
          onSettle: () => { zoomFitAnchorIndexRef.current = null; },
          onCancel: () => { zoomFitAnchorIndexRef.current = null; },
        },
      );
    });
    return () => registerFit(null);
  }, [interruptNavigation, registerFit]);

  const measure = useCallback((page: number, size: PageSize) => {
    setMeasured((previous) => {
      const old = previous.get(page);
      if (old?.width === size.width && old.height === size.height) return previous;
      if (!anchor.current && (size.width !== loaded.firstPageSize.width || size.height !== loaded.firstPageSize.height)) saveAnchor();
      return new Map(previous).set(page, size);
    });
  }, [loaded.firstPageSize, saveAnchor]);

  const pan = useCallback((dx: number, dy: number) => {
    if (!pane.current) return;
    interruptNavigation();
    pauseFollowingViewport();
    pane.current.scrollLeft -= dx;
    pane.current.scrollTop -= dy;
  }, [interruptNavigation]);

  const handleClipSource = useCallback((docId: string, page: number) => {
    const index = currentView.current.pages.findIndex((entry) => entry.id === page);
    if (docId !== source.id || index < 0) { callbacks.current.onClipSource?.(docId, page); return; }
    // Scratchpad → PDF: frame the clipped rectangle when the clip is unambiguous for that page.
    const state = useInkStore.getState();
    const linked = anchorsRef.current.get(page) ?? [];
    const inActive = linked.filter(({ targetId }) => targetId === getActiveTarget());
    const match = (inActive.length ? inActive : linked);
    state.requestPdfJump(index + 1, match.length === 1 ? match[0].clip.sourceRect : undefined, source.id);
  }, [getActiveTarget, source.id]);

  // Page clips open page notes. Legacy document clips open their promoted workspace canvas.
  const openAnchor = useCallback(({ clip }: ScratchpadAnchor) => {
    const jump = resolveAnchorJump(clip);
    const state = useInkStore.getState();
    if (!jump || state.activePdfDocId !== source.id) return;
    if (jump.destination === 'canvas') {
      const workspaceId = parentWorkspaceId ?? source.id;
      void openDockTarget(workspaceId, jump.targetId).then((groupId) => {
        if (groupId) {
          setActiveTarget(jump.targetId);
          revealSearchResult(jump.targetId, jump.bbox);
        }
      }).catch(() => notify('无法定位摘录'));
      return;
    }
    const destination = scratchpadPageIdOf(jump.targetId, source.id);
    const { pages } = currentView.current;
    if (!pages.some((page) => page.id === destination)) return;
    const index = pages.findIndex((entry) => entry.id === clip.sourcePage);
    const needsPin = destination !== clip.sourcePage || state.scratchpadPinnedPageId !== null;
    state.setScratchpadPinnedPageId(needsPin ? destination : null);
    if (!needsPin && index >= 0 && index + 1 !== state.pdfCurrentPage) updateScroll(index + 1);
    if (!state.scratchpadOpen) {
      state.setScratchpadOpen(true);
      callbacks.current.onReadingStateChange?.({ scratchpadOpen: true });
    }
    setActiveTarget(jump.targetId);
    revealSearchResult(jump.targetId, jump.bbox);
  }, [notify, parentWorkspaceId, revealSearchResult, setActiveTarget, source.id, updateScroll]);

  function togglePin() {
    const state = useInkStore.getState();
    if (state.activePdfDocId !== source.id) return;
    state.setScratchpadPinnedPageId(state.scratchpadPinnedPageId === null ? pages[state.pdfCurrentPage - 1]?.id ?? null : null);
  }

  const applyLocalPages = useCallback((next: PdfPagesSnapshot) => {
    if (onPdfPagesChange) onPdfPagesChange(next);
    else {
      setLocalHiddenPages(next.hiddenPages);
      onVirtualPagesChange?.(next.virtualPages);
    }
  }, [onPdfPagesChange, onVirtualPagesChange]);

  const editPages = useCallback((after: PdfPagesSnapshot, message?: string) => {
    if (!canEditPages || !listPdfPages(loaded.pdf.numPages, after.virtualPages, after.hiddenPages).length) return false;
    const state = useInkStore.getState();
    if (state.documents.some(({ id }) => id === source.id)) {
      if (!state.updatePdfPages(source.id, after)) return false;
    } else {
      const before = { virtualPages, hiddenPages: [...hiddenPages] };
      applyLocalPages(after);
      setLocalHistory(({ undo }) => ({ undo: [...undo, { before, after }], redo: [] }));
    }
    setToast(message ? { message, canUndo: true } : null);
    return true;
  }, [applyLocalPages, canEditPages, hiddenPages, loaded.pdf.numPages, source.id, virtualPages]);

  function insertPage(paper: PaperPattern, paperConfig?: PaperConfig, afterPageNumber = currentPage) {
    const insertAfterPage = Math.max(1, Math.min(pages.length, afterPageNumber));
    const afterPage = pages[insertAfterPage - 1]?.id ?? 0;
    const state = useInkStore.getState();
    // A removed note page can still own ink and links. Reserve its ID when inserting a new page.
    const prefixes = [targetPrefix, `pdf-scratch-page:${source.id}:`];
    const targetIds = [state.strokesByTarget, state.notesByTarget, state.imagesByTarget, state.clipsByTarget,
      state.docRefsByTarget, state.pageFramesByTarget].flatMap((collection) => Object.keys(collection));
    for (const link of state.spatialLinks) targetIds.push(link.from.targetId, link.to.targetId);
    let highestId = virtualPages.reduce((max, page) => Math.max(max, page.id), lastVirtualPageId.current);
    for (const target of targetIds) {
      const prefix = prefixes.find((candidate) => target.startsWith(candidate));
      if (!prefix) continue;
      const id = Number(target.slice(prefix.length));
      if (Number.isSafeInteger(id)) highestId = Math.max(highestId, id);
    }
    const id = highestId + 1;
    inserted.current = id;
    if (editPages({ virtualPages: [...virtualPages, { id, afterPage, paper, paperConfig }], hiddenPages: [...hiddenPages] },
      `已在第 ${insertAfterPage} 页后插入笔记页`)) {
      lastVirtualPageId.current = id;
    } else inserted.current = null;
  }

  const updateVirtualPagePaper = useCallback((pageId: number, paperConfig: PaperConfig) => {
    const updated = virtualPages.map((page) => page.id === pageId ? { ...page, paperConfig } : page);
    editPages({ virtualPages: updated, hiddenPages: [...hiddenPages] });
  }, [editPages, hiddenPages, virtualPages]);

  const deletePages = useCallback((pageIds: number[]) => {
    const removed = pages.filter((page) => pageIds.includes(page.id));
    if (!removed.length || removed.length >= pages.length) return;
    const removedIds = new Set(removed.map(({ id }) => id));
    let remainingVirtual = virtualPages;
    if (removed.some((page) => page.paper)) {
      // Re-anchor surviving note pages in document order, even behind a hidden original.
      let afterPage = 0;
      remainingVirtual = listPdfPages(loaded.pdf.numPages, virtualPages).flatMap((page) => {
        if (page.paper && removedIds.has(page.id)) return [];
        const next = page.paper ? [{ id: page.id, paper: page.paper, paperConfig: page.paperConfig, afterPage }] : [];
        afterPage = page.id;
        return next;
      });
    }
    const remainingHidden = [...hiddenPages, ...removed.filter((page) => !page.paper).map(({ id }) => id)].sort((a, b) => a - b);
    editPages({ virtualPages: remainingVirtual, hiddenPages: remainingHidden }, `已删除 ${removed.length} 页`);
  }, [editPages, hiddenPages, loaded.pdf.numPages, pages, virtualPages]);

  const deletePage = useCallback((id: number) => deletePages([id]), [deletePages]);
  const replayPages = useCallback((redo: boolean) => {
    if (redo ? !canRedo : !canUndo) return;
    if (document) {
      const state = useInkStore.getState();
      if (redo) state.redo(historyTarget, historyWorkspaceId);
      else state.undo(historyTarget, historyWorkspaceId);
    } else {
      const { undo, redo: redoStack } = localHistory;
      const entry = (redo ? redoStack : undo).at(-1);
      if (!entry) return;
      applyLocalPages(redo ? entry.after : entry.before);
      setLocalHistory(redo
        ? { undo: [...undo, entry], redo: redoStack.slice(0, -1) }
        : { undo: undo.slice(0, -1), redo: [...redoStack, entry] });
    }
    setToast(null);
  }, [applyLocalPages, canRedo, canUndo, document, historyTarget, historyWorkspaceId, localHistory]);
  const undoPages = useCallback(() => replayPages(false), [replayPages]);
  const redoPages = useCallback(() => replayPages(true), [replayPages]);

  useEffect(() => {
    if (document || !canEditPages || organizerOpen || !isFocusedPane) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isEditing(event.target) || event.isComposing || event.altKey ||
        (!event.ctrlKey && !event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      const redo = key === 'y' || event.shiftKey;
      if (redo ? !canRedo : !canUndo) return;
      event.preventDefault();
      event.stopPropagation();
      replayPages(redo);
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [canEditPages, canRedo, canUndo, document, isFocusedPane, organizerOpen, replayPages]);

  const jumpFromOrganizer = useCallback((page: number) => {
    const element = pane.current;
    const frame = currentView.current.layout.frames[page - 1];
    if (!element || !frame) return;
    pauseFollowingViewport();
    const targetTop = pageScrollTop(frame, element.clientHeight);
    activatePage(page);
    scrollMotionRef.current?.animateTo(
      { x: element.scrollLeft, y: targetTop, zoom: 1 },
      { immediate: prefersReducedMotion(), onSettle: () => updateScroll(page) },
    );
  }, [activatePage, updateScroll]);

  useEffect(() => {
    if (!toast) return;
    const timeout = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timeout);
  }, [toast]);

  useLayoutEffect(() => {
    const element = pane.current;
    if (!isActiveTab || !jump || !element || (jump.docId && jump.docId !== source.id)) return;
    pauseFollowingViewport();
    if (isPanning.current) {
      useInkStore.getState().clearPdfJumpRequest(jump.nonce);
      return;
    }
    const page = Math.min(jump.page, currentView.current.layout.frames.length);
    const frame = currentView.current.layout.frames[page - 1];
    if (!frame) return;
    const reduceMotion = initialJump.current === jump.nonce || prefersReducedMotion();
    const positionFor = (current: PageFrame) => {
      const view = currentView.current;
      return jump.bbox ? readingFocusPosition(jump.bbox, current, element, view.layout.width, view.margin, view.zoom)
        : { top: pageScrollTop(current, element.clientHeight), left: element.scrollLeft };
    };
    scrollMotionRef.current?.cancel();
    deferredJump.current = page;
    const moveToPage = () => {
      const currentFrame = currentView.current.layout.frames[page - 1];
      if (currentFrame) {
        const position = positionFor(currentFrame);
        element.scrollLeft = position.left;
        element.scrollTop = position.top;
      }
      deferredJump.current = null;
      activatePage(page);
      setPulse({ page, nonce: jump.nonce, bbox: jump.bbox });
    };
    useInkStore.getState().clearPdfJumpRequest(jump.nonce);
    clearTimeout(jumpTimer.current);
    setPulse(null);
    if (reduceMotion) moveToPage();
    else {
      readingWriter.current?.cancel();
      updateScroll(page);
      const position = positionFor(frame);
      scrollMotionRef.current?.animateTo(
        { x: position.left, y: position.top, zoom: 1 },
        { onSettle: moveToPage },
      );
    }
  }, [activatePage, isActiveTab, jump, source.id, updateScroll]);

  const linkRegion = useCallback((pageId: number, pageNumber: number, rect: BBox) => {
    if (!linkContext) return;
    const anchor = { docId: source.id, targetId: `pdf-page:${source.id}:${pageId}` as const, bbox: rect, kind: 'pdf-region' as const, pageNumber };
    linkContext.linkRegion(anchor, `${docLabel ?? source.name} · P.${pageNumber}`);
  }, [docLabel, linkContext, source.id, source.name]);

  const clip = useCallback((sourcePageId: number, rect: BBox, imageDataUrl: string) => {
    if (readOnly) return;
    const state = useInkStore.getState();
    if (state.activePdfDocId !== source.id) return;
    const release = acquirePdfActivityLock(source.id, 'clip-capture');
    try {
      const alreadyOpen = state.scratchpadOpen;
      const destPageId = state.scratchpadPinnedPageId ?? sourcePageId;
      const targetId = clipTarget.current?.(source.id, sourcePageId) ?? scratchpadTargetId(source.id, destPageId);
      const center = embeddedInMultiPane || alreadyOpen ? getCanvasCenter(targetId) : undefined;
      const added = addDocumentClip(source.id, sourcePageId, targetId, rect, imageDataUrl, center);
      if (!added) {
        const notice = useInkStore.getState().layerNotice;
        if (notice?.targetId === targetId && !getCanvasCamera(targetId)) {
          useInkStore.setState({ layerNotice: null });
          notify(notice.text);
        }
        return;
      }
      if (embeddedInMultiPane) return;
      if (!savedPageCameras.current?.[destPageId]) {
        const camera = getCanvasCamera(targetId) ?? cameraMemory.cameraFor();
        savedPageCameras.current = { ...savedPageCameras.current, [destPageId]: camera };
        callbacks.current.onReadingStateChange?.({ pageScratchpadCameras: { [destPageId]: camera } });
      }
      if (!alreadyOpen) {
        state.setScratchpadOpen(true);
        callbacks.current.onReadingStateChange?.({ scratchpadOpen: true });
      }
      const index = currentView.current.pages.findIndex((entry) => entry.id === sourcePageId);
      if (index >= 0) updateScroll(index + 1);
    } finally {
      release();
    }
  }, [cameraMemory, embeddedInMultiPane, getCanvasCamera, getCanvasCenter, notify, readOnly, source.id, updateScroll]);

  const clearPulse = useCallback((nonce: number) => {
    setPulse((current) => current?.nonce === nonce ? null : current);
  }, []);

  // The layout effect reanchors scroll after zoom. Keep the old viewport's frames mounted until that position commits.
  const previousView = currentView.current;
  const viewportLayout = scroll.zoom !== zoom && scroll.zoom === previousView.zoom && previousView.pages === pages
    ? previousView.layout : layout;
  const renderWindow = pageRenderWindow(pageAt(viewportLayout, scroll.top), pageAt(viewportLayout, scroll.top + scroll.height),
    layout.frames.length, embeddedInMultiPane ? 1 : 2);
  const { first, last } = renderWindow;
  const openPageNotes = embeddedInMultiPane ? onOpenPageNotes : scratchpadOpen ? undefined : () => {
    useInkStore.getState().setScratchpadOpen(true);
    onReadingStateChange?.({ scratchpadOpen: true });
  };
  const showQuickJump = !organizerOpen && pages.length > 0;
  useEffect(() => {
    const stage = scrollStageRef.current;
    const bar = quickJumpRef.current;
    if (!showQuickJump || !stage || !bar) return;

    const updateDodge = (obstacle: PenWheelObstacle | null) => {
      let dodgeX = 0;
      let skipTransition = false;
      if (obstacle) {
        const containerRect = stage.getBoundingClientRect();
        // The horizontal transform leaves the measured bottom unchanged.
        const barRect = bar.getBoundingClientRect();
        const halfWidth = Math.max(bar.offsetWidth, barRect.width) / 2;
        const height = Math.max(bar.offsetHeight, barRect.height);
        const middle = (containerRect.left + containerRect.right) / 2;
        if (halfWidth && height) {
          const centeredBar = { left: middle - halfWidth, right: middle + halfWidth,
            top: barRect.bottom - height, bottom: barRect.bottom };
          dodgeX = computePdfBarDodgeOffset(centeredBar, containerRect, obstacle);

          const targetBar = { ...centeredBar, left: centeredBar.left + dodgeX, right: centeredBar.right + dodgeX };
          const sweep = { ...targetBar, left: Math.min(barRect.left, targetBar.left),
            right: Math.max(barRect.right, targetBar.right) };
          // Skip the transition when its path would carry the bar through the wheel.
          skipTransition = rectsOverlap(targetBar, obstacle.union)
            ? obstacle.rects.some((rect) => rectsOverlap(sweep, rect))
            : rectsOverlap(sweep, obstacle.union);
        }
      }
      if (skipTransition && bar.dataset.dodgeImmediate !== 'true') bar.dataset.dodgeImmediate = 'true';
      if (!skipTransition && bar.dataset.dodgeImmediate) delete bar.dataset.dodgeImmediate;
      const offset = `${dodgeX}px`;
      if (bar.style.getPropertyValue('--pdf-jump-dodge-x') !== offset) {
        bar.style.setProperty('--pdf-jump-dodge-x', offset);
      }
      const roundedOffset = String(Math.round(dodgeX));
      if (bar.dataset.dodgeX !== roundedOffset) bar.dataset.dodgeX = roundedOffset;
      if (obstacle?.dragging && bar.dataset.dodgingLive !== 'true') bar.dataset.dodgingLive = 'true';
      if (!obstacle?.dragging && bar.dataset.dodgingLive) delete bar.dataset.dodgingLive;
    };

    const measure = () => updateDodge(getPenWheelObstacle());
    const unsubscribe = subscribePenWheelObstacle(updateDodge);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(stage);
    observer?.observe(bar);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      unsubscribe();
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [showQuickJump]);

  return <div className="pdf-workspace" ref={workspaceRef} data-scratchpad-open={scratchpadOpen || undefined}
    data-organizer-open={organizerOpen || undefined} onPointerDownCapture={onFocusPane}
    onFocusCapture={!isFocusedPane ? onFocusPane : undefined} onWheelCapture={!isFocusedPane ? onFocusPane : undefined}>
    {!embeddedInMultiPane && <button ref={organizerButton} type="button" className="lg-control pdf-thumbnail-open" aria-expanded={organizerOpen}
      tabIndex={organizerOpen ? -1 : undefined} onClick={toggleOrganizer}>
      <Grid2X2 size={15} strokeWidth={1.5} aria-hidden="true" /> 页面管理
    </button>}
    {!organizerOpen && clipMode && <ClipModeBanner />}
    <div className="pdf-scroll-stage" ref={scrollStageRef} inert={organizerOpen}>
      <div className="pdf-scroll pdf-viewport" ref={pane} onScroll={() => { checkManualScroll(); handleScroll(); }} {...scrollPan} aria-label="PDF 阅读区" tabIndex={0}
        onKeyDown={(event) => {
          if (event.target === event.currentTarget && ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) {
            interruptNavigation();
            pauseFollowingViewport();
          }
        }}>
        <div className="pdf-pages" style={{ width: layout.width, height: layout.height }}>
          {layout.frames.slice(first, last + 1).map((frame, index) => {
            const pageNumber = first + index + 1;
            const orderedPage = pages[pageNumber - 1];
            const isActive = pageNumber === currentPage;
            const viewportFrame = viewportLayout.frames[pageNumber - 1];
            const visible = scroll.height > 0
              ? viewportFrame.top + viewportFrame.height > scroll.top && viewportFrame.top < scroll.top + scroll.height
              : isActive;
            const rasterPriority = !isActiveTab ? PdfRasterPriority.Background
              : !visible ? PdfRasterPriority.Overscan : !isFocusedPane ? PdfRasterPriority.Visible
              : isActive ? PdfRasterPriority.FocusedPage : PdfRasterPriority.FocusedPane;
            return <PdfPageFrame key={orderedPage.id} pdf={loaded.pdf} docId={source.id} sourceSha={source.sha256} pageNumber={pageNumber} orderedPage={orderedPage} frame={frame}
              scrollViewport={scroll} layoutWidth={layout.width}
              readOnly={readOnly} onReadingStateChange={changePageReadingState} rasterPriority={rasterPriority}
              onMeasure={measure} onPan={pan} onZoomChange={setZoom} onClip={clip} onClipSource={handleClipSource} onPulseEnd={clearPulse}
              onActivate={selectPage} anchors={anchorsByPage.get(orderedPage.id)} onAnchor={openAnchor} pulseRect={pulse?.page === pageNumber ? pulse.bbox : undefined}
              onUpdateVirtualPagePaper={canEditPages ? updateVirtualPagePaper : undefined}
              onDeleteVirtualPage={canEditPages ? deletePage : undefined}
              linkMode={linkMode} onLinkRegion={linkContext ? linkRegion : undefined}
              zoom={zoom} marginPx={effectiveLiveMarginPx} onMarginPreview={handleMarginPreview}
              isActive={isActive} pulse={pulse?.page === pageNumber ? pulse.nonce : null} />;
          })}
        </div>
      </div>
      {streamError && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-stream-reconnect" role="alert">
        <span>{streamError}</span>
        <button type="button" onClick={onReconnect}>重新连接</button>
      </LiquidSurface>}
      {!organizerOpen && !readOnly && toast && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-virtual-toast" role="status">
        <span>{toast.message}</span>
        {toast.canUndo && <button type="button" onClick={undoPages}>撤销</button>}
      </LiquidSurface>}
      {showQuickJump && <>
        <div className="pdf-center-cursor" data-scrolling={isScrolling || undefined} aria-hidden={openPageNotes ? undefined : true}>
          {openPageNotes ? <button type="button" className="lg-control pdf-center-cursor-pill" title="打开随页笔记"
            aria-label={`打开第 ${currentPage} 页随页笔记`} onClick={openPageNotes}>↔ P.{currentPage}</button>
            : <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-center-cursor-pill">↔ P.{currentPage}</LiquidSurface>}
          <span className="pdf-center-cursor-tick" />
        </div>
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-quick-jump" ref={quickJumpRef}>
          <form onSubmit={(event) => {
            event.preventDefault();
            const match = /^(\d+)(?:\s*\/\s*(\d+))?$/.exec((jumpInput ?? String(currentPage)).trim());
            if (!match || (match[2] && Number(match[2]) !== pages.length)) return;
            const next = Number(match[1]);
            if (!Number.isInteger(next) || next < 1 || next > pages.length) return;
            setJumpInput(null);
            useInkStore.getState().requestPdfJump(next, undefined, source.id, paneId);
          }}>
            <input type="text" inputMode="numeric" required aria-label="跳转页码"
              style={{ width: `${Math.max(String(pages.length).length, Math.min(12, jumpInput?.length ?? 0)) + 1}ch` }} value={jumpInput ?? currentPage}
              onChange={(event) => setJumpInput(event.currentTarget.value)} onFocus={(event) => event.currentTarget.select()}
              onBlur={(event) => {
                if (!event.currentTarget.form?.contains(event.relatedTarget)) setJumpInput(null);
              }} />
            {!jumpInput?.includes('/') && <span aria-label={`共 ${pages.length} 页`}>/ {pages.length}</span>}
            <button type="submit" aria-label="跳转到指定页" title="跳转到指定页"><ArrowRight size={14} strokeWidth={1.5} aria-hidden="true" /></button>
          </form>
          <span className="pdf-reader-zoom" aria-label={`缩放 ${Math.round(zoom * 100)}%`}>{Math.round(zoom * 100)}%</span>
        </LiquidSurface>
      </>}
    </div>
    {!organizerOpen && !embeddedInMultiPane && openPageNotes && pages.length > 0 && <ScratchpadExpandTab onOpen={openPageNotes} />}
    {!embeddedInMultiPane && scratchpadOpen && <CompanionScratchpad docId={source.id} pageId={pages[currentPage - 1]?.id} workspaceRef={workspaceRef} onClipSource={handleClipSource} readOnly={readOnly}
      documentTitle={source.name}
      pinnedPageId={pinnedPageNumber === null ? null : pinnedPageId} pinnedPageNumber={pinnedPageNumber}
      readingPageNumber={currentPage} onTogglePin={togglePin}
      cameraMemory={cameraMemory}
      onInsertPage={canEditPages ? insertPage : undefined}
      splitRatio={readingState?.scratchpadSplitRatio} onSplitRatioChange={(scratchpadSplitRatio) => onReadingStateChange?.({ scratchpadSplitRatio })}
      pageScratchpadCameras={readingState?.pageScratchpadCameras}
      onCameraChange={onReadingStateChange}
      onClose={() => onReadingStateChange?.({ scratchpadOpen: false })} />}
    {organizerOpen && <PdfThumbnailGrid pdf={loaded.pdf} docId={source.id} sha256={source.sha256} pages={pages} currentPage={currentPage}
      thumbnailPacks={document?.thumbnailPacks}
      measuredPageSizes={measured}
      annotated={annotated} concurrency={thumbnailConcurrency} onClose={() => {
        toggleOrganizer();
        requestAnimationFrame(() => (embeddedInMultiPane ? pane.current : organizerButton.current)?.focus({ preventScroll: true }));
       }} onJump={jumpFromOrganizer}
      onDeletePages={canEditPages ? deletePages : undefined}
      onInsert={canEditPages ? insertPage : undefined} onExport={onExportPages}
      canUndo={canUndo} canRedo={canRedo} onUndo={canEditPages ? undoPages : undefined} onRedo={canEditPages ? redoPages : undefined}
      toast={readOnly ? null : toast}
      canvasImport={!readOnly && workspaceId && onImportPageFrames ? {
        importPages: async (selectedPages, signal) => {
          const sizes: ImportPageSize[] = [];
          for (const page of selectedPages) {
            signal.throwIfAborted();
            sizes.push(await measureImportPage(loaded.pdf, page, measured.get(page)));
          }
          signal.throwIfAborted();
          await onImportPageFrames(source.id, sizes);
        },
        startDrag: (data, page) => startPageFrameDrag(data, workspaceId, source.id,
          () => measureImportPage(loaded.pdf, page, measured.get(page))),
        endDrag: clearPageFrameDrag,
        showCanvas: onShowImportCanvas,
      } : undefined} />}
    {wakePreview}
  </div>;
}
