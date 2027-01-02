import JSZip from 'jszip';
import { listChunkStoreEngines } from '../boardStore/chunkClientBridge';
import { type ChunkExportEngine, type PinnedExportTarget, withPinnedExportTargets } from '../boardStore/chunkStreamingExport';
import { validateSelection } from '../canvas/clipboard';
import { t } from '../i18n';
import { MAX_PDF_MARGIN_PX } from '../pdf/margin';
import { normalizeLayers } from '../store/layers';
import { normalizePageFrame } from '../store/pageFrames';
import { isDockNode } from '../store/dockLayout';
import type { WorkspaceTransfer } from '../store/workspaceTransfer';
import { documentIdForTarget } from '../sync/syncClient';
import type { CanvasTargetId, InkDocument, InkSelection, LayerMeta, PaperConfig, SpatialAnchor, SpatialLink, Stroke } from '../types/ink';
import { isInkosBackupFile } from '../utils/importFileClassifier';
import { sha256Bytes } from '../utils/sha256';
import { crc32 } from './streamingPng';

export interface InkOSBackup {
  document: InkDocument;
  content: InkSelection;
  layers: LayerMeta[];
  sourceBytes?: Uint8Array;
  paper?: PaperConfig;
  frames?: unknown[];
  clusters?: unknown[];
  childDocs?: InkDocument[];
  spatialLinks?: SpatialLink[];
  sources?: Map<string, Uint8Array<ArrayBuffer>>;
}

type BackupLayer = Omit<LayerMeta, 'opacity'> & { opacity?: number };
const autoLayerKeys = new Set<unknown>(normalizeLayers().map(({ autoKey }) => autoKey));

export const LEGACY_INKOS_V1_STROKE_CEILING = 200_000;

export class LegacyInkosV1StrokeLimitError extends Error {
  constructor(readonly strokeCount: number) {
    super(`笔迹数 ${strokeCount} 超过旧版 v1.0 .inkos 备份的 200,000 条上限。请使用 v1.1 分块归档导出。\n`
      + `The ${strokeCount} strokes exceed the 200,000-stroke limit for legacy v1.0 .inkos backup. Use v1.1 chunked archive export.`);
    this.name = 'LegacyInkosV1StrokeLimitError';
  }
}

export function assertLegacyInkosV1StrokeLimit(strokeCount: number): void {
  if (strokeCount > LEGACY_INKOS_V1_STROKE_CEILING) throw new LegacyInkosV1StrokeLimitError(strokeCount);
}

interface ChunkBackupOptions {
  chunkEngines?: readonly ChunkExportEngine[];
  signal?: AbortSignal;
}

function countLegacyBackupStrokes(strokes: readonly Stroke[], chunkTargets: ReadonlySet<CanvasTargetId>): number {
  if (!chunkTargets.size) return strokes.length;
  let count = 0;
  for (const stroke of strokes) if (!chunkTargets.has(stroke.targetId)) count++;
  return count;
}

function preflightLegacyBackup(strokes: readonly Stroke[], engines: readonly ChunkExportEngine[]): void {
  const targets = new Set(engines.map(({ targetId }) => targetId));
  const total = engines.reduce((sum, engine) => sum + engine.getTotalLiveStrokeCount(), 0);
  assertLegacyInkosV1StrokeLimit(total + countLegacyBackupStrokes(strokes, targets));
}

async function serializeLegacyStrokes(strokes: readonly Stroke[], targets: ReadonlyMap<CanvasTargetId, PinnedExportTarget>,
  signal?: AbortSignal, visit?: (stroke: Stroke) => void): Promise<string> {
  const legacyCount = countLegacyBackupStrokes(strokes, new Set(targets.keys()));
  const chunkCount = [...targets.values()].reduce((sum, { pin }) => sum + pin.manifest.totalStrokes, 0);
  assertLegacyInkosV1StrokeLimit(legacyCount + chunkCount);
  const parts: string[] = ['['];
  const append = (stroke: Stroke) => {
    visit?.(stroke);
    if (parts.length > 1) parts.push(',');
    parts.push(JSON.stringify(stroke));
  };
  for (const stroke of strokes) if (!targets.has(stroke.targetId)) append(stroke);
  for (const { engine, pin } of targets.values()) {
    for await (const batch of engine.iterateChunkBatches({ pin, evict: true })) {
      signal?.throwIfAborted();
      for (const stroke of batch.strokes) append(stroke);
    }
  }
  signal?.throwIfAborted();
  parts.push(']');
  return parts.join('');
}

