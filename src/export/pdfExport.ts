import { BlendMode, LineCapStyle, LineJoinStyle, PDFDocument, PDFName, PDFNumber, PDFStream, concatTransformationMatrix, popGraphicsState,
  pushGraphicsState, rgb, setLineJoin, type PDFImage, type PDFPage } from 'pdf-lib';
import type { PDFDocumentLoadingTask, PDFPageProxy } from 'pdfjs-dist';
import { type ExportStrokeSource, mergeExportBounds } from '../boardStore/chunkStreamingExport';
import { decodeImage, selectionPng } from '../canvas/clipboard';
import { emptySelection } from '../canvas/geometry';
import { groupLayerContent, visibleLayerContent } from '../canvas/layerContent';
import { isDarkPaper, resolvePaperBackground, resolvePaperLineColor, resolveVirtualPagePaper } from '../canvas/paperRenderer';
import { neonPaintLayers } from '../canvas/strokeRenderer';
import { releaseCanvas } from '../pdf/pdfClipCapture';
import { listPdfPages, VIRTUAL_PDF_PAGE_SIZE } from '../pdf/pdfPageOrder';
import { normalizeLayers } from '../store/layers';
import { resolveEntityImageBlob } from '../sync/clipBlobStorage';
import type { BBox, CanvasImage, CanvasPageFrame, CanvasTargetId, DocRefCard, InkSelection, LayerMeta, MarkdownNote, PaperConfig, PdfClipCard, Stroke, VirtualPdfPage } from '../types/ink';
import type { PageFramePreview } from './pageFramePreviews';
import { area, computeContentBounds, pencilGrain, shapeVector, strokeVector } from './vectorExport';

const pointsPerCssPixel = 72 / 96;
const MAX_PDF_PAGE_PT = 14400;
const MAX_EMBEDDED_ITEM_DIM = 4096;
const MAX_EMBEDDED_ITEM_PIXELS = 8_000_000;
const letterbox = VIRTUAL_PDF_PAGE_SIZE;
const canvasPaper: PaperConfig = { pattern: 'blank', tone: 'white', spacing: 24, opacity: .35 };

function color(value: string) {
  const short = /^#([\da-f])([\da-f])([\da-f])$/i.exec(value);
  const hex = short ? short.slice(1).map((char) => char + char).join('') : /^#[\da-f]{6}$/i.test(value) ? value.slice(1) : '202124';
  return rgb(...[0, 2, 4].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255) as [number, number, number]);
}

function isPngBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

async function embedRawImageBytes(document: PDFDocument, bytes: Uint8Array): Promise<PDFImage | null> {
  try {
    if (isPngBytes(bytes)) return await document.embedPng(bytes);
    if (isJpegBytes(bytes)) return await document.embedJpg(bytes);
  } catch {
    return null;
  }
  return null;
}

