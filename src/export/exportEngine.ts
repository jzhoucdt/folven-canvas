import JSZip from 'jszip';
import { getChunkStoreEngineForTarget, listChunkStoreEngines, waitForChunkTarget } from '../boardStore/chunkClientBridge';
import { createChunkExportSource, getChunkExportBounds, mergeExportBounds, type PinnedExportTarget, streamChunkedSvg,
  streamChunkedTileExport, withPinnedExportTargets } from '../boardStore/chunkStreamingExport';
import type { PinnedChunkManifest } from '../boardStore/chunkStoreEngine';
import { dataUrl, renderBoardCoverPng, selectionPng } from '../canvas/clipboard';
import { emptySelection } from '../canvas/geometry';
import { groupLayerContent, visibleLayerContent } from '../canvas/layerContent';
import { getArtboardBounds } from '../canvas/paperRenderer';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { isInteractionActive, subscribeInteractionActivity } from '../runtime/interactionActivity';
import { normalizeLayers } from '../store/layers';
import { documentContent as readDocumentContent, documentSourceForExport, workspaceTransfer } from '../store/library';
import { resolveBoardPaper, resolveScratchpadPaper, selectDocumentLayers, useInkStore } from '../store/useInkStore';
import { resolveBoardCanvasTarget, workspaceTargetFilter } from '../store/workspaceModel';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, InkDocument, InkSelection, LayerMeta, WorkspaceResource } from '../types/ink';
import { downloadBlob } from '../utils/downloadBlob';
import { assertLegacyInkosV1StrokeLimit, belongsToDocument, makeChunkedWorkspacePackage, makeWorkspacePackage } from './backupFormat';
import { loadPageFramePreviews } from './pageFramePreviews';
import { generateAnnotatedDocxPdf, generateAnnotatedPdf, generateCanvasPdf } from './pdfExport';
import { area, computeContentBounds, generateSvg } from './vectorExport';

export { LEGACY_INKOS_V1_STROKE_CEILING, LegacyInkosV1StrokeLimitError, makeChunkedWorkspacePackage,
  makeInkOSPackage, readInkOSPackage } from './backupFormat';
export type { InkOSBackup } from './backupFormat';
export { generateAnnotatedPdf, generateCanvasPdf } from './pdfExport';
export { computeContentBounds, generateSvg } from './vectorExport';

export type ExportMode = 'annotated-pdf' | 'canvas' | 'markdown' | 'inkos';
export type CanvasScope = 'content' | 'selection' | 'artboard';
export type PageScope = 'all' | 'range' | 'current' | 'annotated' | 'selected';

export interface ExportOptions {
  onPdfDownload?: (active: boolean) => void;
  /** Fraction of the export completed, from 0 to 1. */
  onProgress?: (progress: number) => void;
  signal?: AbortSignal;
  mode: ExportMode;
  format: 'svg' | 'png' | 'pdf';
  canvasScope: CanvasScope;
  pageScope: PageScope;
  padding: number;
  scale: 1 | 2 | 3 | 300;
  paper: boolean;
  scratchpad: boolean;
  range: string;
  selection?: InkSelection;
  /** Request the v1.1 archive for chunk-backed workspaces. */
  backupFormat?: 'chunked';
  selectedPages?: number[];
  /** Runtime focus information supplied by the workspace shell. */
  targetId?: CanvasTargetId;
  livePage?: number | null;
}

export interface FocusedExportContext {
  kind: 'pdf' | 'docx' | 'canvas' | 'companion';
  targetId: CanvasTargetId;
  livePage: number | null;
  ownerDoc: InkDocument;
  rootDoc: InkDocument;
  resource: WorkspaceResource | null;
}

export interface WorkspaceCanvasExport {
  targetId: CanvasTargetId;
  ownerDoc: InkDocument;
  resource: WorkspaceResource;
}

export interface WorkspaceDocumentExport {
  document: InkDocument;
  targetId: CanvasTargetId;
  resource: WorkspaceResource;
}

export interface WorkspaceExportContext {
  documents: WorkspaceDocumentExport[];
  canvases: WorkspaceCanvasExport[];
  title: string;
}