function manifestWithStrokes(manifest: Record<string, unknown>, strokeJson: string): string {
  return `${JSON.stringify(manifest).slice(0, -1)},"strokes":${strokeJson}}`;
}

export function belongsToDocument(targetId: string, document: Pick<InkDocument, 'id' | 'kind'>): boolean {
  if (targetId === `pdf-scratch-doc:${document.id}`) return true;
  const canvasPrefix = `workspace-canvas:${document.id}:`;
  if (targetId.startsWith(canvasPrefix) && targetId.length > canvasPrefix.length) return true;
  if (document.kind === 'board') return targetId === `board:${document.id}`;
  const prefix = targetId.startsWith('pdf-scratch-page:') ? `pdf-scratch-page:${document.id}:` : `${document.kind}-page:${document.id}:`;
  return targetId.startsWith(prefix) && /^[1-9]\d*$/.test(targetId.slice(prefix.length));
}

export async function makeInkOSPackage(backup: Omit<InkOSBackup, 'layers'> & { layers: readonly BackupLayer[] },
  options: ChunkBackupOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  if (backup.childDocs) {
    return makeWorkspacePackage({ ...backup, childDocs: backup.childDocs, spatialLinks: backup.spatialLinks ?? [] }, backup.sources ?? new Map(), options);
  }
  const { document, content, layers, sourceBytes, paper = document.paperOverride ?? document.paper } = backup;
  const engines = options.chunkEngines ?? listChunkStoreEngines().filter(({ targetId }) => belongsToDocument(targetId, document));
  preflightLegacyBackup(content.strokes, engines);
  const frames = backup.frames ?? document.frames ?? (document.artboard && document.artboard.preset !== 'infinite' ? [document.artboard] : []);
  const grouped = new Map<string, { id: string; targetId: string; strokeIds: string[] }>();
  const addToCluster = (stroke: Stroke) => {
    if (stroke.cluster_id === null) return;
    const key = `${stroke.targetId}:${stroke.cluster_id}`;
    const cluster = grouped.get(key);
    if (cluster) cluster.strokeIds.push(stroke.id);
    else grouped.set(key, { id: stroke.cluster_id, targetId: stroke.targetId, strokeIds: [stroke.id] });
  };
  if (document.kind !== 'board' && (!sourceBytes || !document.sourceSha256)) throw new Error('缺少原始文档文件');
  const zip = new JSZip();
  const { strokes, ...objects } = content;
  const clusterMetadata = backup.clusters ?? document.clusters;
  const common = { schemaVersion: '1.0', document, layers, paper, frames, sourceSha256: document.sourceSha256 };
  const pageFrames = (content.pageFrames ?? []).map(normalizePageFrame);
  if (engines.length) {
    const strokeJson = await withPinnedExportTargets(engines, (targets) =>
      serializeLegacyStrokes(strokes, targets, options.signal, clusterMetadata ? undefined : addToCluster));
    zip.file('manifest.json', manifestWithStrokes({ ...common, clusters: clusterMetadata ?? [...grouped.values()], ...objects, pageFrames }, strokeJson));
  } else {
    if (!clusterMetadata) for (const stroke of strokes) addToCluster(stroke);
    zip.file('manifest.json', JSON.stringify({ ...common, clusters: clusterMetadata ?? [...grouped.values()], ...content, pageFrames }));
  }
  if (sourceBytes && document.sourceSha256) zip.file(`source/${document.sourceSha256}.${document.kind}`, sourceBytes);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }) as Promise<Uint8Array<ArrayBuffer>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function isValidHex(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const value = raw.trim().replace(/^#/, '');
  return /^[0-9a-f]{3}$/i.test(value) || /^[0-9a-f]{6}$/i.test(value);
}

function isPaper(value: unknown): value is PaperConfig {
  return isRecord(value) && ['blank', 'ruled', 'dot-ruled', 'dot', 'grid', 'engineering', 'isometric', 'cornell'].includes(String(value.pattern))
    && ['auto', 'kokuyo', 'cream', 'white', 'mist', 'sage', 'ice', 'blush', 'kraft', 'dark', 'chalkboard', 'blueprint', 'sepia', 'soft-gray'].includes(String(value.tone))
    && typeof value.spacing === 'number' && Number.isFinite(value.spacing) && value.spacing > 0
    && typeof value.opacity === 'number' && value.opacity >= 0 && value.opacity <= 1
    && (value.customBgColor === undefined || isValidHex(value.customBgColor))
    && (value.customLineColor === undefined || isValidHex(value.customLineColor));
}

function isDocument(value: unknown): value is InkDocument {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string'
    || !['board', 'pdf', 'docx'].includes(String(value.kind)) || !isRecord(value.readingState)
    || !(value.folderId === null || typeof value.folderId === 'string') || !Array.isArray(value.tags) || !value.tags.every((tag) => typeof tag === 'string')
    || typeof value.starred !== 'boolean' || typeof value.pinned !== 'boolean' || !(value.trashedAt === null || Number.isFinite(value.trashedAt))
    || !(value.coverDataUrl === null || (typeof value.coverDataUrl === 'string' && /^data:image\/(?:png|webp|jpeg);base64,/i.test(value.coverDataUrl)))
    || (value.coverBlobSha256 != null && !isHash(value.coverBlobSha256))
    || !['local-only', 'synced', 'cloud-only', 'pinned-offline', 'syncing', 'unsynced', 'error'].includes(String(value.syncState))
    || (value.sourceSha256 !== null && !isHash(value.sourceSha256))
    || (value.kind !== 'board' && !isHash(value.sourceSha256))
    || !Number.isSafeInteger(value.pageCount) || (value.pageCount as number) < 0 || (value.pageCount as number) > 100_000 || !Number.isFinite(value.createdAt)
    || !Number.isFinite(value.updatedAt) || !Number.isFinite(value.lastOpenedAt)) return false;
  const { readingState, paper, paperOverride, scratchpadPaperOverride, layerMode, activeLayerId, artboard, virtualPages, hiddenPages } = value;
  const { marginPx } = readingState;
  if (![readingState.page, readingState.scrollY, readingState.zoom, readingState.cameraX, readingState.cameraY, readingState.scratchpadSplitRatio].every(Number.isFinite)
    || !Number.isSafeInteger(readingState.page) || Number(readingState.page) < 1 || Number(readingState.scrollY) < 0
    || Number(readingState.zoom) < .1 || Number(readingState.zoom) > 5
    || Number(readingState.scratchpadSplitRatio) <= 0 || Number(readingState.scratchpadSplitRatio) >= 1
    || typeof readingState.scratchpadOpen !== 'boolean'
    || (marginPx !== undefined && (typeof marginPx !== 'number' || !Number.isFinite(marginPx) || marginPx < 0 || marginPx > MAX_PDF_MARGIN_PX))
    || [paper, paperOverride, scratchpadPaperOverride].some((config) => config !== undefined && !isPaper(config))
    || (layerMode !== undefined && layerMode !== 'auto' && layerMode !== 'manual')
    || (activeLayerId !== undefined && (typeof activeLayerId !== 'string' || !activeLayerId))) return false;
  if (artboard !== undefined && (!isRecord(artboard) || !['infinite', 'a4-portrait', 'a4-landscape', 'a3-portrait', '16:9', '4:3', 'custom'].includes(String(artboard.preset))
    || ![artboard.width, artboard.height].every(Number.isFinite) || (artboard.x !== undefined && !Number.isFinite(artboard.x))
    || (artboard.y !== undefined && !Number.isFinite(artboard.y)))) return false;
  if (value.layers !== undefined && !isLayers(value.layers)) return false;
  if (hiddenPages !== undefined && (!Array.isArray(hiddenPages) || !hiddenPages.every((id, index) =>
    Number.isSafeInteger(id) && id >= 1 && id <= Number(value.pageCount) && (index === 0 || id > hiddenPages[index - 1])))) return false;
  return virtualPages === undefined || (Array.isArray(virtualPages) && virtualPages.every((page) => isRecord(page)
    && Number.isSafeInteger(page.id) && Number.isSafeInteger(page.afterPage)
    && ['blank', 'ruled', 'dot-ruled', 'dot', 'grid', 'engineering', 'isometric', 'cornell'].includes(String(page.paper))
    && (page.paperConfig === undefined || isPaper(page.paperConfig))));
}