async function dataUrlToBytes(source: string | null | undefined): Promise<Uint8Array | null> {
  if (!source) return null;
  const match = /^data:image\/[\w.+-]+;base64,([\w+/=]+)$/i.exec(source);
  if (match) {
    const binary = atob(match[1]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  if (/^blob:/i.test(source)) {
    try {
      const response = await fetch(source);
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
    } catch {
      return null;
    }
  }
  return null;
}

function canUseDomCanvas2D(): boolean {
  if (typeof globalThis.document === 'undefined') return false;
  try {
    const canvas = globalThis.document.createElement('canvas');
    const context = canvas.getContext('2d');
    canvas.width = 0;
    canvas.height = 0;
    return Boolean(context);
  } catch {
    return false;
  }
}

function objectPdfTransform(object: { x: number; y: number; rotation?: number; skew?: number }): Transform {
  // World coordinates have +Y downward; PDF coordinates in our graphics state have +Y upward (y_pdf = -y_world).
  // Apply translate(x, -y) * rotate(-rotation) * skewX(-skew) in PDF space.
  const rot = -(object.rotation ?? 0);
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const tanSkew = Math.tan(object.skew ?? 0);
  // In world space: [1, tanSkew; 0, 1] maps (wx, wy) -> (wx + tanSkew*wy, wy).
  // With y_pdf = -wy, (wx - tanSkew*y_pdf, y_pdf) => c_skew = -tanSkew.
  const a = cos;
  const b = sin;
  const c = -cos * tanSkew - sin;
  const d = -sin * tanSkew + cos;
  return [a, b, c, d, object.x, -object.y];
}

function decoratePaper(page: PDFPage, bounds: BBox, paper: PaperConfig, layerOpacity = 1) {
  const { width, height } = area(bounds);
  page.drawRectangle({ x: bounds.minX, y: -bounds.maxY, width, height, color: color(resolvePaperBackground(paper)), opacity: layerOpacity });
  if (paper.pattern === 'blank') return;
  const { minX, minY, maxX, maxY } = bounds;
  const spacing = Math.max(4, paper.spacing, Math.max(width, height) / 600);
  const firstX = Math.ceil(minX / spacing) * spacing;
  const firstY = Math.ceil(minY / spacing) * spacing;
  const ink = color(resolvePaperLineColor(paper));
  const opacity = layerOpacity * Math.max(0.08, Math.min(1, paper.opacity));
  const path: string[] = [];

  if (paper.pattern === 'dot') {
    const dotSpacing = Math.max(spacing, Math.sqrt(width * height / 30_000));
    for (let x = Math.ceil(minX / dotSpacing) * dotSpacing; x < maxX; x += dotSpacing) {
      for (let y = Math.ceil(minY / dotSpacing) * dotSpacing; y < maxY; y += dotSpacing) path.push(`M${x} ${y}h1.45v1.45h-1.45Z`);
      if (path.length) page.drawSvgPath(path.splice(0).join(' '), { x: 0, y: 0, color: ink, opacity });
    }
    return;
  }

  if (paper.pattern === 'ruled') {
    for (let y = firstY; y < maxY; y += spacing) path.push(`M${minX} ${y}H${maxX}`);
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: ink, borderWidth: 1, borderOpacity: opacity });
    return;
  }

  if (paper.pattern === 'dot-ruled') {
    for (let y = firstY; y < maxY; y += spacing) path.push(`M${minX} ${y}H${maxX}`);
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: ink, borderWidth: 1, borderOpacity: opacity });
    path.length = 0;
    const dotSpacing = Math.max(spacing, Math.sqrt(width * height / 30_000));
    for (let x = Math.ceil(minX / dotSpacing) * dotSpacing; x < maxX; x += dotSpacing) {
      for (let y = Math.ceil(minY / dotSpacing) * dotSpacing; y < maxY; y += dotSpacing) path.push(`M${x} ${y}h1.15v1.15h-1.15Z`);
      if (path.length) page.drawSvgPath(path.splice(0).join(' '), { x: 0, y: 0, color: ink, opacity: Math.min(1, opacity * 1.25) });
    }
    return;
  }

  if (paper.pattern === 'grid') {
    for (let x = firstX; x < maxX; x += spacing) path.push(`M${x} ${minY}V${maxY}`);
    for (let y = firstY; y < maxY; y += spacing) path.push(`M${minX} ${y}H${maxX}`);
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: ink, borderWidth: 1, borderOpacity: opacity });
    return;
  }

  if (paper.pattern === 'engineering') {
    for (let x = firstX; x < maxX; x += spacing) if ((x - firstX) % (spacing * 5) !== 0) path.push(`M${x} ${minY}V${maxY}`);
    for (let y = firstY; y < maxY; y += spacing) if ((y - firstY) % (spacing * 5) !== 0) path.push(`M${minX} ${y}H${maxX}`);
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: ink, borderWidth: 1, borderOpacity: opacity * 0.65 });
    path.length = 0;
    for (let x = firstX; x < maxX; x += spacing * 5) path.push(`M${x} ${minY}V${maxY}`);
    for (let y = firstY; y < maxY; y += spacing * 5) path.push(`M${minX} ${y}H${maxX}`);
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: ink, borderWidth: 1.15, borderOpacity: Math.min(1, opacity * 1.35) });
    return;
  }

  if (paper.pattern === 'isometric') {
    for (let x = firstX; x < maxX; x += spacing) path.push(`M${x} ${minY}V${maxY}`);
    const rise = width * Math.sqrt(3);
    for (const direction of [-1, 1]) {
      const step = spacing * Math.sqrt(3);
      const baseline = direction * minX * Math.sqrt(3);
      for (let y = baseline + Math.ceil((minY - rise - baseline) / step) * step; y < maxY + rise; y += step) {
        path.push(`M${minX} ${y}L${maxX} ${y + rise * direction}`);
      }
    }
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: ink, borderWidth: 1, borderOpacity: opacity });
    return;
  }

  if (paper.pattern === 'cornell') {
    for (let y = firstY; y < maxY; y += spacing) path.push(`M${minX} ${y}H${maxX}`);
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: ink, borderWidth: 1, borderOpacity: opacity });
    path.length = 0;
    path.push(`M140 ${minY}V${maxY}`);
    const cueColor = isDarkPaper(paper) ? ink : color('#c46c70');
    if (path.length) page.drawSvgPath(path.join(' '), { x: 0, y: 0, borderColor: cueColor, borderWidth: 1, borderOpacity: opacity * 0.72 });
    return;
  }
}

