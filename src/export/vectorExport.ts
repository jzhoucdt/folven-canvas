import { getSelectionBounds } from '../canvas/geometry';
import type { ExportStrokeSource } from '../boardStore/chunkStreamingExport';
import { groupLayerContent } from '../canvas/layerContent';
import { escapeHtml } from '../canvas/markdown';
import { isDarkPaper, resolvePaperBackground, resolvePaperLineColor } from '../canvas/paperRenderer';
import { shapePaint, traceShapeStroke, type StrokePath } from '../canvas/shapePaint';
import { neonPaintLayers, strokeStyle, tracePencilGrain, traceStroke } from '../canvas/strokeRenderer';
import { activeRulerSnap, smoothPoints } from '../engine/pressure';
import { cachedPageFrameCanvas } from '../pdf/previewBitmapCache';
import { DOC_REF_TITLE_HEIGHT, docRefPreviewHeight } from '../store/docRefCards';
import { resolveEntityImageBlob } from '../sync/clipBlobStorage';
import type { BBox, CanvasImage, CanvasPageFrame, DocRefCard, InkSelection, LayerMeta, MarkdownNote, PaperConfig, PdfClipCard, ShapeStrokeData, Stroke } from '../types/ink';
import { prepareStrokeGeometry } from '../workers/inkGeometry';
import type { PageFramePreview } from './pageFramePreviews';

const INLINE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,/i;

export interface SvgExportOptions {
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  resolveImageSource?: (object: CanvasImage | PdfClipCard) => Promise<string | null | undefined> | string | null | undefined;
}

export const area = (bounds: BBox) => ({
  width: Math.max(1, bounds.maxX - bounds.minX), height: Math.max(1, bounds.maxY - bounds.minY),
});

export function computeContentBounds(content: InkSelection, padding = 0): BBox | null {
  const bounds = getSelectionBounds({ ...content, notes: content.notes.map((note) => note.collapsed ? { ...note, height: 32 } : note) });
  if (!bounds) return null;
  const inset = Number.isFinite(padding) ? Math.max(0, padding) : 0;
  return { minX: bounds.minX - inset, minY: bounds.minY - inset, maxX: bounds.maxX + inset, maxY: bounds.maxY + inset };
}

function sniffImageMime(bytes: Uint8Array, fallback?: string): string {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (fallback && /^image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif|x-icon|vnd\.microsoft\.icon)$/i.test(fallback)) {
    return fallback.toLowerCase();
  }
  return 'image/png';
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
    let piece = '';
    for (let i = 0; i < slice.length; i++) piece += String.fromCharCode(slice[i]);
    binary += piece;
  }
  return btoa(binary);
}

async function blobToEmbeddedDataUrl(blob: Blob, fallbackMime?: string): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mime = sniffImageMime(bytes, blob.type || fallbackMime);
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