function isLayers(value: unknown): value is BackupLayer[] {
  return Array.isArray(value) && value.every((layer) => isRecord(layer) && typeof layer.id === 'string' && layer.id.length > 0
    && typeof layer.name === 'string' && typeof layer.visible === 'boolean' && typeof layer.locked === 'boolean'
    && (layer.isAiLayer === undefined || typeof layer.isAiLayer === 'boolean')
    && (layer.system === undefined || typeof layer.system === 'boolean')
    && (layer.autoKey === undefined || autoLayerKeys.has(layer.autoKey))
    && (layer.opacity === undefined || (typeof layer.opacity === 'number' && Number.isFinite(layer.opacity))));
}

function isAnchor(value: unknown): value is SpatialAnchor {
  if (!isRecord(value) || typeof value.docId !== 'string' || !value.docId || typeof value.targetId !== 'string'
    || !['pdf-region', 'canvas-selection', 'clip', 'note', 'document', 'image-region', 'video-timestamp', 'web-anchor']
      .includes(String(value.kind))) return false;
  const { bbox, elementIds } = value;
  return isRecord(bbox) && [bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].every(Number.isFinite)
    && (elementIds === undefined || (Array.isArray(elementIds) && elementIds.every((id) => typeof id === 'string')));
}

function isLink(value: unknown): value is SpatialLink {
  return isRecord(value) && typeof value.id === 'string' && !!value.id && Number.isFinite(value.createdAt)
    && (value.kind === 'link' || value.kind === 'clip') && isAnchor(value.from) && isAnchor(value.to);
}