type Transform = [number, number, number, number, number, number];
type DocRefCover = (docId: string) => string | null | undefined;

async function drawContent(
  document: PDFDocument,
  page: PDFPage,
  content: InkSelection,
  transform: Transform,
  paper?: { bounds: BBox; config: PaperConfig; opacity?: number },
  imageScale = 2,
  layers?: readonly LayerMeta[],
  docRefCover?: DocRefCover,
  pageFramePreview?: PageFramePreview,
  previewLegacyWithV2 = false,
  signal?: AbortSignal,
  onProgress?: (progress: number) => void,
  strokeSource?: ExportStrokeSource,
) {
  signal?.throwIfAborted();
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...transform), setLineJoin(LineJoinStyle.Round));
  if (paper) decoratePaper(page, paper.bounds, paper.config, paper.opacity);
  const darkPaper = paper ? isDarkPaper(paper.config) : false;
  const hasDomCanvas = canUseDomCanvas2D();

  const groups = groupLayerContent(content, layers, Boolean(strokeSource));
  const totalItems = groups.reduce(
    (sum, { content: layerContent }) => sum + layerContent.pageFrames.length + layerContent.images.length
      + layerContent.clips.length + (layerContent.docRefs?.length ?? 0) + layerContent.strokes.length + layerContent.notes.length,
    strokeSource?.totalStrokes ?? 0,
  );
  let processedItems = 0;
  const tickProgress = () => {
    processedItems++;
    if (totalItems > 0 && (processedItems % 32 === 0 || processedItems === totalItems)) {
      onProgress?.(Math.min(0.95, processedItems / totalItems * 0.95));
    }
  };

  async function drawRasterItem(objects: InkSelection, opacity: number) {
    const itemBounds = computeContentBounds(objects);
    if (!itemBounds) return;
    const { width, height } = area(itemBounds);
    const safeScale = Math.min(
      imageScale,
      MAX_EMBEDDED_ITEM_DIM / Math.max(width, height),
      Math.sqrt(MAX_EMBEDDED_ITEM_PIXELS / Math.max(1, width * height)),
    );
    const png = await selectionPng(objects, {
      bounds: itemBounds,
      padding: 0,
      scale: Math.max(0.25, safeScale),
      darkPaper,
      opacity,
      docRefCover,
      pageFramePreview,
      previewLegacyWithV2,
      fitSingleCanvas: true,
      signal,
    });
    page.drawImage(await document.embedPng(await png.arrayBuffer()), { x: itemBounds.minX, y: -itemBounds.maxY, width, height });
  }

  async function drawCanvasImage(image: CanvasImage, opacity: number) {
    const isCropped = Boolean(image.crop);
    if (!isCropped) {
      const blob = await resolveEntityImageBlob(image);
      if (blob) {
        const embedded = await embedRawImageBytes(document, new Uint8Array(await blob.arrayBuffer()));
        if (embedded) {
          page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...objectPdfTransform(image)));
          page.drawImage(embedded, { x: 0, y: -image.height, width: image.width, height: image.height, opacity });
          page.pushOperators(popGraphicsState());
          return;
        }
      }
    }
    if (hasDomCanvas) {
      await drawRasterItem({ ...emptySelection, images: [image] }, opacity);
    }
  }

  async function drawPdfClip(clip: PdfClipCard, opacity: number) {
    if (hasDomCanvas) {
      await drawRasterItem({ ...emptySelection, clips: [clip] }, opacity);
      return;
    }
    // Headless fallback: embed raw image bytes + card border directly via pdf-lib.
    const blob = await resolveEntityImageBlob(clip);
    const embedded = blob ? await embedRawImageBytes(document, new Uint8Array(await blob.arrayBuffer())) : null;
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...objectPdfTransform(clip)));
    page.drawRectangle({
      x: 0,
      y: -clip.height,
      width: clip.width,
      height: clip.height,
      color: color(darkPaper ? '#17181b' : '#ffffff'),
      borderColor: color(darkPaper ? '#34363d' : '#d5d7de'),
      borderWidth: 1,
      opacity,
      borderOpacity: opacity,
    });
    if (embedded) {
      page.drawImage(embedded, { x: 0, y: -clip.height, width: clip.width, height: clip.height, opacity });
    }
    page.pushOperators(popGraphicsState());
  }

  async function drawPageFrame(frame: CanvasPageFrame, opacity: number) {
    if (hasDomCanvas) {
      await drawRasterItem({ ...emptySelection, pageFrames: [frame] }, opacity);
      return;
    }
    const previewBytes = await dataUrlToBytes(pageFramePreview?.(frame));
    const embedded = previewBytes ? await embedRawImageBytes(document, previewBytes) : null;
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...objectPdfTransform({ x: frame.x, y: frame.y, rotation: frame.rotation })));
    page.drawRectangle({ x: 0, y: -frame.h, width: frame.w, height: frame.h, color: color('#ffffff'), opacity });
    if (embedded) {
      const ratio = Math.min(frame.w / embedded.width, frame.h / embedded.height);
      const drawW = embedded.width * ratio;
      const drawH = embedded.height * ratio;
      page.drawImage(embedded, { x: (frame.w - drawW) / 2, y: -(frame.h + drawH) / 2, width: drawW, height: drawH, opacity });
    }
    page.pushOperators(popGraphicsState());
  }

  async function drawDocRef(card: DocRefCard, opacity: number) {
    if (hasDomCanvas) {
      await drawRasterItem({ ...emptySelection, docRefs: [card] }, opacity);
      return;
    }
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...objectPdfTransform(card)));
    page.drawRectangle({
      x: 0,
      y: -card.height,
      width: card.width,
      height: card.height,
      color: color(darkPaper ? '#17181b' : '#ffffff'),
      borderColor: color(darkPaper ? '#34363d' : '#d5d7de'),
      borderWidth: 1,
      opacity,
      borderOpacity: opacity,
    });
    page.pushOperators(popGraphicsState());
  }

  async function drawNote(note: MarkdownNote, opacity: number) {
    if (hasDomCanvas) {
      await drawRasterItem({ ...emptySelection, notes: [note] }, opacity);
      return;
    }
    const noteHeight = note.collapsed ? 32 : note.height;
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...objectPdfTransform(note)));
    page.drawRectangle({
      x: 0,
      y: -noteHeight,
      width: note.width,
      height: noteHeight,
      color: color(darkPaper ? '#17181b' : '#ffffff'),
      borderColor: color(darkPaper ? '#34363d' : '#d5d7de'),
      borderWidth: 1,
      opacity,
      borderOpacity: opacity,
    });
    page.pushOperators(popGraphicsState());
  }

  function drawVectorStroke(stroke: Stroke, layerOpacity: number) {
    if (stroke.shape) {
      for (const part of shapeVector(stroke.shape, layerOpacity, darkPaper)) {
        const ink = color(part.color);
        const opacity = Math.min(1, Math.max(0, part.opacity));
        page.drawSvgPath(part.path, part.width === undefined ? { x: 0, y: 0, color: ink, opacity } :
          { x: 0, y: 0, borderWidth: part.width, borderColor: ink, borderOpacity: opacity,
            borderDashArray: part.dash, borderLineCap: LineCapStyle.Round });
      }
      return;
    }
    const { path, fill, opacity, dash } = strokeVector(stroke, previewLegacyWithV2);
    if (!path) return;
    const ink = color(stroke.brush.color);
    const blendMode = stroke.brush.kind === 'highlighter' ? darkPaper ? BlendMode.Screen : BlendMode.Multiply : undefined;
    const alpha = Math.min(1, Math.max(0, opacity * layerOpacity));
    if (stroke.brush.kind === 'neon') {
      for (const layer of neonPaintLayers(stroke.brush.color, stroke.brush.size, darkPaper)) {
        const blend = layer.blend === 'lighter' ? BlendMode.Screen : undefined;
        const paint = (width: number, layerAlpha: number) => page.drawSvgPath(path, { x: 0, y: 0,
          borderWidth: width, borderColor: color(layer.color), borderOpacity: alpha * layer.opacity * layerAlpha,
          borderLineCap: LineCapStyle.Round, blendMode: blend });
        // Approximate the diffuse fringe with translucent vector strokes.
        if (layer.blur > 0) {
          paint(layer.width + layer.blur * 2, .12);
          paint(layer.width + layer.blur, .2);
        }
        paint(layer.width, 1);
      }
      return;
    }
    page.drawSvgPath(path, fill ? { x: 0, y: 0, color: ink, opacity: alpha, blendMode }
      : { x: 0, y: 0, borderWidth: stroke.brush.size, borderColor: ink, borderOpacity: alpha,
        borderDashArray: dash, borderLineCap: LineCapStyle.Round, blendMode });
    const grain = pencilGrain(stroke);
    if (grain) page.drawSvgPath(grain, { x: 0, y: 0, color: ink, opacity: alpha * .28 });
  }

  // 1. Page frames sorted globally by z
  const frameEntries = groups.flatMap((group, groupIndex) =>
    group.content.pageFrames.map((frame) => ({ frame, opacity: group.opacity, groupIndex })),
  );
  frameEntries.sort((a, b) => a.frame.z - b.frame.z || a.groupIndex - b.groupIndex);
  for (const { frame, opacity } of frameEntries) {
    signal?.throwIfAborted();
    await drawPageFrame(frame, opacity);
    tickProgress();
  }

  // 2. Per layer: images -> clips -> docRefs -> non-mask strokes -> notes (matching canvas/PNG/SVG z-order)
  for (const { content: layerContent, opacity: layerOpacity, layerId } of groups) {
    for (const image of layerContent.images) {
      signal?.throwIfAborted();
      await drawCanvasImage(image, layerOpacity);
      tickProgress();
    }
    for (const clip of layerContent.clips) {
      signal?.throwIfAborted();
      await drawPdfClip(clip, layerOpacity);
      tickProgress();
    }
    for (const card of layerContent.docRefs ?? []) {
      signal?.throwIfAborted();
      await drawDocRef(card, layerOpacity);
      tickProgress();
    }
    for (const stroke of layerContent.strokes) {
      if (stroke.shape?.maskReveal) continue;
      signal?.throwIfAborted();
      drawVectorStroke(stroke, layerOpacity);
      tickProgress();
    }
    if (strokeSource) {
      for await (const strokes of strokeSource.batches(layerId, false)) {
        signal?.throwIfAborted();
        for (const stroke of strokes) { drawVectorStroke(stroke, layerOpacity); tickProgress(); }
      }
    }
    for (const note of layerContent.notes) {
      signal?.throwIfAborted();
      await drawNote(note, layerOpacity);
      tickProgress();
    }
  }

  // 3. Mask-reveal strokes on top
  for (const { content: layerContent, opacity: layerOpacity, layerId } of groups) {
    for (const stroke of layerContent.strokes) {
      if (!stroke.shape?.maskReveal) continue;
      signal?.throwIfAborted();
      drawVectorStroke(stroke, layerOpacity);
      tickProgress();
    }
    if (strokeSource) {
      for await (const strokes of strokeSource.batches(layerId, true)) {
        signal?.throwIfAborted();
        for (const stroke of strokes) { drawVectorStroke(stroke, layerOpacity); tickProgress(); }
      }
    }
  }

  page.pushOperators(popGraphicsState());
}