const fallbackBounds = { minX: 0, minY: 0, maxX: 794, maxY: 1123 };

/** Deduplicate clamped page numbers and return them in reading order. */
export function parsePageRange(input: string, maxPage: number): number[] {
  if (!Number.isSafeInteger(maxPage) || maxPage < 1) return [];
  const clamp = (page: string) => Math.min(maxPage, Math.max(1, Number(page)));
  const pages = new Set<number>();
  for (const token of input.split(/[,，]/)) {
    const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(token);
    if (!match) continue;
    const start = clamp(match[1]);
    const end = match[2] ? clamp(match[2]) : start;
    for (let page = Math.min(start, end); page <= Math.max(start, end); page++) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

const hasContent = ({ strokes, notes, images, clips, docRefs, pageFrames }: InkSelection) =>
  Boolean(strokes.length + notes.length + images.length + clips.length + (docRefs?.length ?? 0) + pageFrames.length);

export function getTargetContent(targetId: CanvasTargetId, includeHidden = false, layers?: readonly LayerMeta[]): InkSelection {
  const state = useInkStore.getState();
  const content = {
    strokes: getChunkStoreEngineForTarget(targetId) ? [] : state.strokesByTarget[targetId] ?? [],
    notes: state.notesByTarget[targetId] ?? [],
    clips: state.clipsByTarget[targetId] ?? [],
    images: state.imagesByTarget[targetId] ?? [],
    docRefs: state.docRefsByTarget[targetId] ?? [],
    pageFrames: state.pageFramesByTarget[targetId] ?? [],
  };
  return includeHidden ? content : visibleLayerContent(content, layers ? normalizeLayers(layers) : selectDocumentLayers(state, documentIdForTarget(targetId)));
}

function exportBounds(content: InkSelection, padding: number, pin: PinnedChunkManifest | undefined,
  layers: readonly LayerMeta[]): BBox | null {
  const strokeBounds = pin && getChunkExportBounds(pin.manifest, layers);
  const inset = Number.isFinite(padding) ? Math.max(0, padding) : 0;
  return mergeExportBounds(computeContentBounds(content, padding), strokeBounds ? {
    minX: strokeBounds.minX - inset, minY: strokeBounds.minY - inset,
    maxX: strokeBounds.maxX + inset, maxY: strokeBounds.maxY + inset,
  } : null);
}

export async function captureBoardCover(document: InkDocument, externalSignal?: AbortSignal): Promise<string | null> {
  if (isInteractionActive() || externalSignal?.aborted) return null;
  const controller = new AbortController();
  const abort = () => { if (!controller.signal.aborted) controller.abort(); };
  const onExternalAbort = () => abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const unsubscribeActivity = subscribeInteractionActivity(() => { if (isInteractionActive()) abort(); });
  try {
    const state = useInkStore.getState();
    const targetId = resolveBoardCanvasTarget(document);
    const owner = state.documents.find(({ id }) => id === documentIdForTarget(targetId)) ?? document;
    const paper = targetId.startsWith('pdf-scratch-doc:') ? resolveScratchpadPaper(state, owner) : resolveBoardPaper(state, owner);
    const layers = normalizeLayers(owner.layers ?? state.layers);
    const content = getTargetContent(targetId, false, layers);
    const artboard = targetId.startsWith('board:') ? getArtboardBounds(owner.artboard) : null;
    const engine = getChunkStoreEngineForTarget(targetId);
    if (engine) await waitForChunkTarget(targetId);
    return await withPinnedExportTargets(engine ? [engine] : [], async (targets) => {
      const pin = targets.get(targetId)?.pin;
      const bounds = artboard ?? exportBounds(content, 24, pin, layers);
      if (!bounds || controller.signal.aborted) return null;
      const { width, height } = area(bounds);
      const scale = 320 / Math.max(width, height);
      const pageFramePreview = await loadPageFramePreviews(content.pageFrames, scale, controller.signal);
      if (controller.signal.aborted) return null;
      const renderOptions = { bounds, scale, paper, layers, pageFramePreview, signal: controller.signal };
      const blob = engine && pin ? await streamChunkedTileExport(engine, content, { ...renderOptions, padding: 0 }, pin)
        : await renderBoardCoverPng(content, renderOptions);
      if (controller.signal.aborted) return null;
      const cover = await dataUrl(blob);
      return controller.signal.aborted ? null : cover;
    });
  } catch {
    return null;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    unsubscribeActivity();
  }
}

const toBlob = (bytes: Uint8Array, type: string) => new Blob([new Uint8Array(bytes)], { type });
const safeName = (title: string) => title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '').slice(0, 100) || '素幅';

interface ExportFile { name: string; blob: Blob }
type ContentForTarget = (target: CanvasTargetId) => InkSelection;

function indexContent(content: InkSelection): ContentForTarget {
  const byTarget = new Map<CanvasTargetId, InkSelection>();
  function entry(target: CanvasTargetId) {
    let selection = byTarget.get(target);
    if (!selection) {
      selection = { strokes: [], notes: [], clips: [], images: [], pageFrames: [] };
      byTarget.set(target, selection);
    }
    return selection;
  }
  for (const row of content.strokes) entry(row.targetId).strokes.push(row);
  for (const row of content.notes) entry(row.targetId).notes.push(row);
  for (const row of content.clips) entry(row.targetId).clips.push(row);
  for (const row of content.images) entry(row.targetId).images.push(row);
  for (const row of content.docRefs ?? []) (entry(row.targetId).docRefs ??= []).push(row);
  for (const row of content.pageFrames) entry(row.targetId).pageFrames.push(row);
  return (target) => byTarget.get(target) ?? emptySelection;
}

function pageOrder(document: InkDocument) {
  return document.kind === 'pdf' ? listPdfPages(document.pageCount, document.virtualPages, document.hiddenPages) : listPdfPages(document.pageCount);
}

function getPages(document: InkDocument, options: ExportOptions, order: ReturnType<typeof pageOrder>, layers: readonly LayerMeta[],
  contentForTarget: ContentForTarget, hasChunkStrokes?: (targetId: CanvasTargetId) => boolean): number[] {
  switch (options.pageScope) {
    case 'selected': return [...new Set(options.selectedPages)].filter((page) => page >= 1 && page <= order.length).sort((a, b) => a - b);
    case 'range': return parsePageRange(options.range, order.length);
    case 'current': {
      const page = options.livePage !== undefined && options.livePage !== null ? options.livePage : document.readingState.page;
      return order.length ? [Math.min(order.length, Math.max(1, page))] : [];
    }
    case 'annotated': return order.flatMap(({ id }, index) => {
      const target: CanvasTargetId = `${document.kind === 'docx' ? 'docx' : 'pdf'}-page:${document.id}:${id}`;
      return hasContent(visibleLayerContent(contentForTarget(target), layers)) || hasChunkStrokes?.(target) ? [index + 1] : [];
    });
    default: return order.map((_, index) => index + 1);
  }
}

function pageTargets(document: InkDocument, options: ExportOptions, order: ReturnType<typeof pageOrder>, pages: number[]): CanvasTargetId[] {
  const type = document.kind === 'docx' ? 'docx-page' : 'pdf-page';
  const targets = pages.flatMap<CanvasTargetId>((page) => {
    const id = order[page - 1].id;
    const pageTarget: CanvasTargetId = `${type}:${document.id}:${id}`;
    return options.scratchpad ? [pageTarget, `pdf-scratch-page:${document.id}:${id}`] : [pageTarget];
  });
  if (options.scratchpad) targets.push(`pdf-scratch-doc:${document.id}`);
  return targets;
}

function pageContent(document: InkDocument, options: ExportOptions, order: ReturnType<typeof pageOrder>, pages: number[], contentForTarget: ContentForTarget): InkSelection {
  return pageTargets(document, options, order, pages).reduce<InkSelection>((content, target) => {
    const { strokes, images, clips, notes, docRefs, pageFrames } = contentForTarget(target);
    content.strokes.push(...strokes);
    content.images.push(...images);
    content.clips.push(...clips);
    content.notes.push(...notes);
    if (docRefs?.length) (content.docRefs ??= []).push(...docRefs);
    content.pageFrames.push(...pageFrames);
    return content;
  }, { strokes: [], notes: [], images: [], clips: [], pageFrames: [] });
}

const markdownText = (text: string) => text.replace(/[\r\n]/g, ' ').replace(/[\\`*_{}\[\]<>]/g, '\\$&');

function markdownZip(document: InkDocument, selection: InkSelection, layers: readonly LayerMeta[], documents: InkDocument[],
  title = document.title, chunkStrokeCount = 0) {
  const zip = new JSZip();
  const groups = groupLayerContent(selection, layers);
  const notes = groups.flatMap(({ content }) => content.notes).map(({ targetId, content }, index) => `## ${index + 1} · ${targetId}\n\n${content}`);
  const attachments = groups.flatMap(({ content }) => [...content.images, ...content.clips]).flatMap((asset, index) => {
    const image = /^data:image\/([\w+.-]+);base64,([\w+/=]+)$/i.exec(asset.imageDataUrl);
    if (!image) return [];
    const kind = 'sourcePage' in asset ? `clip-p${asset.sourcePage}` : 'image';
    const suffix = ({ 'svg+xml': 'svg', jpeg: 'jpg', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico' } as Record<string, string>)[image[1]] ?? image[1];
    const path = `attachments/${kind}-${index + 1}.${suffix}`;
    zip.file(path, image[2], { base64: true });
    return [`![${kind}](${path})`];
  });
  const strokeCount = groups.reduce((count, { content }) => count + content.strokes.length, chunkStrokeCount);
  const summary = `笔迹 ${strokeCount} · 笔记 ${notes.length} · 附件 ${attachments.length}`;
  const refs = groups.flatMap(({ content }) => content.docRefs ?? []).map(({ titleSnapshot }) => `- ${markdownText(titleSnapshot)}`);
  const pdfTitles = new Map(documents.filter(({ kind, trashedAt }) => kind === 'pdf' && trashedAt == null).map(({ id, title }) => [id, title]));
  const pageFrames = groups.flatMap(({ content }) => content.pageFrames).map(({ docId, page }) =>
    `- ${markdownText(pdfTitles.get(docId) ?? 'PDF')} · 第 ${page} 页 · ${markdownText(docId)}`);
  zip.file('notes.md', [`# ${title.replace(/[\r\n]/g, ' ')}`, summary, ...notes,
    ...(refs.length ? ['## 文档引用', refs.join('\n')] : []), ...(pageFrames.length ? ['## PDF 页框', pageFrames.join('\n')] : []),
    ...(attachments.length ? ['## 附件', ...attachments] : [])].join('\n\n'));
  return zip;
}

async function exportCanvas(document: InkDocument, options: ExportOptions, layers: readonly LayerMeta[],
  contentForTarget: ContentForTarget, docRefCover: (docId: string) => string | undefined,
  focused?: Pick<FocusedExportContext, 'targetId' | 'resource' | 'ownerDoc'>,
): Promise<ExportFile> {
  const targetId = focused?.targetId ?? options.targetId ?? resolveBoardCanvasTarget(document);
  const engine = options.canvasScope === 'selection' ? undefined : getChunkStoreEngineForTarget(targetId);
  if (!engine) return renderCanvasExport(document, targetId, options, layers, contentForTarget, docRefCover, focused);
  await waitForChunkTarget(targetId);
  return withPinnedExportTargets([engine], (targets) =>
    renderCanvasExport(document, targetId, options, layers, contentForTarget, docRefCover, focused, targets.get(targetId)));
}

async function renderCanvasExport(document: InkDocument, targetId: CanvasTargetId, options: ExportOptions, layers: readonly LayerMeta[],
  contentForTarget: ContentForTarget, docRefCover: (docId: string) => string | undefined,
  focused?: Pick<FocusedExportContext, 'targetId' | 'resource' | 'ownerDoc'>, target?: PinnedExportTarget,
): Promise<ExportFile> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  const state = useInkStore.getState();
  const owner = focused?.ownerDoc ?? state.documents.find(({ id }) => id === documentIdForTarget(targetId)) ?? document;
  const scratch = targetId.startsWith('pdf-scratch-');
  if (owner !== document) layers = normalizeLayers(owner.layers ?? state.layers);
  const content = options.canvasScope === 'selection' ? visibleLayerContent(options.selection ?? emptySelection, layers)
    : visibleLayerContent(contentForTarget(targetId), layers);
  const resourceArtboard = focused?.resource?.artboard;
  const legacyRootArtboard = targetId === `board:${owner.id}` ? owner.artboard : undefined;
  const artboard = getArtboardBounds(resourceArtboard ?? legacyRootArtboard);
  if (options.canvasScope === 'selection' && !hasContent(content)) throw new Error('请先选中要导出的内容');
  if (options.canvasScope === 'artboard' && !artboard) throw new Error('当前工作区未启用画板');
  const bounds = options.canvasScope === 'artboard' ? artboard! : exportBounds(content, options.padding, target?.pin, layers) ?? fallbackBounds;
  const defaultPaper = scratch && focused?.resource?.kind !== 'canvas' ? resolveScratchpadPaper(state, owner)
    : resolveBoardPaper(state, targetId.startsWith('board:') ? owner : undefined);
  const paper = options.paper ? focused?.resource?.paperOverride ?? defaultPaper : undefined;
  const label = focused?.resource?.label ?? document.title;
  if (options.mode === 'markdown') {
    const blob = await markdownZip(document, content, layers, state.documents, label,
      chunkStrokeCount(target?.pin, layers)).generateAsync({ type: 'blob', compression: 'DEFLATE' });
    return { name: `${safeName(label)}-markdown.zip`, blob };
  }
  const scale = options.scale === 300 ? 300 / 96 : options.scale;
  const pageFramePreview = await loadPageFramePreviews(content.pageFrames, scale, signal);
  const format = options.mode === 'annotated-pdf' ? 'pdf' : options.format;
  const previewLegacyWithV2 = state.stylusSettings.previewLegacyWithV2 ?? false;
  const renderOptions = { bounds, scale, paper, layers, docRefCover, pageFramePreview, previewLegacyWithV2, signal, onProgress };
  let blob: Blob;
  if (format === 'svg') {
    if (target) {
      const parts: Blob[] = [];
      for await (const markup of streamChunkedSvg(target.engine, content, renderOptions, target.pin)) {
        if (markup) parts.push(new Blob([markup]));
      }
      blob = new Blob(parts, { type: 'image/svg+xml' });
    } else {
      blob = new Blob([await generateSvg(content, bounds, paper, scale, layers, docRefCover,
        pageFramePreview, previewLegacyWithV2, { signal, onProgress })], { type: 'image/svg+xml' });
    }
  } else if (format === 'pdf') {
    blob = toBlob(await generateCanvasPdf(content, bounds, {
      ...renderOptions, scale: options.scale === 300 ? 1 : scale, imageScale: scale,
      strokeSource: target ? createChunkExportSource(target.engine, target.pin, layers, signal) : undefined,
    }), 'application/pdf');
  } else {
    const pngOptions = { ...renderOptions, padding: 0, dpi: options.scale === 300 ? 300 : undefined };
    blob = target ? await streamChunkedTileExport(target.engine, content, pngOptions, target.pin) : await selectionPng(content, pngOptions);
  }
  return { name: `${safeName(label)}.${format}`, blob };
}

function chunkStrokeCount(pin: PinnedChunkManifest | undefined, layers: readonly LayerMeta[]): number {
  if (!pin) return 0;
  const visibility = new Map(layers.map(({ id, visible, opacity }) => [id, visible && opacity > 0]));
  return Object.entries(pin.manifest.layerCounts).reduce((count, [id, strokes]) => count + (visibility.get(id) !== false ? strokes : 0), 0);
}

async function sourceBytes(document: InkDocument, options: ExportOptions): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const source = await documentSourceForExport(document, options.onPdfDownload);
  options.signal?.throwIfAborted();
  return source ? new Uint8Array(await source.arrayBuffer()) : undefined;
}

async function exportDocument(document: InkDocument, options: ExportOptions, focused?: FocusedExportContext): Promise<ExportFile> {
  const { signal } = options;
  signal?.throwIfAborted();
  const title = safeName(focused?.resource?.label ?? document.title);
  const engines = listChunkStoreEngines();
  const excludedStrokeTargets = engines.length ? new Set(engines.map(({ targetId }) => targetId)) : undefined;
  if (options.mode === 'inkos') {
    const root = focused?.rootDoc ?? document;
    let chunkEngines: typeof engines = [];
    const transfer = await workspaceTransfer(root.parentWorkspaceId ?? root.id, options.onPdfDownload, engines.length ? {
      excludedStrokeTargets,
      async beforeReadContent(rootDoc, childDocs, countLegacyStrokes) {
        const docs = [rootDoc, ...childDocs];
        const visible = workspaceTargetFilter(rootDoc.workspace!);
        chunkEngines = engines.filter(({ targetId }) => visible({ targetId }) && docs.some((doc) => belongsToDocument(targetId, doc)));
        if (options.backupFormat !== 'chunked' && chunkEngines.length) {
          const count = chunkEngines.reduce((total, engine) => total + engine.getTotalLiveStrokeCount(), 0);
          assertLegacyInkosV1StrokeLimit(count);
          assertLegacyInkosV1StrokeLimit(count + await countLegacyStrokes());
        }
      },
    } : undefined);
    signal?.throwIfAborted();
    const sources = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const [hash, blob] of transfer.sources) sources.set(hash, new Uint8Array(await blob.arrayBuffer()));
    const blob = options.backupFormat === 'chunked' && chunkEngines.length
      ? await makeChunkedWorkspacePackage(transfer, sources, chunkEngines, signal)
      : toBlob(await makeWorkspacePackage(transfer, sources, { chunkEngines, signal }), 'application/zip');
    return { name: `${safeName(transfer.document.title)}.inkos`, blob };
  }
  const state = useInkStore.getState();
  const layers = normalizeLayers(document.layers ?? state.layers);
  const selectionOnly = document.kind === 'board' && options.canvasScope === 'selection';
  const content = selectionOnly ? emptySelection : await readDocumentContent(document.id, excludedStrokeTargets);
  signal?.throwIfAborted();
  const documentContent = () => {
    const belongs = ({ targetId }: { targetId: CanvasTargetId }) => belongsToDocument(targetId, document);
    const { strokes, notes, clips, images, docRefs, pageFrames } = content;
    return { strokes: strokes.filter(belongs), notes: notes.filter(belongs), clips: clips.filter(belongs), images: images.filter(belongs),
      ...(docRefs?.length ? { docRefs: docRefs.filter(belongs) } : {}), pageFrames: pageFrames.filter(belongs) };
  };
  const contentForTarget = indexContent(content);
  const docRefCover = (docId: string) => state.documents.find((doc) => doc.id === docId && doc.trashedAt == null)?.coverDataUrl ?? undefined;
  if (focused?.kind === 'canvas' || focused?.kind === 'companion') {
    return exportCanvas(document, options, layers, contentForTarget, docRefCover, focused);
  }
  if (document.kind === 'board' && options.mode !== 'markdown') return exportCanvas(document, options, layers, contentForTarget, docRefCover, focused);
  const documentEngines = options.canvasScope === 'selection' && document.kind === 'board' ? []
    : engines.filter(({ targetId }) => belongsToDocument(targetId, document));
  return withPinnedExportTargets(documentEngines, (targets) => renderDocumentExport({ document, options, focused, title, layers,
    contentForTarget, documentContent, docRefCover, targets, state }));
}

async function renderDocumentExport({ document, options, focused, title, layers, contentForTarget, documentContent, docRefCover, targets, state }: {
  document: InkDocument;
  options: ExportOptions;
  focused?: FocusedExportContext;
  title: string;
  layers: readonly LayerMeta[];
  contentForTarget: ContentForTarget;
  documentContent: () => InkSelection;
  docRefCover: (id: string) => string | undefined;
  targets: ReadonlyMap<CanvasTargetId, PinnedExportTarget>;
  state: ReturnType<typeof useInkStore.getState>;
}): Promise<ExportFile> {
  const { signal, onProgress } = options;
  // Shelf exports can include files that have never been opened in a reader.
  const source = options.mode === 'annotated-pdf' ? await sourceBytes(document, options) : undefined;
  signal?.throwIfAborted();
  const docx = source && document.kind === 'docx' ? await import('../engine/docxConverter') : undefined;
  const parsed = docx && source ? await docx.convertDocx(source) : undefined;
  if (parsed) document = { ...document, pageCount: parsed.pages.length };
  if (source && document.kind === 'pdf' && !document.pageCount) {
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.load(source);
    document = { ...document, pageCount: pdf.getPageCount() };
  }
  const order = pageOrder(document);
  const getStrokeBounds = (targetId: CanvasTargetId) => {
    const pin = targets.get(targetId)?.pin;
    return pin ? getChunkExportBounds(pin.manifest, layers) : null;
  };
  const pages = getPages(document, focused ? { ...options, livePage: focused.livePage ?? options.livePage } : options, order, layers,
    contentForTarget, (targetId) => Boolean(getStrokeBounds(targetId)));
  if (options.mode === 'markdown') {
    const content = document.kind === 'board' ? options.canvasScope === 'selection' ? options.selection ?? emptySelection : documentContent()
      : pageContent(document, options, order, pages, contentForTarget);
    const targetIds = document.kind === 'board' ? [...targets.keys()] : pageTargets(document, options, order, pages);
    const count = targetIds.reduce((total, targetId) => total + chunkStrokeCount(targets.get(targetId)?.pin, layers), 0);
    const blob = await markdownZip(document, content, layers, state.documents, focused?.resource?.label ?? document.title, count)
      .generateAsync({ type: 'blob', compression: 'DEFLATE' });
    return { name: `${title}-markdown.zip`, blob };
  }
  if (!pages.length) throw new Error(`《${document.title}》没有符合条件的页面`);
  if (!source) throw new Error(`《${document.title}》缺少原始文件`);
  const exportedContent = visibleLayerContent(pageContent(document, options, order, pages, contentForTarget), layers);
  const pageFramePreview = await loadPageFramePreviews(exportedContent.pageFrames, 2, signal);
  const getStrokeSource = (targetId: CanvasTargetId) => {
    const target = targets.get(targetId);
    return target ? createChunkExportSource(target.engine, target.pin, layers, signal) : undefined;
  };
  const annotation = { docId: document.id, pages, getContent: contentForTarget, includeScratchpad: options.scratchpad,
    scratchpadPaper: resolveScratchpadPaper(state, document), layers, docRefCover, pageFramePreview, getStrokeBounds, getStrokeSource,
    previewLegacyWithV2: state.stylusSettings.previewLegacyWithV2 ?? false, signal, onProgress };
  if (document.kind === 'pdf') {
    const { virtualPages, hiddenPages } = document;
    return { name: `${title}.pdf`, blob: toBlob(await generateAnnotatedPdf(source, { ...annotation, virtualPages, hiddenPages }), 'application/pdf') };
  }
  if (!docx || !parsed) throw new Error(`无法读取《${document.title}》`);
  const { DOCX_PAGE_WIDTH, DOCX_PAGE_HEIGHT, DOCX_PAGE_PADDING, DOCX_CONTENT_STYLES } = docx;
  const bytes = await generateAnnotatedDocxPdf(parsed.pages, annotation, {
    width: DOCX_PAGE_WIDTH, height: DOCX_PAGE_HEIGHT, padding: DOCX_PAGE_PADDING, css: DOCX_CONTENT_STYLES,
  });
  return { name: `${title}.pdf`, blob: toBlob(bytes, 'application/pdf') };
}

async function exportWorkspaceZip(root: InkDocument, options: ExportOptions): Promise<ExportFile> {
  const engines = listChunkStoreEngines();
  const { document, childDocs, content } = await workspaceTransfer(root.id, options.onPdfDownload,
    engines.length ? { excludedStrokeTargets: new Set(engines.map(({ targetId }) => targetId)) } : undefined);
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  const config = document.workspace!;
  const documents = new Map([document, ...childDocs].map((doc) => [doc.id, doc]));
  const groups = new Map(config.groups?.map(({ id, name }) => [id, safeName(name)]));
  const zip = new JSZip();
  const names = new Set<string>();
  const contentForTarget = indexContent(content);
  const exportOptions: ExportOptions = { ...options, mode: 'annotated-pdf', pageScope: 'all', canvasScope: 'content', paper: true };
  const resources = config.resources.filter(({ kind }) => kind === 'canvas' || kind === 'pdf' || kind === 'docx');
  for (const [index, resource] of resources.entries()) {
    signal?.throwIfAborted();
    const report = onProgress ? (progress: number) => onProgress(0.9 * (index + progress) / resources.length) : undefined;
    const resourceOptions = { ...exportOptions, onProgress: report };
    const target = resource.legacyTargetId ?? resource.targetId;
    const owner = documents.get(resource.docId ?? (target ? documentIdForTarget(target) : resource.id));
    if (!owner) throw new Error(`无法读取资料「${resource.label}」`);
    const file = resource.kind === 'canvas' && target
      ? await exportCanvas(owner, resourceOptions, normalizeLayers(owner.layers), contentForTarget, (id) => documents.get(id)?.coverDataUrl ?? undefined,
        { targetId: target, ownerDoc: owner, resource })
      : await exportDocument(owner, resourceOptions);
    signal?.throwIfAborted();
    const group = resource.groupId && groups.get(resource.groupId);
    const base = (group ? `${group}/` : '') + safeName(resource.label);
    let path = `${base}.pdf`;
    for (let i = 2; names.has(path.toLowerCase()); i++) path = `${base} (${i}).pdf`;
    names.add(path.toLowerCase());
    zip.file(path, await file.blob.arrayBuffer());
    report?.(1);
  }
  if (!names.size) throw new Error('工作区暂无可导出的资料或画布');
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }, ({ percent }) => onProgress?.(0.9 + percent / 1000));
  signal?.throwIfAborted();
  return { name: `${safeName(root.title)}.zip`, blob };
}