function isExternalDriveSource(value: unknown): boolean {
  return isRecord(value) && (value.provider === 'baidu' || value.provider === 'webdav')
    && typeof value.path === 'string' && value.path.length > 0
    && [value.fsId, value.connectionId, value.label].every((field) => field === undefined || typeof field === 'string')
    && (value.size === undefined || (typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0));
}

function validateWorkspace({ document, childDocs, content, spatialLinks }: WorkspaceTransfer) {
  const documents = new Map([document, ...childDocs].map((doc) => [doc.id, doc]));
  const config = document.workspace;
  if (document.parentWorkspaceId || documents.size !== childDocs.length + 1
    || childDocs.some((doc) => doc.parentWorkspaceId !== document.id || doc.trashedAt !== null || doc.workspace)
    || !config || !Array.isArray(config.resources) || !Array.isArray(config.panes)
    || (config.dockRoot !== undefined && !isDockNode(config.dockRoot))
    || config.resources.some((resource) => {
      if (!isRecord(resource) || typeof resource.id !== 'string' || typeof resource.label !== 'string') return true;
      if (resource.externalSource !== undefined) return resource.kind !== 'video' || !isExternalDriveSource(resource.externalSource);
      if (resource.kind === 'pdf' || resource.kind === 'docx') return documents.get(resource.docId ?? resource.id)?.kind !== resource.kind;
      if (resource.kind === 'blockdoc') {
        return !Array.isArray(resource.blockDoc?.blocks) || !Array.isArray(resource.blockDoc.quoteCards);
      }
      if (resource.kind === 'companion') return false;
      if (resource.kind === 'web') return typeof resource.url !== 'string' || !/^https?:\/\//i.test(resource.url);
      if (resource.kind === 'image' || resource.kind === 'video') return !isHash(resource.blobId);
      if (resource.kind !== 'canvas' || !(resource.targetId || resource.legacyTargetId)) return true;
      return [resource.targetId, resource.legacyTargetId].some((id) => id !== undefined &&
        (typeof id !== 'string' || !documents.has(documentIdForTarget(id))));
    })) throw new Error('工作区资料或布局不完整');
  const ids = new Set<string>();
  for (const collection of [content.strokes, content.notes, content.images, content.clips, content.docRefs ?? [], content.pageFrames]) {
    for (const { id, targetId } of collection) {
      const owner = documents.get(documentIdForTarget(targetId));
      if (!owner || !belongsToDocument(targetId, owner) || ids.has(id)) throw new Error('备份包含无效的画布数据');
      ids.add(id);
    }
  }
  if (new Set(spatialLinks.map(({ id }) => id)).size !== spatialLinks.length
    || spatialLinks.some((link) => link.workspaceId !== document.id)) throw new Error('备份包含无效的空间链接');
}