export async function generateCanvasPdf(content: InkSelection, bounds: BBox, options: {
  paper?: PaperConfig; scale?: number; imageScale?: number; layers?: readonly LayerMeta[];
  docRefCover?: DocRefCover;
  pageFramePreview?: PageFramePreview;
  previewLegacyWithV2?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  strokeSource?: ExportStrokeSource;
} = {}): Promise<Uint8Array> {
  options.signal?.throwIfAborted();
  const document = await PDFDocument.create();
  const { width, height } = area(bounds);
  const requestedScale = pointsPerCssPixel * (options.scale ?? 1);
  // Fit within PDF's 14,400 pt (200 in) spec page dimension limit while preserving exact aspect ratio,
  // full floating-point vector precision, and full-resolution embedded raster items.
  const maxRequestedPt = Math.max(width, height) * requestedScale;
  const fitFactor = maxRequestedPt > MAX_PDF_PAGE_PT ? MAX_PDF_PAGE_PT / maxRequestedPt : 1;
  const scale = requestedScale * fitFactor;
  const pageWidth = Math.min(MAX_PDF_PAGE_PT, Math.max(1, width * scale));
  const pageHeight = Math.min(MAX_PDF_PAGE_PT, Math.max(1, height * scale));
  const page = document.addPage([pageWidth, pageHeight]);
  await drawContent(
    document,
    page,
    content,
    [scale, 0, 0, scale, -bounds.minX * scale, bounds.maxY * scale],
    options.paper ? { bounds, config: options.paper } : undefined,
    options.imageScale,
    options.layers,
    options.docRefCover,
    options.pageFramePreview,
    options.previewLegacyWithV2,
    options.signal,
    options.onProgress,
    options.strokeSource,
  );
  options.signal?.throwIfAborted();
  const bytes = await document.save();
  options.onProgress?.(1);
  return bytes;
}