async function ensureEmbeddedDataUrl(source: string | null | undefined, fallbackMime?: string): Promise<string | undefined> {
  if (!source) return undefined;
  if (INLINE_DATA_IMAGE_RE.test(source)) return source;
  if (/^(?:blob:|data:image\/)/i.test(source)) {
    try {
      const response = await fetch(source);
      if (response.ok) return await blobToEmbeddedDataUrl(await response.blob(), fallbackMime);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function resolveImageDataUri(
  object: CanvasImage | PdfClipCard,
  resolveImageSource?: SvgExportOptions['resolveImageSource'],
): Promise<string | undefined> {
  if (resolveImageSource) {
    const provided = await resolveImageSource(object);
    if (provided !== undefined) {
      return ensureEmbeddedDataUrl(provided, object.imageMime);
    }
  }
  const direct = await ensureEmbeddedDataUrl(object.imageDataUrl, object.imageMime);
  if (direct) return direct;
  const blob = await resolveEntityImageBlob(object);
  if (!blob) return undefined;
  return blobToEmbeddedDataUrl(blob, object.imageMime);
}

function vectorPath(trace: (path: StrokePath) => void): string {
  const commands: string[] = [];
  const add = (name: string, ...args: number[]) => commands.push(`${name}${args.map((n) => Math.round(n * 1e5) / 1e5).join(' ')}`);
  let currentX = 0, currentY = 0;
  const to = (name: string, x: number, y: number) => {
    add(name, x, y);
    currentX = x;
    currentY = y;
  };
  trace({
    moveTo: (x, y) => to('M', x, y),
    lineTo: (x, y) => to('L', x, y),
    quadraticCurveTo: (x, y, endX, endY) => {
      // Express the quadratic exactly as a cubic for PDF's path operators.
      add('C', (currentX + 2 * x) / 3, (currentY + 2 * y) / 3, (endX + 2 * x) / 3, (endY + 2 * y) / 3, endX, endY);
      currentX = endX;
      currentY = endY;
    },
    bezierCurveTo: (x1, y1, x2, y2, x, y) => {
      add('C', x1, y1, x2, y2, x, y);
      currentX = x;
      currentY = y;
    },
    // Two Béziers per half ellipse avoid parser-specific SVG arc handling.
    ellipse: (x, y, rx, ry, angle) => {
      const sine = Math.sin(angle), cosine = Math.cos(angle), k = .5522847498307936;
      const point = (px: number, py: number) => [x + px * rx * cosine - py * ry * sine, y + px * rx * sine + py * ry * cosine];
      add('M', ...point(1, 0));
      add('C', ...point(1, k), ...point(k, 1), ...point(0, 1));
      add('C', ...point(-k, 1), ...point(-1, k), ...point(-1, 0));
      add('C', ...point(-1, -k), ...point(-k, -1), ...point(0, -1));
      add('C', ...point(k, -1), ...point(1, -k), ...point(1, 0));
      add('Z');
    },
    closePath: () => add('Z'),
  });
  return commands.join(' ');
}

export function strokeVector(stroke: Stroke, previewLegacyWithV2 = false) {
  return { path: vectorPath((path) => traceStroke(path, stroke, prepareStrokeGeometry(stroke, 1, { previewLegacyWithV2 }))),
    ...strokeStyle(stroke) };
}

export function shapeVector(shape: ShapeStrokeData, opacity: number, dark: boolean) {
  const paint = shapePaint(shape, opacity, false, dark);
  const path = vectorPath((path) => traceShapeStroke(path, shape));
  return [
    ...[paint.fill, paint.border].flatMap((part) => part ? [{ ...part, path }] : []),
    ...paint.decorations.map(({ trace, ...part }) => ({ ...part, path: vectorPath(trace) })),
  ].filter(({ path }) => path);
}

export function pencilGrain(stroke: Stroke): string {
  const dots: string[] = [];
  const ruler = stroke.brush.kind === 'pencil' ? activeRulerSnap(stroke) : undefined;
  const points = ruler ? smoothPoints(stroke.points, stroke.brush.smoothing, ruler) : stroke.points;
  tracePencilGrain(stroke, points, (x, y, size) => dots.push(`M${x} ${y}h${size}v${size}h-${size}Z`));
  return dots.join(' ');
}

function svgPaper(paper: PaperConfig, bounds: BBox): string {
  const { width, height } = area(bounds);
  const { pattern } = paper;
  const spacing = Math.max(4, paper.spacing);
  const resolveBg = resolvePaperBackground(paper);
  const resolveLine = resolvePaperLineColor(paper);

  const fill = `<rect x="${bounds.minX}" y="${bounds.minY}" width="${width}" height="${height}" fill="${resolveBg}"/>`;
  if (pattern === 'blank') return fill;

  const ink = resolveLine;
  const opacity = Math.max(0.08, Math.min(1, paper.opacity));
  const patternHeight = pattern === 'isometric' ? spacing * Math.sqrt(3) : spacing;

  const mark: Record<string, string> = {
    dot: `<rect width="1.45" height="1.45" fill="${ink}"/>`,
    grid: `<path d="M0 0 H${spacing} M0 0 V${spacing}"/>`,
    ruled: `<path d="M0 0 H${spacing}"/>`,
    'dot-ruled': `<path d="M0 0 H${spacing}"/><rect width="1.15" height="1.15" fill="${ink}" opacity="${Math.min(1, opacity * 1.25)}"/>`,
    engineering: `<path d="M0 0 H${spacing} M0 0 V${spacing}" opacity="0.65"/><path d="M0 0 H${spacing * 5} M0 0 V${spacing * 5}" stroke-width="1.15" opacity="${Math.min(1, opacity * 1.35)}"/>`,
    isometric: `<path d="M0 0 V${patternHeight} M0 0 L${spacing} ${patternHeight} M0 ${patternHeight} L${spacing} 0"/>`,
    cornell: `<path d="M0 0 H${spacing}"/><path d="M140 0 V${spacing}" stroke="rgba(196,108,112,${opacity * 0.72})"/>`,
  };

  return `${fill}<defs><pattern id="ink-paper" patternUnits="userSpaceOnUse" width="${spacing}" height="${patternHeight}"><g stroke="${ink}" stroke-width="${pattern === 'dot' ? 0 : 1}" opacity="${opacity}">${mark[pattern] ?? mark.ruled}</g></pattern></defs><rect x="${bounds.minX}" y="${bounds.minY}" width="${width}" height="${height}" fill="url(#ink-paper)"/>`;
}

function objectTransform(object: { x: number; y: number; rotation?: number; skew?: number }): string {
  return `translate(${object.x} ${object.y}) rotate(${(object.rotation ?? 0) * 180 / Math.PI}) skewX(${(object.skew ?? 0) * 180 / Math.PI})`;
}

function svgImage(object: CanvasImage | PdfClipCard, dataUri: string | undefined, dark: boolean, clipIndex: number): string {
  const isClip = 'sourcePage' in object;
  const hasImage = Boolean(dataUri && INLINE_DATA_IMAGE_RE.test(dataUri));
  if (!hasImage && !isClip) return '';
  const { width, height } = object;
  const crop = 'crop' in object ? object.crop : undefined;
  const href = hasImage ? escapeHtml(dataUri!) : '';
  const image = hasImage
    ? crop
      ? `<svg width="${width}" height="${height}" viewBox="${crop.x} ${crop.y} ${crop.width} ${crop.height}" preserveAspectRatio="none"><image href="${href}" width="1" height="1" preserveAspectRatio="none"/></svg>`
      : `<image href="${href}" width="${width}" height="${height}" preserveAspectRatio="none"/>`
    : `<rect width="${width}" height="${height}" fill="${dark ? '#1d1e22' : '#f6f6f8'}"/>`;

  if (!isClip) {
    return `<g transform="${objectTransform(object)}">${image}</g>`;
  }

  const surface = dark ? '#17181b' : '#ffffff';
  const border = dark ? '#34363d' : '#d5d7de';
  const textColor = dark ? '#ecedef' : '#16171a';
  const label = `P.${object.sourcePage}`;
  const badgeWidth = Math.max(5, label.length) * 7 + 16;
  const clipId = `ink-clip-${clipIndex}`;
  const badge = `<rect x="5" y="5" width="${badgeWidth}" height="21" rx="4" fill="${surface}" stroke="${border}"/><text x="${5 + badgeWidth / 2}" y="20" text-anchor="middle" font-size="11" font-family="monospace" fill="${textColor}" style="font-variant-numeric:tabular-nums">${escapeHtml(label)}</text>`;
  return `<g transform="${objectTransform(object)}"><clipPath id="${clipId}"><rect width="${width}" height="${height}" rx="8"/></clipPath><g clip-path="url(#${clipId})"><rect width="${width}" height="${height}" fill="${surface}"/>${image}</g><rect width="${width}" height="${height}" rx="8" fill="none" stroke="${border}"/>${badge}</g>`;
}

function svgDocRef(card: DocRefCard, dark: boolean, cover: string | undefined, index: number): string {
  const { width, height } = card;
  const title = escapeHtml(card.titleSnapshot);
  const previewHeight = docRefPreviewHeight(card);
  const surface = dark ? '#17181b' : '#ffffff';
  const header = dark ? '#1d1e22' : '#f6f6f8';
  const border = dark ? '#34363d' : '#d5d7de';
  const textColor = dark ? '#ecedef' : '#16171a';
  const clipId = `ink-docref-${index}`;
  const preview = cover && INLINE_DATA_IMAGE_RE.test(cover)
    ? `<image href="${escapeHtml(cover)}" y="${DOC_REF_TITLE_HEIGHT}" width="${width}" height="${previewHeight}" preserveAspectRatio="xMidYMid ${card.previewMode === 'fit' ? 'meet' : 'slice'}"/>`
    : '';
  return `<g transform="${objectTransform(card)}"><title>${title}</title><clipPath id="${clipId}"><rect width="${width}" height="${height}" rx="7"/></clipPath><g clip-path="url(#${clipId})"><rect width="${width}" height="${height}" fill="${surface}"/><rect y="${DOC_REF_TITLE_HEIGHT}" width="${width}" height="${previewHeight}" fill="${header}"/><svg width="${width}" height="${DOC_REF_TITLE_HEIGHT}" overflow="hidden"><text x="8" y="18" font-size="12" font-weight="600" font-family="sans-serif" fill="${textColor}">${title}</text></svg>${preview}</g><rect width="${width}" height="${height}" rx="7" fill="none" stroke="${border}"/></g>`;
}

function svgPageFrame(frame: CanvasPageFrame, preview?: string): string {
  const { w, h, docId, page } = frame;
  const label = `PDF · P.${page}`;
  const content = preview && INLINE_DATA_IMAGE_RE.test(preview)
    ? `<image href="${escapeHtml(preview)}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet"/>`
    : `<svg width="${w}" height="${h}" overflow="hidden"><text x="8" y="18" font-size="11" font-family="monospace" fill="#4b5563">${label}</text></svg>`;
  return `<g transform="${objectTransform(frame)}"><title>${label} · ${escapeHtml(docId)}</title><rect width="${w}" height="${h}" fill="white"/>${content}</g>`;
}

function svgNote(note: MarkdownNote, index: number, dark: boolean): string {
  const height = note.collapsed ? 32 : note.height;
  const lines = note.collapsed ? [] : note.content.split('\n').slice(0, Math.max(0, Math.floor((height - 36) / 17)));
  return `<g transform="${objectTransform(note)}" font-family="sans-serif" fill="${dark ? '#ecedef' : '#16171a'}">
    <clipPath id="ink-note-${index}"><rect width="${note.width}" height="${height}" rx="8"/></clipPath>
    <g clip-path="url(#ink-note-${index})"><rect width="${note.width}" height="${height}" fill="${dark ? '#17181b' : '#fff'}"/>
    <rect width="${note.width}" height="31" fill="${dark ? '#1d1e22' : '#f6f6f8'}"/><text x="11" y="20" font-size="11">Markdown</text>
    ${lines.map((line, i) => `<text x="11" y="${52 + i * 17}" font-size="13" xml:space="preserve">${escapeHtml(line)}</text>`).join('')}</g>
    <rect width="${note.width}" height="${height}" rx="8" fill="none" stroke="${dark ? '#34363d' : '#d5d7de'}"/></g>`;
}

function vectorColor(color: string): string {
  return /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color) ? color : '#202124';
}

function svgStroke(stroke: Stroke, layerOpacity: number, dark: boolean, index: number, previewLegacyWithV2: boolean): string {
  if (stroke.shape) return shapeVector(stroke.shape, layerOpacity, dark).map(({ path, color, opacity, width, dash }) => {
    const paint = width === undefined ? `fill="${vectorColor(color)}"` :
      `fill="none" stroke="${vectorColor(color)}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${dash?.length ? ` stroke-dasharray="${dash.join(' ')}"` : ''}`;
    return `<path d="${path}" ${paint} opacity="${opacity}"/>`;
  }).join('');
  const { path, fill, opacity, dash } = strokeVector(stroke, previewLegacyWithV2);
  if (!path) return '';
  const color = vectorColor(stroke.brush.color);
  const alpha = opacity * layerOpacity;
  if (stroke.brush.kind === 'neon') {
    const { minX, minY } = stroke.bbox;
    const { width, height } = area(stroke.bbox);
    return neonPaintLayers(color, stroke.brush.size, dark).map((layer, pass) => {
      const id = `ink-neon-${index}-${pass}`;
      const filter = layer.blur > 0 ? `<defs><filter id="${id}" filterUnits="userSpaceOnUse" x="${minX}" y="${minY}" width="${width}" height="${height}"><feGaussianBlur stdDeviation="${layer.blur / 2}"/><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>` : '';
      const blend = layer.blend === 'lighter' ? ' style="mix-blend-mode:plus-lighter"' : '';
      return `${filter}<path d="${path}" fill="none" stroke="${layer.color}" stroke-width="${layer.width}" stroke-linecap="round" stroke-linejoin="round" opacity="${alpha * layer.opacity}"${filter ? ` filter="url(#${id})"` : ''}${blend}/>`;
    }).join('');
  }
  const paint = fill ? `fill="${color}"` : `fill="none" stroke="${color}" stroke-width="${stroke.brush.size}" stroke-linecap="round" stroke-linejoin="round"${dash.length ? ` stroke-dasharray="${dash.join(' ')}"` : ''}`;
  const blend = stroke.brush.kind === 'highlighter' ? ` style="mix-blend-mode:${dark ? 'screen' : 'multiply'}"` : '';
  const grain = pencilGrain(stroke);
  return `<path d="${path}" ${paint} opacity="${alpha}"${fill ? ' fill-rule="nonzero"' : ''}${blend}/>${grain ? `<path d="${grain}" fill="${color}" opacity="${alpha * .28}"/>` : ''}`;
}

export async function generateSvg(
  content: InkSelection,
  bounds: BBox,
  paper?: PaperConfig,
  scale = 1,
  layers?: readonly LayerMeta[],
  documentCover?: (docId: string) => string | undefined,
  pageFramePreview?: PageFramePreview,
  previewLegacyWithV2 = false,
  options: SvgExportOptions = {},
): Promise<string> {
  const parts: string[] = [];
  for await (const part of iterateSvg(content, bounds, paper, scale, layers, documentCover, pageFramePreview,
    previewLegacyWithV2, options)) parts.push(part);
  return parts.join('');
}

export async function* iterateSvg(
  content: InkSelection,
  bounds: BBox,
  paper?: PaperConfig,
  scale = 1,
  layers?: readonly LayerMeta[],
  documentCover?: (docId: string) => string | undefined,
  pageFramePreview?: PageFramePreview,
  previewLegacyWithV2 = false,
  options: SvgExportOptions = {},
  strokeSource?: ExportStrokeSource,
): AsyncGenerator<string> {
  const { signal, onProgress, resolveImageSource } = options;
  signal?.throwIfAborted();

  const { width, height } = area(bounds);
  const dark = paper ? isDarkPaper(paper) : false;
  const groups = groupLayerContent(content, layers, Boolean(strokeSource));

  // Resolve all media assets to self-contained base64 data:image/... URIs (zero blob: URLs).
  const totalMedia = groups.reduce(
    (sum, group) => sum + group.content.pageFrames.length + group.content.images.length
      + group.content.clips.length + (group.content.docRefs?.length ?? 0),
    0,
  );
  let resolvedMedia = 0;
  const bumpMediaProgress = () => {
    resolvedMedia++;
    if (totalMedia > 0) onProgress?.((resolvedMedia / totalMedia) * 0.6);
  };

  const resolvedGroups = await Promise.all(groups.map(async ({ content: groupContent, opacity, layerId }) => {
    signal?.throwIfAborted();
    const imagesAndClips = [...groupContent.images, ...groupContent.clips];
    const imageUris = await Promise.all(imagesAndClips.map(async (item) => {
      signal?.throwIfAborted();
      const uri = await resolveImageDataUri(item, resolveImageSource);
      bumpMediaProgress();
      return uri;
    }));
    const docRefCovers = await Promise.all((groupContent.docRefs ?? []).map(async (card) => {
      signal?.throwIfAborted();
      const uri = await ensureEmbeddedDataUrl(documentCover?.(card.docId));
      bumpMediaProgress();
      return uri;
    }));
    const pageFrameUris = await Promise.all(groupContent.pageFrames.map(async (frame) => {
      signal?.throwIfAborted();
      let raw = pageFramePreview?.(frame);
      if (!raw && !pageFramePreview) {
        try {
          raw = cachedPageFrameCanvas(frame)?.toDataURL('image/png');
        } catch {
          raw = undefined;
        }
      }
      const uri = await ensureEmbeddedDataUrl(raw, 'image/png');
      bumpMediaProgress();
      return uri;
    }));
    return { content: groupContent, opacity, layerId, imageUris, docRefCovers, pageFrameUris };
  }));

  signal?.throwIfAborted();

  let noteIndex = 0;
  let strokeIndex = 0;
  let clipIndex = 0;
  let docRefIndex = 0;
  const withOpacity = (svg: string, opacity: number) => (svg && opacity < 1 ? `<g opacity="${opacity}">${svg}</g>` : svg);
  let renderedStrokes = 0;
  const renderStrokes = (strokes: readonly Stroke[], opacity: number) => {
    const markup = strokes.map((stroke) => svgStroke(stroke, opacity, dark, strokeIndex++, previewLegacyWithV2)).join('');
    renderedStrokes += strokes.length;
    if (strokeSource?.totalStrokes) onProgress?.(Math.min(0.99, 0.6 + 0.39 * renderedStrokes / strokeSource.totalStrokes));
    return markup;
  };

  yield `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width * scale}" height="${height * scale}" viewBox="${bounds.minX} ${bounds.minY} ${width} ${height}">${paper ? svgPaper(paper, bounds) : ''}`;

  // 1. Page frames sorted globally by z (matching canvas/PNG z-order)
  const frameEntries = resolvedGroups.flatMap((group, groupIndex) =>
    group.content.pageFrames.map((frame, frameIndex) => ({
      frame,
      preview: group.pageFrameUris[frameIndex],
      opacity: group.opacity,
      groupIndex,
    })),
  );
  frameEntries.sort((a, b) => a.frame.z - b.frame.z || a.groupIndex - b.groupIndex);
  yield frameEntries
    .map(({ frame, preview, opacity }) => withOpacity(svgPageFrame(frame, preview), opacity))
    .join('');

  // 2. Per-layer content: images/clips -> docRefs -> non-mask strokes -> notes (matching canvas/PNG z-order)
  for (const { content: groupContent, opacity, layerId, imageUris, docRefCovers } of resolvedGroups) {
    signal?.throwIfAborted();
    const imagesAndClips = [...groupContent.images, ...groupContent.clips];
    const normalStrokes = groupContent.strokes.filter((stroke) => !stroke.shape?.maskReveal);
    yield [
      ...imagesAndClips.map((image, index) => withOpacity(svgImage(image, imageUris[index], dark, clipIndex++), opacity)),
      ...(groupContent.docRefs ?? []).map((card, index) => withOpacity(svgDocRef(card, dark, docRefCovers[index], docRefIndex++), opacity)),
    ].join('');
    yield renderStrokes(normalStrokes, opacity);
    if (strokeSource) {
      for await (const strokes of strokeSource.batches(layerId, false)) yield renderStrokes(strokes, opacity);
    }
    yield groupContent.notes.map((note) => withOpacity(svgNote(note, noteIndex++, dark), opacity)).join('');
  }

  // 3. Mask-reveal strokes on top (matching canvas/PNG z-order)
  for (const { content: groupContent, opacity, layerId } of resolvedGroups) {
    yield renderStrokes(groupContent.strokes.filter((stroke) => Boolean(stroke.shape?.maskReveal)), opacity);
    if (strokeSource) {
      for await (const strokes of strokeSource.batches(layerId, true)) yield renderStrokes(strokes, opacity);
    }
  }

  signal?.throwIfAborted();
  onProgress?.(1);
  yield '</svg>';
}