function sourcePaths({ document, childDocs }: WorkspaceTransfer) {
  const paths = new Map<string, string>();
  for (const doc of [document, ...childDocs]) {
    if (doc.kind === 'board') continue;
    const hash = doc.sourceSha256;
    if (!isHash(hash)) throw new Error(`《${doc.title}》缺少原始文档文件`);
    if (!paths.has(hash)) paths.set(hash, `sources/${hash}.${doc.kind}`);
  }
  for (const { kind, blobId, externalSource } of document.workspace?.resources ?? []) {
    if (!externalSource && (kind === 'image' || kind === 'video') && blobId && !paths.has(blobId)) {
      paths.set(blobId, `sources/${blobId}.${kind}`);
    }
  }
  return paths;
}

export async function makeWorkspacePackage(workspace: WorkspaceTransfer, sources: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  options: ChunkBackupOptions = {}) {
  validateWorkspace(workspace);
  const { document: rootDoc, childDocs, content, spatialLinks } = workspace;
  const zip = new JSZip();
  const fields = { schemaVersion: '2.0', rootDoc, childDocs, spatialLinks };
  const pageFrames = content.pageFrames.map(normalizePageFrame);
  const engines = options.chunkEngines ?? [];
  if (engines.length) {
    preflightLegacyBackup(content.strokes, engines);
    const { strokes, ...objects } = content;
    const strokeJson = await withPinnedExportTargets(engines, (targets) => serializeLegacyStrokes(strokes, targets, options.signal));
    zip.file('manifest.json', manifestWithStrokes({ ...fields, ...objects, pageFrames }, strokeJson));
  } else {
    zip.file('manifest.json', JSON.stringify({ ...fields, ...content, pageFrames }));
  }
  for (const [hash, path] of sourcePaths(workspace)) {
    const bytes = sources.get(hash);
    if (!bytes) throw new Error('备份缺少原始文档文件');
    zip.file(path, bytes);
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }) as Promise<Uint8Array<ArrayBuffer>>;
}

/** Store immutable chunk files in ZIP entries without retaining their JS input buffers. */
class ChunkArchiveZip {
  private readonly files: Blob[] = [];
  private readonly directory: Blob[] = [];
  private offset = 0;
  private directoryBytes = 0;
  private needsZip64 = false;

  add(path: string, bytes: Uint8Array): void {
    const name = new TextEncoder().encode(path);
    if (name.length > 0xffff) throw new RangeError('ZIP entry name is too long');
    const longOffset = this.offset >= 0xffffffff;
    const largeEntry = bytes.length >= 0xffffffff;
    const zip64 = longOffset || largeEntry;
    this.needsZip64 ||= zip64;
    const checksum = crc32(bytes);
    const localExtra = largeEntry ? 20 : 0;
    const local = new Uint8Array(30 + name.length + localExtra);
    const header = new DataView(local.buffer);
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, zip64 ? 45 : 20, true);
    header.setUint16(6, 0x0800, true); // UTF-8 names
    header.setUint16(12, 33, true); // 1980-01-01
    header.setUint32(14, checksum, true);
    header.setUint32(18, largeEntry ? 0xffffffff : bytes.length, true);
    header.setUint32(22, largeEntry ? 0xffffffff : bytes.length, true);
    header.setUint16(26, name.length, true);
    header.setUint16(28, localExtra, true);
    local.set(name, 30);
    if (largeEntry) {
      const extra = 30 + name.length;
      header.setUint16(extra, 1, true);
      header.setUint16(extra + 2, 16, true);
      header.setBigUint64(extra + 4, BigInt(bytes.length), true);
      header.setBigUint64(extra + 12, BigInt(bytes.length), true);
    }