/** Map PDF.js scale-1 viewport coordinates (top-left, down) to the page's crop box and rotation. */
function pageTransform(page: PDFPage): Transform {
  const { x, y, width, height } = page.getCropBox();
  const unit = page.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber() ?? 1;
  const scale = unit > 0 ? 1 / unit : 1;
  switch (((page.getRotation().angle % 360) + 360) % 360) {
    case 90: return [0, scale, -scale, 0, x, y];
    case 180: return [-scale, 0, 0, -scale, x + width, y];
    case 270: return [0, -scale, scale, 0, x + width, y + height];
    default: return [scale, 0, 0, scale, x, y + height];
  }
}

function extendPage(page: PDFPage, bounds: BBox | null, [a, b, c, d, x, y]: Transform) {
  if (!bounds) return;
  const corners = [[bounds.minX, bounds.minY], [bounds.minX, bounds.maxY], [bounds.maxX, bounds.minY], [bounds.maxX, bounds.maxY]];
  const xs = corners.map(([left, top]) => a * left - c * top + x);
  const ys = corners.map(([left, top]) => b * left - d * top + y);
  const crop = page.getCropBox();
  const minX = Math.min(crop.x, ...xs), minY = Math.min(crop.y, ...ys);
  const maxX = Math.max(crop.x + crop.width, ...xs), maxY = Math.max(crop.y + crop.height, ...ys);
  if (minX === crop.x && minY === crop.y && maxX === crop.x + crop.width && maxY === crop.y + crop.height) return;
  const media = page.getMediaBox();
  const mediaX = Math.min(media.x, minX), mediaY = Math.min(media.y, minY);
  page.setMediaBox(mediaX, mediaY, Math.max(media.x + media.width, maxX) - mediaX, Math.max(media.y + media.height, maxY) - mediaY);
  page.setCropBox(minX, minY, maxX - minX, maxY - minY);
}