export async function exportDocuments(documents: InkDocument[], options: ExportOptions, batch?: {
  forceZip?: boolean;
  folderName?: string;
  focused?: FocusedExportContext;
  workspaceZip?: boolean;
}): Promise<ExportFile> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  if (documents.length === 0) throw new Error('请选择要导出的文档');
  const render = (doc: InkDocument, renderOptions: ExportOptions) => batch?.workspaceZip
    ? exportWorkspaceZip(doc, renderOptions) : exportDocument(doc, renderOptions, batch?.focused);
  if (documents.length === 1 && !batch?.forceZip) {
    const file = await render(documents[0], options);
    signal?.throwIfAborted();
    onProgress?.(1);
    signal?.throwIfAborted();
    return file;
  }
  const zip = new JSZip();
  const names = new Set<string>();
  for (const [index, document] of documents.entries()) {
    signal?.throwIfAborted();
    const report = onProgress ? (progress: number) => onProgress(0.9 * (index + progress) / documents.length) : undefined;
    const file = await render(document, { ...options, onProgress: report });
    signal?.throwIfAborted();
    const dot = file.name.lastIndexOf('.');
    let name = file.name;
    let count = 2;
    while (names.has(name.toLocaleLowerCase())) name = `${file.name.slice(0, dot)} (${count++})${file.name.slice(dot)}`;
    names.add(name.toLocaleLowerCase());
    zip.file(name, await file.blob.arrayBuffer());
    report?.(1);
  }
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }, ({ percent }) => onProgress?.(0.9 + percent / 1000));
  signal?.throwIfAborted();
  return { name: `${safeName(batch?.folderName ?? '素幅')}.zip`, blob };
}

export async function downloadExport({ name, blob }: ExportFile): Promise<void> {
  await downloadBlob(blob, name, blob.type || undefined);
}