    const entryExtra = zip64 ? 4 + (largeEntry ? 16 : 0) + (longOffset ? 8 : 0) : 0;
    const entry = new Uint8Array(46 + name.length + entryExtra);
    const entryHeader = new DataView(entry.buffer);
    entryHeader.setUint32(0, 0x02014b50, true);
    entryHeader.setUint16(4, zip64 ? 45 : 20, true);
    entry.set(local.subarray(4, 30), 6);
    entryHeader.setUint16(30, entryExtra, true);
    entryHeader.setUint32(42, longOffset ? 0xffffffff : this.offset, true);
    entry.set(name, 46);
    if (zip64) {
      const extra = 46 + name.length;
      entryHeader.setUint16(extra, 1, true);
      entryHeader.setUint16(extra + 2, entryExtra - 4, true);
      if (largeEntry) {
        entryHeader.setBigUint64(extra + 4, BigInt(bytes.length), true);
        entryHeader.setBigUint64(extra + 12, BigInt(bytes.length), true);
      }
      if (longOffset) entryHeader.setBigUint64(extra + 4 + (largeEntry ? 16 : 0), BigInt(this.offset), true);
    }
    // A Blob snapshots the entry so the storage read buffer can be collected.
    this.files.push(new Blob([local, bytes as Uint8Array<ArrayBuffer>]));
    this.directory.push(new Blob([entry]));
    this.offset += local.length + bytes.length;
    this.directoryBytes += entry.length;
  }

  finish(): Blob {
    const entryCount = this.directory.length;
    const needsZip64 = this.needsZip64 || entryCount >= 0xffff || this.offset >= 0xffffffff || this.directoryBytes >= 0xffffffff;
    const end = new Uint8Array(22);
    const footer = new DataView(end.buffer);
    footer.setUint32(0, 0x06054b50, true);
    footer.setUint16(8, needsZip64 ? 0xffff : entryCount, true);
    footer.setUint16(10, needsZip64 ? 0xffff : entryCount, true);
    footer.setUint32(12, needsZip64 ? 0xffffffff : this.directoryBytes, true);
    footer.setUint32(16, needsZip64 ? 0xffffffff : this.offset, true);
    const parts: BlobPart[] = [...this.files, ...this.directory];
    if (needsZip64) {
      const records = new Uint8Array(76);
      const archiveEnd = new DataView(records.buffer);
      archiveEnd.setUint32(0, 0x06064b50, true);
      archiveEnd.setBigUint64(4, 44n, true);
      archiveEnd.setUint16(12, 45, true);
      archiveEnd.setUint16(14, 45, true);
      archiveEnd.setBigUint64(24, BigInt(entryCount), true);
      archiveEnd.setBigUint64(32, BigInt(entryCount), true);
      archiveEnd.setBigUint64(40, BigInt(this.directoryBytes), true);
      archiveEnd.setBigUint64(48, BigInt(this.offset), true);
      archiveEnd.setUint32(56, 0x07064b50, true);
      archiveEnd.setBigUint64(64, BigInt(this.offset + this.directoryBytes), true);
      archiveEnd.setUint32(72, 1, true);
      parts.push(records);
    }
    parts.push(end);
    return new Blob(parts, { type: 'application/zip' });
  }
}