interface AnnotationOptions {
  docId: string;
  pages: number[];
  getContent(targetId: CanvasTargetId): InkSelection;
  getStrokeSource?(targetId: CanvasTargetId): ExportStrokeSource | undefined;
  getStrokeBounds?(targetId: CanvasTargetId): BBox | null;
  includeScratchpad?: boolean;
  scratchpadPaper?: PaperConfig;
  layers?: readonly LayerMeta[];
  docRefCover?: DocRefCover;
  pageFramePreview?: PageFramePreview;
  previewLegacyWithV2?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
}

const baseOpacity = (layers: readonly LayerMeta[]) => {
  const base = layers.find(({ id }) => id === 'base');
  return base?.visible === false ? 0 : base?.opacity ?? 1;
};

async function addScratchpad(document: PDFDocument, options: AnnotationOptions, selectedIds: number[]) {
  if (!options.includeScratchpad) return;
  const targets: { id: CanvasTargetId; title: string }[] = selectedIds.map((id, index) => ({
    id: `pdf-scratch-page:${options.docId}:${id}`, title: `Scratchpad / Page ${options.pages[index]}`,
  }));
  targets.push({ id: `pdf-scratch-doc:${options.docId}`, title: 'Global Canvas' });
  const layers = options.layers ?? normalizeLayers();
  for (const target of targets) {
    options.signal?.throwIfAborted();
    const content = visibleLayerContent(options.getContent(target.id), layers);
    const strokeBounds = options.getStrokeBounds?.(target.id);
    const bounds = mergeExportBounds(computeContentBounds(content, 12), strokeBounds ? {
      minX: strokeBounds.minX - 12, minY: strokeBounds.minY - 12, maxX: strokeBounds.maxX + 12, maxY: strokeBounds.maxY + 12,
    } : null);
    if (!bounds) continue;
    const { width, height } = area(bounds);
    const page = document.addPage([letterbox.width, letterbox.height]);
    const scale = Math.min((letterbox.width - 64) / width, (letterbox.height - 88) / height, 1.5);
    page.drawText(target.title, { x: 32, y: letterbox.height - 34, size: 12, color: color('#53607b') });
    await drawContent(document, page, content, [scale, 0, 0, scale, 32 - bounds.minX * scale, letterbox.height - 52 + bounds.minY * scale],
      { bounds, config: options.scratchpadPaper ?? canvasPaper }, undefined, layers, options.docRefCover,
      options.pageFramePreview, options.previewLegacyWithV2, options.signal, undefined, options.getStrokeSource?.(target.id));
  }
}

function encodePagePng(canvas: HTMLCanvasElement, kind: 'PDF' | 'DOCX'): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((png) => {
    if (png) resolve(png);
    else reject(new Error(`无法编码 ${kind} 页面`));
  }, 'image/png'));
}