export async function makeChunkedWorkspacePackage(workspace: WorkspaceTransfer, sources: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  engines: readonly ChunkExportEngine[], signal?: AbortSignal): Promise<Blob> {
  validateWorkspace(workspace);
  const { document: rootDoc, childDocs, content, spatialLinks } = workspace;
  return withPinnedExportTargets(engines, async (targets) => {
    const zip = new ChunkArchiveZip();
    const chunkTargets = [...targets.values()].map(({ pin }) => pin.manifest);
    zip.add('manifest.json', new TextEncoder().encode(JSON.stringify({ schemaVersion: '1.1', rootDoc, childDocs, spatialLinks,
      ...content, strokes: content.strokes.filter(({ targetId }) => !targets.has(targetId)),
      pageFrames: content.pageFrames.map(normalizePageFrame), chunkTargets })));
    for (const [index, { engine, pin }] of [...targets.values()].entries()) {
      for await (const { chunkKey, bytes } of engine.iterateChunkBlobs({ pin })) {
        signal?.throwIfAborted();
        zip.add(`chunks/${index}/${chunkKey}.fchk`, bytes);
      }
    }
    for (const [hash, path] of sourcePaths(workspace)) {
      signal?.throwIfAborted();
      const bytes = sources.get(hash);
      if (!bytes) throw new Error('备份缺少原始文档文件');
      zip.add(path, bytes);
    }
    return zip.finish();
  });
}

export interface BackupReadProgress {
  stage: 'reading' | 'verifying';
  percent: number;
  completed?: number;
  total?: number;
}

interface ReadInkOSPackageOptions {
  onProgress?(progress: BackupReadProgress): void;
}

export interface ZipExtractProgress {
  stage: 'reading' | 'unpacking';
  percent: number;
  completed?: number;
  total?: number;
  currentName?: string;
}

interface ExtractZipOptions {
  onProgress?(progress: ZipExtractProgress): void;
  maxEntries?: number;
}

type BackupInput = Blob | ArrayBuffer | Uint8Array;

async function readBinaryInput(input: BackupInput): Promise<ArrayBuffer | Uint8Array> {
  if (!(input instanceof Blob)) return input;
  if (typeof input.arrayBuffer === 'function') return input.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(input);
  });
}

const MAX_ZIP_BACKUP_ENTRIES = 200;

export async function extractInkOSPackagesFromZip(input: BackupInput, {
  onProgress, maxEntries = MAX_ZIP_BACKUP_ENTRIES,
}: ExtractZipOptions = {}): Promise<File[]> {
  onProgress?.({ stage: 'reading', percent: 10 });
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(await readBinaryInput(input));
  } catch (cause) {
    throw new Error(t('import.zipUnreadable'), { cause });
  }
  const entries = Object.values(zip.files).flatMap((entry) => {
    const parts = entry.name.split(/[\\/]/);
    const name = parts.at(-1) ?? '';
    return !entry.dir && !parts.includes('__MACOSX') && !name.startsWith('._') && isInkosBackupFile({ name }) ? [{ entry, name }] : [];
  });
  const total = entries.length;
  if (!total) throw new Error(t('import.zipNoBackups'));
  if (total > maxEntries) throw new Error(t('import.zipTooManyBackups', { limit: maxEntries }));

  const files: File[] = [];
  for (const [index, { entry, name }] of entries.entries()) {
    onProgress?.({ stage: 'unpacking', percent: 15 + Math.round(80 * index / total), completed: index, total, currentName: name });
    try {
      const bytes = await entry.async('uint8array') as Uint8Array<ArrayBuffer>;
      files.push(new File([bytes], name, { type: 'application/octet-stream' }));
    } catch (cause) {
      throw new Error(t('import.zipUnreadable'), { cause });
    }
  }
  onProgress?.({ stage: 'unpacking', percent: 100, completed: total, total });
  return files;
}

type RestoredBackup = InkOSBackup & { frames: unknown[]; clusters: unknown[] };