async function drawFlattenedPdfPage(output: PDFDocument, page: PDFPage, source: PDFPageProxy, opacity: number) {
  const unrotated = source.getViewport({ scale: 1, rotation: 0 });
  const scale = Math.min(2, 8192 / Math.max(unrotated.width, unrotated.height), Math.sqrt(32_000_000 / (unrotated.width * unrotated.height)));
  const viewport = source.getViewport({ scale, rotation: 0 });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  let blob: Blob;
  try {
    await source.render({ canvas, viewport, background: 'transparent' }).promise;
    blob = await encodePagePng(canvas, 'PDF');
  } finally {
    releaseCanvas(canvas);
  }
  const [x, y, right, top] = source.view;
  const image = await output.embedPng(await blob.arrayBuffer());
  page.drawImage(image, { x, y, width: (right - x) * width / viewport.width, height: (top - y) * height / viewport.height, opacity });
}

async function addPdfPageWithBaseOpacity(output: PDFDocument, source: PDFPage, opacity: number, flattened?: PDFPageProxy): Promise<PDFPage> {
  const page = output.addPage();
  const media = source.getMediaBox();
  const crop = source.getCropBox();
  page.setMediaBox(media.x, media.y, media.width, media.height);
  page.setCropBox(crop.x, crop.y, crop.width, crop.height);
  page.setRotation(source.getRotation());
  const userUnit = source.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber);
  if (userUnit) page.node.set(PDFName.of('UserUnit'), userUnit);
  if (flattened) await drawFlattenedPdfPage(output, page, flattened, opacity);
  else if (opacity > 0 && source.node.Contents()) {
    const embedded = await output.embedPage(source, { left: crop.x, bottom: crop.y, right: crop.x + crop.width, top: crop.y + crop.height });
    await embedded.embed();
    // Fade the source page as a single group so overlapping marks do not accumulate opacity.
    output.context.lookup(embedded.ref, PDFStream).dict.set(PDFName.of('Group'), output.context.obj({ S: 'Transparency', I: true }));
    page.drawPage(embedded, { x: crop.x, y: crop.y, opacity });
  }
  return page;
}

export async function generateAnnotatedPdf(
  source: Uint8Array | ArrayBuffer, options: AnnotationOptions & { virtualPages?: readonly VirtualPdfPage[]; hiddenPages?: readonly number[] },
): Promise<Uint8Array> {
  options.signal?.throwIfAborted();
  const original = await PDFDocument.load(source);
  const output = await PDFDocument.create();
  const order = listPdfPages(original.getPageCount(), options.virtualPages, options.hiddenPages);
  const selected = options.pages.flatMap((page) => order[page - 1] ? [order[page - 1]] : []);
  if (!selected.length) throw new Error('没有符合条件的页面');
  const layers = options.layers ?? normalizeLayers();
  const opacity = baseOpacity(layers);
  const copied = opacity === 1 ? await output.copyPages(original, selected.filter((page) => !page.paper).map(({ id }) => id - 1)) : [];
  let copy = 0;
  let renderer: PDFDocumentLoadingTask | undefined;
  // Keep one PDF.js input view. Creating a sliced Uint8Array here duplicated a
  // potentially multi-hundred-MB source while flattening annotated pages.
  try {
    for (const [pageIndex, { id, paper }] of selected.entries()) {
      options.signal?.throwIfAborted();
      let page: PDFPage;
      if (paper) page = output.addPage([letterbox.width, letterbox.height]);
      else if (opacity === 1) page = output.addPage(copied[copy++]);
      else {
        const originalPage = original.getPage(id - 1);
        let flattened: PDFPageProxy | undefined;
        // Native annotation appearance streams are outside the embeddable vector page content.
        if (opacity > 0 && originalPage.node.Annots()?.size() && typeof document !== 'undefined') {
          renderer ??= (await import('../pdf/pdfLoader')).loadPdf(source instanceof Uint8Array ? source : new Uint8Array(source));
          flattened = await (await renderer.promise).getPage(id);
        }
        try {
          page = await addPdfPageWithBaseOpacity(output, originalPage, opacity, flattened);
        } finally {
          flattened?.cleanup();
        }
      }
      const transform = pageTransform(page);
      const targetId = `pdf-page:${options.docId}:${id}` as const;
      const content = visibleLayerContent(options.getContent(targetId), layers);
      extendPage(page, mergeExportBounds(computeContentBounds(content), options.getStrokeBounds?.(targetId) ?? null), transform);
      const paperOptions = paper && opacity > 0 ? { bounds: { minX: 0, minY: 0, maxX: letterbox.width, maxY: letterbox.height },
        config: resolveVirtualPagePaper({ paper, paperConfig: undefined }), opacity } : undefined;
      await drawContent(output, page, content, transform, paperOptions, undefined, layers, options.docRefCover,
        options.pageFramePreview, options.previewLegacyWithV2, options.signal, undefined, options.getStrokeSource?.(targetId));
      options.onProgress?.(((pageIndex + 1) / selected.length) * 0.9);
    }
  } finally {
    await renderer?.destroy();
  }
  await addScratchpad(output, options, selected.map(({ id }) => id));
  options.signal?.throwIfAborted();
  const bytes = await output.save();
  options.onProgress?.(1);
  return bytes;
}

async function drawDocxRegion(html: string, width: number, height: number, padding: number, css: string,
  box: BBox): Promise<HTMLCanvasElement> {
  const template = document.createElement('template');
  template.innerHTML = html;
  const body = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
  body.className = 'docx-page-content';
  body.setAttribute('style', `box-sizing:border-box;width:${width}px;height:${height}px;padding:${padding}px;overflow:hidden;background:white;color:#1c2028`);
  body.append(template.content);
  const contents = new XMLSerializer().serializeToString(body);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 2}" height="${height * 2}" viewBox="0 0 ${width} ${height}">${globalThis.decodeURIComponent('%3Cstyle%3E')}<![CDATA[${css}]]>${globalThis.decodeURIComponent('%3C%2Fstyle%3E')}<foreignObject width="${width}" height="${height}">${contents}</foreignObject></svg>`;
  const image = await decodeImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil((box.maxX - box.minX) * 2);
  canvas.height = Math.ceil((box.maxY - box.minY) * 2);
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法绘制 DOCX 页面');
    context.drawImage(image, -box.minX * 2, -box.minY * 2);
    return canvas;
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  }
}

export async function captureDocxRegion(html: string, box: BBox) {
  const { DOCX_PAGE_WIDTH, DOCX_PAGE_HEIGHT, DOCX_PAGE_PADDING, DOCX_CONTENT_STYLES } = await import('../engine/docxLayout');
  const canvas = await drawDocxRegion(html, DOCX_PAGE_WIDTH, DOCX_PAGE_HEIGHT, DOCX_PAGE_PADDING, DOCX_CONTENT_STYLES, box);
  try {
    return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
  } finally {
    releaseCanvas(canvas);
  }
}

async function rasterDocxPage(html: string, width: number, height: number, padding: number, css: string): Promise<ArrayBuffer> {
  const canvas = await drawDocxRegion(html, width, height, padding, css, { minX: 0, minY: 0, maxX: width, maxY: height });
  try {
    return (await encodePagePng(canvas, 'DOCX')).arrayBuffer();
  } finally {
    releaseCanvas(canvas);
  }
}

export async function generateAnnotatedDocxPdf(source: string[], options: AnnotationOptions,
  { width, height, padding, css }: { width: number; height: number; padding: number; css: string }): Promise<Uint8Array> {
  options.signal?.throwIfAborted();
  const output = await PDFDocument.create();
  const scale = pointsPerCssPixel;
  const selected = options.pages.filter((page) => page >= 1 && page <= source.length);
  if (!selected.length) throw new Error('没有符合条件的页面');
  const layers = options.layers ?? normalizeLayers();
  const opacity = baseOpacity(layers);
  for (const [pageIndex, index] of selected.entries()) {
    options.signal?.throwIfAborted();
    const page = output.addPage([width * scale, height * scale]);
    if (opacity > 0) {
      const png = await rasterDocxPage(source[index - 1], width, height, padding, css);
      page.drawImage(await output.embedPng(png), { width: width * scale, height: height * scale, opacity });
    }
    const targetId = `docx-page:${options.docId}:${index}` as const;
    const content = visibleLayerContent(options.getContent(targetId), layers);
    const transform: Transform = [scale, 0, 0, scale, 0, height * scale];
    extendPage(page, mergeExportBounds(computeContentBounds(content), options.getStrokeBounds?.(targetId) ?? null), transform);
    await drawContent(output, page, content, transform, undefined, undefined, layers, options.docRefCover,
      options.pageFramePreview, options.previewLegacyWithV2, options.signal, undefined, options.getStrokeSource?.(targetId));
    options.onProgress?.(((pageIndex + 1) / selected.length) * 0.9);
  }
  await addScratchpad(output, options, selected);
  options.signal?.throwIfAborted();
  const bytes = await output.save();
  options.onProgress?.(1);
  return bytes;
}