async function readWorkspacePackage(zip: JSZip, manifest: Record<string, unknown>, onProgress?: ReadInkOSPackageOptions['onProgress']): Promise<RestoredBackup> {
  const { rootDoc: document, childDocs, spatialLinks } = manifest;
  const content = validateSelection(manifest);
  if (!isDocument(document) || !Array.isArray(childDocs) || !childDocs.every(isDocument)
    || !Array.isArray(spatialLinks) || !spatialLinks.every(isLink) || !content) throw new Error('无效的 .inkos 2.0 备份');
  const workspace = { document, childDocs, content, spatialLinks };
  validateWorkspace(workspace);
  const sources = new Map<string, Uint8Array<ArrayBuffer>>();
  const paths = sourcePaths(workspace);
  const total = paths.size;
  onProgress?.({ stage: 'verifying', percent: 35, completed: 0, total });
  for (const [hash, path] of paths) {
    const file = zip.file(path);
    if (!file) throw new Error('备份缺少原始文档文件');
    const bytes = await file.async('uint8array') as Uint8Array<ArrayBuffer>;
    if (await sha256Bytes(bytes) !== hash) {
      throw new Error('备份中的原始文档校验失败');
    }
    sources.set(hash, bytes);
    const completed = sources.size;
    onProgress?.({ stage: 'verifying', percent: 35 + Math.round(60 * completed / total), completed, total });
  }
  onProgress?.({ stage: 'verifying', percent: 100, completed: total, total });
  return { ...workspace, sources, layers: normalizeLayers(document.layers), paper: document.paper,
    frames: document.frames ?? [], clusters: document.clusters ?? [] };
}

export async function readInkOSPackage(input: BackupInput, { onProgress }: ReadInkOSPackageOptions = {}): Promise<RestoredBackup> {
  onProgress?.({ stage: 'reading', percent: 10 });
  const zip = await JSZip.loadAsync(await readBinaryInput(input));
  const entry = zip.file('manifest.json');
  if (!entry) throw new Error('备份缺少 manifest.json');
  onProgress?.({ stage: 'reading', percent: 25 });
  const manifest: unknown = JSON.parse(await entry.async('string'));
  if (isRecord(manifest) && manifest.schemaVersion === '2.0') return readWorkspacePackage(zip, manifest, onProgress);
  if (isRecord(manifest) && manifest.schemaVersion === '1.1') {
    throw new Error('当前版本不支持导入 v1.1 分块归档。\nThis version cannot import v1.1 chunked archives.');
  }
  if (!isRecord(manifest) || manifest.schemaVersion !== '1.0' || !isDocument(manifest.document)
    || !isLayers(manifest.layers) || (manifest.paper !== undefined && !isPaper(manifest.paper))
    || !Array.isArray(manifest.frames) || !Array.isArray(manifest.clusters) || manifest.sourceSha256 !== manifest.document.sourceSha256) {
    throw new Error('无效的 .inkos 1.0 备份');
  }
  const { document, layers, paper, frames, clusters } = manifest;
  const content = validateSelection(manifest);
  if (!content || [...content.strokes, ...content.images, ...content.clips, ...content.notes, ...(content.docRefs ?? []), ...content.pageFrames]
    .some(({ targetId }) => !belongsToDocument(targetId, document))) {
    throw new Error('备份包含无效的画布数据');
  }
  let sourceBytes: Uint8Array<ArrayBuffer> | undefined;
  if (document.kind !== 'board') {
    onProgress?.({ stage: 'verifying', percent: 45, completed: 0, total: 1 });
    const source = zip.file(`source/${document.sourceSha256}.${document.kind}`);
    if (!source) throw new Error('备份缺少原始文档文件');
    sourceBytes = await source.async('uint8array') as Uint8Array<ArrayBuffer>;
    if (await sha256Bytes(sourceBytes) !== document.sourceSha256) {
      throw new Error('备份中的原始文档校验失败');
    }
  }
  const total = document.kind === 'board' ? 0 : 1;
  onProgress?.({ stage: 'verifying', percent: 100, completed: total, total });
  return {
    document: document.layers ? { ...document, layers: normalizeLayers(document.layers) } : document,
    content, layers: normalizeLayers(layers), sourceBytes, paper, frames, clusters,
  };
}
