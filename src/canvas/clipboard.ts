import { getSelectionBounds, objectCorners, type Point } from './geometry';
import { groupLayerContent, visibleLayerContent } from './layerContent';
import { escapeHtml, renderMarkdownAsync } from './markdown';
import { isDarkPaper, renderPaper } from './paperRenderer';
import { readBlobBytes, validateSelectionPng } from './selectionPngValidation';
import { createOverviewStrokeBatch, drawStroke } from './strokeRenderer';
import type { ExportStrokeSource } from '../boardStore/chunkStreamingExport';
import { computePointsBBox } from '../engine/spatialIndex';
import { cachedPageFrameCanvas } from '../pdf/previewBitmapCache';
import { DOC_REF_TITLE_HEIGHT, docRefPreviewHeight } from '../store/docRefCards';
import { resolveEntityImageUrl } from '../sync/clipBlobStorage';
import { setPngResolution, StreamingPngEncoder } from '../export/streamingPng';
import type { BBox, CanvasImage, CanvasPageFrame, CanvasTargetId, InkSelection, LayerMeta, MarkdownNote, PaperConfig, PdfClipCard, Stroke } from '../types/ink';
import { traceRoundedRect } from '../utils/domCompat';

export { validateSelectionPng } from './selectionPngValidation';

const storageKey = 'inkos-clipboard-v1';
const attribute = 'data-inkos-clipboard';
const maxSerializedLength = 64 * 1024 * 1024;
const imageUrlPattern = /^data:image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,/i;
const sha256Pattern = /^[a-f0-9]{64}$/i;
let fallback: { serialized: string; text: string } | undefined;
let svgMathCss: Promise<string> | undefined;

export type ClipboardContent = { kind: 'inkos'; selection: InkSelection }
  | { kind: 'image'; file: Blob }
  | { kind: 'text'; text: string };

interface ImageFingerprint {
  width: number;
  height: number;
  pixels: string;
}

let lastCopied: { selection: InkSelection; bytes: string; pixels: ImageFingerprint | null } | undefined;

export const SELECTION_COPY_PADDING = 18;

export type SelectionSubstrate = { imageDataUrl: string; bounds: BBox; opacity?: number };

export interface CopyOptions {
  layers?: readonly LayerMeta[];
  darkPaper?: boolean;
  paper?: PaperConfig;
  includePaperBackground?: boolean;
  padding?: number;
  drawStroke?: (context: CanvasRenderingContext2D, stroke: Stroke, darkPaper: boolean) => void;
  previewLegacyWithV2?: boolean;
  docRefCover?: (docId: string) => string | null | undefined;
  pageFramePreview?: (frame: CanvasPageFrame) => string | null | undefined;
  resolveImageSource?: (object: CanvasImage | PdfClipCard) => Promise<string | null | undefined> | string | null | undefined;
  substrate?: SelectionSubstrate;
  captureSubstrate?: (region: BBox, signal: AbortSignal) => Promise<SelectionSubstrate | null>;
  signal?: AbortSignal;
}

export interface SelectionRenderOptions extends CopyOptions {
  strokeSource?: ExportStrokeSource;
  bounds?: BBox;
  scale?: number;
  strictSize?: boolean;
  opacity?: number;
  dpi?: number;
  onProgress?: (progress: number) => void;
  /** Cap dimensions to fit inside a single canvas (downscaling if needed) for clipboard/cover thumbnails. */
  fitSingleCanvas?: boolean;
  maxSingleCanvasDim?: number;
  maxSingleCanvasPixels?: number;
  maxTileWidth?: number;
  maxStripHeight?: number;
  maxStripPixels?: number;
}

export function decodeImage(source: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = source;
  return image.decode().then(() => image);
}

async function decodeImagesBounded(sources: readonly (string | null | undefined)[], limit = 2): Promise<(HTMLImageElement | null)[]> {
  const results: (HTMLImageElement | null)[] = Array(sources.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < sources.length) {
      const index = next++;
      const source = sources[index];
      if (source) results[index] = await decodeImage(source).catch(() => null);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, sources.length) }, worker));
  return results;
}

export function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function createCanvasImage(file: Blob, targetId: CanvasTargetId, center: Point): Promise<CanvasImage> {
  const extension = file instanceof File ? file.name.split('.').at(-1)?.toLowerCase() : undefined;
  const inferredType = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
    gif: 'image/gif', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif' }[extension ?? ''];
  let source = file.type.startsWith('image/') ? file : file.slice(0, file.size, inferredType);
  const url = URL.createObjectURL(source);
  let image: HTMLImageElement;
  try {
    image = await decodeImage(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const scale = Math.min(1, 640 / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, image.naturalWidth * scale);
  const height = Math.max(1, image.naturalHeight * scale);
  // Normalize uncommon MIME types so transferred images remain portable across canvases.
  if (!imageUrlPattern.test(`data:${source.type};base64,`)) {
    const canvas = document.createElement('canvas');
    try {
      const rasterScale = Math.min(1, 4096 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * rasterScale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * rasterScale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Unable to open image');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      source = await canvasBlob(canvas);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  return { id: crypto.randomUUID(), targetId, width, height, x: center.x - width / 2, y: center.y - height / 2,
    imageDataUrl: await dataUrl(source), createdAt: Date.now() };
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Unable to encode PNG')), 'image/png');
  });
}

function roundedRect(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number) {
  context.beginPath();
  traceRoundedRect(context, x, y, width, height, radius);
}

function applyPosition(context: CanvasRenderingContext2D, object: { x: number; y: number; rotation?: number; skew?: number }) {
  context.translate(object.x, object.y);
  context.rotate(object.rotation ?? 0);
  context.transform(1, 0, Math.tan(object.skew ?? 0), 1, 0, 0);
}

function mathStyles(): Promise<string> {
  svgMathCss ??= (async () => {
    const { fontUrls, katexCss } = await import('./katexExportStyles');
    const faces = [...katexCss.matchAll(/@font-face\{([^{}]*?)src:url\(fonts\/([^()]+\.woff2)\)[^{}]*?\}/g)];
    const embedded = await Promise.all(faces.map(async ([, properties, name]) => {
      const url = fontUrls[`/node_modules/katex/dist/fonts/${name}`];
      if (typeof url !== 'string') return '';
      try {
        const response = await fetch(url);
        if (!response.ok) return '';
        const font = await dataUrl(await response.blob());
        return `@font-face{${properties}src:url(${font}) format("woff2")}`;
      } catch {
        return '';
      }
    }));
    return embedded.join('') + katexCss.replace(/@font-face\{[^{}]*\}/g, '');
  })();
  return svgMathCss;
}

const noteExportStyles = `
  *{box-sizing:border-box} .note{padding:9px 11px;overflow:hidden;font:13px/1.5 sans-serif;overflow-wrap:anywhere}
  .note>:first-child{margin-top:0}.note>:last-child{margin-bottom:0}p,ul,ol,pre,blockquote,table{margin:.45em 0}
  h1,h2,h3,h4,h5,h6{margin:.6em 0 .3em;line-height:1.25}h1{font-size:1.45em}h2{font-size:1.28em}h3{font-size:1.12em}
  ul,ol{padding-left:1.5em}a{color:inherit;text-decoration:underline}img{max-width:100%;height:auto}
  pre{padding:6px;white-space:pre-wrap}code{font-family:monospace}blockquote{padding-left:9px;border-left:2px solid #999}
  table{border-collapse:collapse}th,td{padding:3px 6px;border:1px solid #999}`;

export async function renderNoteImage(note: MarkdownNote, width: number, height: number, color: string): Promise<HTMLImageElement | null> {
  const html = await renderMarkdownAsync(note.content);
  const body = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
  body.setAttribute('class', 'note');
  body.setAttribute('style', `width:${width}px;height:${height}px;color:${color}`);
  const contents = document.createElement('template');
  contents.innerHTML = html;
  for (const image of contents.content.querySelectorAll('img')) {
    if (!imageUrlPattern.test(image.getAttribute('src') ?? '')) image.replaceWith(document.createTextNode(image.alt));
  }
  body.append(contents.content);
  const serialized = new XMLSerializer().serializeToString(body);
  const math = html.includes('class="katex') ? await mathStyles() : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 2}" height="${height * 2}" viewBox="0 0 ${width} ${height}">${globalThis.decodeURIComponent('%3Cstyle%3E')}<![CDATA[${noteExportStyles}${math}]]>${globalThis.decodeURIComponent('%3C%2Fstyle%3E')}<foreignObject width="${width}" height="${height}">${serialized}</foreignObject></svg>`;
  try {
    return await decodeImage(`data:image/svg+xml,${encodeURIComponent(svg)}`);
  } catch {
    return null;
  }
}

function printNoteFallback(context: CanvasRenderingContext2D, content: string, width: number, height: number) {
  context.font = '13px sans-serif';
  for (const [index, line] of content.split('\n').entries()) {
    const baseline = index * 18 + 21;
    if (baseline >= height - 4) break;
    context.fillText(line, 11, baseline, Math.max(1, width - 22));
  }
}

export function selectionPng(selection: InkSelection, options: SelectionRenderOptions = {}): Promise<Blob> {
  return renderPng(selection, options);
}

export function renderWorkspaceCoverPreview(selection: InkSelection,
  options: SelectionRenderOptions & { bounds: BBox; scale: number }): Promise<HTMLCanvasElement> {
  const dark = options.darkPaper ?? (options.paper ? isDarkPaper(options.paper) : false);
  const groups = options.layers ? groupLayerContent(selection, options.layers) : [{ content: selection, opacity: 1 }];
  const width = Math.max(1, options.bounds.maxX - options.bounds.minX);
  const height = Math.max(1, options.bounds.maxY - options.bounds.minY);
  const scale = Math.min(options.scale, 1600 / Math.max(width, height));
  return renderSelectionCanvas(groups, options.bounds, 0, scale, dark, options, scale, 4);
}

export function renderBoardCoverPng(selection: InkSelection,
  options: Pick<SelectionRenderOptions, 'paper' | 'layers' | 'pageFramePreview' | 'signal'> & { bounds: BBox; scale: number }): Promise<Blob> {
  const { bounds, scale } = options;
  const { strokes, images, clips } = selection;
  const strokeLimit = 4000;
  const sampled = strokes.length <= strokeLimit ? strokes : Array.from({ length: strokeLimit }, (_, index) =>
    strokes[Math.round(index * (strokes.length - 1) / (strokeLimit - 1))]);
  const candidates: { item: CanvasImage | PdfClipCard; area: number }[] = [];
  for (const objects of [images, clips]) {
    for (const item of objects) {
      if (Math.max(item.width, item.height) * scale < 4) continue;
      const box = computePointsBBox(objectCorners(item));
      const width = Math.min(bounds.maxX, box.maxX) - Math.max(bounds.minX, box.minX);
      const height = Math.min(bounds.maxY, box.maxY) - Math.max(bounds.minY, box.minY);
      if (width > 0 && height > 0) candidates.push({ item, area: width * height });
    }
  }
  candidates.sort((a, b) => b.area - a.area);
  const visibleImages = new Set(candidates.slice(0, 16).map(({ item }) => item));
  return renderPng({ ...selection, strokes: sampled, images: images.filter((item) => visibleImages.has(item)),
    clips: clips.filter((item) => visibleImages.has(item)) }, { ...options, padding: 0, fitSingleCanvas: true }, scale, 4);
}

const DEFAULT_MAX_SINGLE_CANVAS_DIM = 8192;
const DEFAULT_MAX_SINGLE_CANVAS_PIXELS = 32_000_000;
const DEFAULT_MAX_TILE_WIDTH = 4096;
const DEFAULT_MAX_STRIP_HEIGHT = 512;
const DEFAULT_MAX_STRIP_PIXELS = 4_000_000;

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function boxesIntersect(a: BBox, b: BBox): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

function expandBox(box: BBox, margin: number): BBox {
  return { minX: box.minX - margin, minY: box.minY - margin, maxX: box.maxX + margin, maxY: box.maxY + margin };
}

function strokeCullBox(stroke: Stroke): BBox | null {
  if (!stroke.bbox) return null;
  const brushMargin = stroke.brush.kind === 'neon'
    ? Math.max(stroke.brush.size * 4, 48)
    : stroke.brush.size * 2;
  const shapeMargin = stroke.shape ? stroke.shape.strokeWidth * 2 + 16 : 8;
  return expandBox(stroke.bbox, brushMargin + shapeMargin);
}

function objectCullBox(object: { x: number; y: number; width: number; height: number; rotation?: number; skew?: number }): BBox {
  return expandBox(computePointsBBox(objectCorners(object)), 16);
}

function drawSubstrate(context: CanvasRenderingContext2D, substrate: SelectionSubstrate, image: HTMLImageElement,
  x: number, y: number, scale: number, includeBackground: boolean, tileX = 0, tileY = 0) {
  const { bounds, opacity } = substrate;
  const dx = (bounds.minX + x) * scale - tileX;
  const dy = (bounds.minY + y) * scale - tileY;
  const dw = (bounds.maxX - bounds.minX) * scale;
  const dh = (bounds.maxY - bounds.minY) * scale;
  context.save();
  if (!includeBackground) {
    context.fillStyle = '#ffffff';
    context.fillRect(dx, dy, dw, dh);
  }
  context.globalAlpha = opacity ?? 1;
  context.drawImage(image, dx, dy, dw, dh);
  context.restore();
}

async function renderTiledPng(
  groups: readonly PaintGroup[],
  bounds: BBox,
  padding: number,
  scale: number,
  targetWidth: number,
  targetHeight: number,
  dark: boolean,
  options: SelectionRenderOptions,
  coverScale?: number,
): Promise<Blob> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  const x = padding - bounds.minX;
  const y = padding - bounds.minY;
  const includeBackground = options.includePaperBackground ?? Boolean(options.paper);
  const substrateImage = options.substrate ? await decodeImage(options.substrate.imageDataUrl) : null;
  signal?.throwIfAborted();

  const prepared = await preparePaintAssets(groups, dark, options, signal);
  const canvas = document.createElement('canvas');
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Unable to render selection');

    const maxTileW = Math.max(1, Math.floor(options.maxTileWidth ?? DEFAULT_MAX_TILE_WIDTH));
    const maxStripH = Math.max(1, Math.floor(options.maxStripHeight ?? DEFAULT_MAX_STRIP_HEIGHT));
    const maxStripPx = Math.max(targetWidth, Math.floor(options.maxStripPixels ?? DEFAULT_MAX_STRIP_PIXELS));
    const tileWidth = Math.min(targetWidth, maxTileW);
    const stripHeight = Math.max(1, Math.min(targetHeight, maxStripH, Math.floor(maxStripPx / targetWidth) || 1));
    const numCols = Math.ceil(targetWidth / tileWidth);
    const numStrips = Math.ceil(targetHeight / stripHeight);
    const totalTiles = numCols * numStrips;

    const encoder = new StreamingPngEncoder(targetWidth, targetHeight, { dpi: options.dpi });
    const stripRgba = numCols > 1 ? new Uint8Array(targetWidth * stripHeight * 4) : null;
    let completedTiles = 0;

    for (let stripY = 0; stripY < targetHeight; stripY += stripHeight) {
      signal?.throwIfAborted();
      const curH = Math.min(stripHeight, targetHeight - stripY);

      for (let colX = 0; colX < targetWidth; colX += tileWidth) {
        signal?.throwIfAborted();
        const curW = Math.min(tileWidth, targetWidth - colX);
        if (canvas.width !== curW) canvas.width = curW;
        if (canvas.height !== curH) canvas.height = curH;

        if (typeof context.setTransform === 'function') context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, curW, curH);

        if (includeBackground) {
          if (options.paper) {
            renderPaper(context, options.paper, { x: x * scale - colX, y: y * scale - stripY, zoom: scale }, 1);
          } else {
            context.fillStyle = dark ? '#181a1f' : '#ffffff';
            context.fillRect(0, 0, curW, curH);
          }
        }

        if (options.substrate && substrateImage) {
          drawSubstrate(context, options.substrate, substrateImage, x, y, scale, includeBackground, colX, stripY);
        }

        context.save();
        context.translate(x * scale - colX, y * scale - stripY);
        context.scale(scale, scale);
        const tileWorldBox: BBox = {
          minX: colX / scale - x,
          minY: stripY / scale - y,
          maxX: (colX + curW) / scale - x,
          maxY: (stripY + curH) / scale - y,
        };
        for (const pass of drawPreparedSelection(context, groups, prepared.assets, dark, options, coverScale, tileWorldBox,
          undefined, options.strokeSource)) {
          if (!pass || !options.strokeSource) continue;
          for await (const strokes of options.strokeSource.batches(pass.layerId, pass.mask, tileWorldBox)) {
            signal?.throwIfAborted();
            for (const stroke of strokes) {
              if (options.drawStroke) options.drawStroke(context, stroke, dark);
              else drawStroke(context, stroke, dark, true, undefined, pass.opacity, false, false, options.previewLegacyWithV2);
            }
          }
        }
        context.restore();

        const tileData = context.getImageData(0, 0, curW, curH).data;
        if (numCols === 1) {
          encoder.pushRows(tileData, curH);
        } else if (stripRgba) {
          const srcStride = curW * 4;
          const dstStride = targetWidth * 4;
          const dstColOffset = colX * 4;
          for (let row = 0; row < curH; row++) {
            stripRgba.set(
              tileData.subarray(row * srcStride, (row + 1) * srcStride),
              row * dstStride + dstColOffset,
            );
          }
        }

        completedTiles++;
        onProgress?.((completedTiles / totalTiles) * 0.95);
        await yieldToMainThread();
      }

      if (numCols > 1 && stripRgba) {
        signal?.throwIfAborted();
        encoder.pushRows(stripRgba.subarray(0, targetWidth * curH * 4), curH);
      }
    }

    signal?.throwIfAborted();
    const blob = encoder.finish();
    onProgress?.(1);
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    prepared.release();
  }
}

async function renderPng(selection: InkSelection, options: SelectionRenderOptions, coverScale?: number, sliceMs?: number): Promise<Blob> {
  options.signal?.throwIfAborted();
  const bounds = options.bounds ?? getSelectionRenderBounds(selection, options.layers);
  if (!bounds) throw new Error('No objects selected');
  const padding = options.padding ?? 6;
  if (!options.substrate && options.captureSubstrate) {
    const signal = options.signal ?? new AbortController().signal;
    let substrate: SelectionSubstrate | null = null;
    try {
      substrate = await options.captureSubstrate(expandBox(bounds, padding), signal);
    } catch {
      // A failed backdrop capture still leaves the editable ink available to render.
    }
    signal.throwIfAborted();
    options = { ...options, substrate: substrate ?? undefined, signal };
  }
  const width = Math.max(1, bounds.maxX - bounds.minX + padding * 2);
  const height = Math.max(1, bounds.maxY - bounds.minY + padding * 2);
  const requestedScale = options.scale ?? 2;
  const maxDim = Math.max(1, Math.floor(options.maxSingleCanvasDim ?? DEFAULT_MAX_SINGLE_CANVAS_DIM));
  const maxPixels = Math.max(1, Math.floor(options.maxSingleCanvasPixels ?? DEFAULT_MAX_SINGLE_CANVAS_PIXELS));
  const dark = options.darkPaper ?? (options.paper ? isDarkPaper(options.paper) : false);
  const groups = options.layers ? groupLayerContent(selection, options.layers, Boolean(options.strokeSource)) : [{ content: selection, opacity: options.opacity ?? 1 }];

  const targetWidth = Math.max(1, Math.ceil(width * requestedScale));
  const targetHeight = Math.max(1, Math.ceil(height * requestedScale));
  const exceedsSingleCanvas = targetWidth > maxDim || targetHeight > maxDim || targetWidth * targetHeight > maxPixels;

  if (options.strokeSource || (exceedsSingleCanvas && !options.fitSingleCanvas)) {
    return renderTiledPng(groups, bounds, padding, requestedScale, targetWidth, targetHeight, dark, options, coverScale);
  }

  const scale = options.fitSingleCanvas
    ? Math.min(requestedScale, maxDim / Math.max(width, height), Math.sqrt(maxPixels / (width * height)))
    : requestedScale;
  const canvas = await renderSelectionCanvas(groups, bounds, padding, scale, dark, options,
    coverScale === undefined ? undefined : scale, sliceMs);
  try {
    options.signal?.throwIfAborted();
    let blob = await canvasBlob(canvas);
    if (options.dpi) blob = await setPngResolution(blob, options.dpi);
    options.onProgress?.(1);
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function renderSelectionCanvas(groups: readonly PaintGroup[], bounds: BBox, padding: number, scale: number,
  dark: boolean, options: SelectionRenderOptions, coverScale?: number, sliceMs?: number): Promise<HTMLCanvasElement> {
  options.signal?.throwIfAborted();
  const canvas = document.createElement('canvas');
  const width = Math.max(1, bounds.maxX - bounds.minX + padding * 2);
  const height = Math.max(1, bounds.maxY - bounds.minY + padding * 2);
  canvas.width = Math.max(1, Math.ceil(width * scale));
  canvas.height = Math.max(1, Math.ceil(height * scale));
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Unable to render selection');
    const x = padding - bounds.minX;
    const y = padding - bounds.minY;
    const includeBackground = options.includePaperBackground ?? Boolean(options.paper);
    if (includeBackground) {
      if (options.paper) {
        renderPaper(context, options.paper, { x: x * scale, y: y * scale, zoom: scale }, 1);
      } else {
        context.fillStyle = dark ? '#181a1f' : '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
    }
    if (options.substrate) {
      const substrate = await decodeImage(options.substrate.imageDataUrl);
      options.signal?.throwIfAborted();
      drawSubstrate(context, options.substrate, substrate, x, y, scale, includeBackground);
    }
    context.scale(scale, scale);
    context.translate(x, y);
    const prepared = await preparePaintAssets(groups, dark, options, options.signal);
    try {
      options.signal?.throwIfAborted();
      if (sliceMs === undefined) {
        drawPreparedSelection(context, groups, prepared.assets, dark, options, coverScale).next();
      } else {
        let deadline = performance.now() + sliceMs;
        for (const _ of drawPreparedSelection(context, groups, prepared.assets, dark, options, coverScale,
          undefined, () => performance.now() >= deadline)) {
          await yieldToMainThread();
          options.signal?.throwIfAborted();
          deadline = performance.now() + sliceMs;
        }
      }
    } finally {
      prepared.release();
    }
    return canvas;
  } catch (error) {
    canvas.width = 0;
    canvas.height = 0;
    throw error;
  }
}

/** Renders the exact PNG payload used by Copy selection. */
export function renderSelectionCopyPng(selection: InkSelection, options: CopyOptions = {}): Promise<Blob> {
  return selectionPng(selection, {
    ...options,
    includePaperBackground: options.includePaperBackground ?? true,
    padding: options.padding ?? SELECTION_COPY_PADDING,
    fitSingleCanvas: true,
  });
}

/** Renders an arbitrary canvas region, including paper or PDF substrate with no ink objects. */
export function renderRegionCopyPng(region: BBox, content: InkSelection, options: CopyOptions = {}): Promise<Blob> {
  return selectionPng(content, {
    ...options,
    bounds: region,
    padding: options.padding ?? 0,
    includePaperBackground: options.includePaperBackground ?? true,
    fitSingleCanvas: true,
  });
}

export function getSelectionRenderBounds(selection: InkSelection, layers?: readonly LayerMeta[]) {
  const visible = layers ? visibleLayerContent(selection, layers) : selection;
  return getSelectionBounds({ ...visible, notes: visible.notes.map((note) => note.collapsed ? { ...note, height: 32 } : note) });
}

type PaintGroup = { content: InkSelection; opacity: number; layerId?: string };

type PaintAssets = {
  images: (HTMLImageElement | null)[];
  notes: (HTMLImageElement | null)[];
  covers: (HTMLImageElement | null)[];
  pages: (HTMLImageElement | null)[];
};

async function preparePaintAssets(
  groups: readonly PaintGroup[],
  dark: boolean,
  { docRefCover, pageFramePreview, resolveImageSource }: CopyOptions,
  signal?: AbortSignal,
): Promise<{ assets: PaintAssets[]; release: () => void }> {
  const textColor = dark ? '#ECEDEF' : '#16171A';
  const releases: Array<() => void> = [];
  const release = () => {
    for (const fn of releases.splice(0)) fn();
  };
  const resolveObjectSources = async (objects: readonly (CanvasImage | PdfClipCard)[]) => Promise.all(objects.map(async (object) => {
    signal?.throwIfAborted();
    if (resolveImageSource) {
      const provided = await resolveImageSource(object);
      if (provided !== undefined) return provided;
    }
    const resolved = await resolveEntityImageUrl(object);
    if (!resolved) return null;
    releases.push(resolved.release);
    return resolved.url;
  }));
  try {
    const assets = await Promise.all(groups.map(async ({ content }) => {
      signal?.throwIfAborted();
      const objects = [...content.images, ...content.clips];
      const cards = content.docRefs ?? [];
      const frames = [...content.pageFrames].sort((a, b) => a.z - b.z);
      const imageSources = await resolveObjectSources(objects);
      signal?.throwIfAborted();
      return {
        images: await decodeImagesBounded(imageSources),
        notes: await Promise.all(content.notes.map((note) => note.collapsed || note.width < 2 || note.height < 33 ? null
          : renderNoteImage(note, note.width, note.height - 32, textColor))),
        covers: await Promise.all(cards.map(({ docId }) => {
          const source = docRefCover?.(docId);
          return source ? decodeImage(source).catch(() => null) : null;
        })),
        pages: await decodeImagesBounded(frames.map((frame) => pageFramePreview?.(frame))),
      } satisfies PaintAssets;
    }));
    return { assets, release };
  } catch (error) {
    release();
    throw error;
  }
}

function* drawPreparedSelection(
  context: CanvasRenderingContext2D,
  groups: readonly PaintGroup[],
  assets: readonly PaintAssets[],
  dark: boolean,
  { drawStroke: paintStroke, pageFramePreview, previewLegacyWithV2 }: CopyOptions,
  coverScale?: number,
  clipWorldBox?: BBox,
  shouldYield?: () => boolean,
  strokeSource?: ExportStrokeSource,
) {
  const colors = dark ? { surface: '#17181B', header: '#1D1E22', text: '#ECEDEF', border: '#34363D' }
    : { surface: '#FFFFFF', header: '#F6F6F8', text: '#16171A', border: '#D5D7DE' };

  const drawFrame = (frame: CanvasPageFrame, image: HTMLImageElement | null, opacity: number) => {
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, frame);
    context.fillStyle = '#FFFFFF';
    context.fillRect(0, 0, frame.w, frame.h);
    const preview = image ?? (pageFramePreview ? undefined : cachedPageFrameCanvas(frame));
    const previewWidth = image?.naturalWidth ?? preview?.width ?? 0;
    const previewHeight = image?.naturalHeight ?? preview?.height ?? 0;
    if (preview && previewWidth > 0 && previewHeight > 0) {
      const scale = Math.min(frame.w / previewWidth, frame.h / previewHeight);
      const width = previewWidth * scale;
      const height = previewHeight * scale;
      context.drawImage(preview, (frame.w - width) / 2, (frame.h - height) / 2, width, height);
    } else if (frame.w > 16 && frame.h > 24) {
      context.fillStyle = '#4B5563';
      context.font = '11px monospace';
      context.fillText('PDF · P.' + frame.page, 8, 18, frame.w - 16);
    }
    context.restore();
  };

  const drawObject = (object: InkSelection['images'][number] | InkSelection['clips'][number], image: HTMLImageElement | null,
    opacity: number) => {
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, object);
    const isClip = 'sourcePage' in object;
    if (isClip) {
      roundedRect(context, 0, 0, object.width, object.height, 8);
      context.fillStyle = colors.surface;
      context.fill();
      context.save();
      context.clip();
    }
    if (image) {
      const crop = 'crop' in object ? object.crop : undefined;
      if (crop) {
        const { naturalWidth: iw, naturalHeight: ih } = image;
        context.drawImage(image, crop.x * iw, crop.y * ih, crop.width * iw, crop.height * ih, 0, 0, object.width, object.height);
      } else context.drawImage(image, 0, 0, object.width, object.height);
    } else if (isClip) {
      context.fillStyle = colors.header;
      context.fillRect(0, 0, object.width, object.height);
    }
    if (isClip) {
      context.restore();
      roundedRect(context, 0, 0, object.width, object.height, 8);
      context.strokeStyle = colors.border;
      context.lineWidth = 1;
      context.stroke();
      const label = 'P.' + object.sourcePage;
      context.font = '11px monospace';
      const labelWidth = context.measureText(label).width + 12;
      const x = Math.max(0, object.width - labelWidth - 5);
      roundedRect(context, x, 5, labelWidth, 22, 4);
      context.fillStyle = colors.surface;
      context.fill();
      context.strokeStyle = colors.border;
      context.stroke();
      context.fillStyle = colors.text;
      context.fillText(label, x + 6, 19);
    }
    context.restore();
  };

  const drawCard = (card: NonNullable<InkSelection['docRefs']>[number], image: HTMLImageElement | null, opacity: number) => {
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, card);
    roundedRect(context, 0, 0, card.width, card.height, 7);
    context.fillStyle = colors.surface;
    context.fill();
    context.strokeStyle = colors.border;
    context.stroke();
    context.clip();
    context.fillStyle = colors.text;
    context.font = '600 12px sans-serif';
    context.fillText(card.titleSnapshot, 8, 18, card.width - 16);
    context.translate(0, DOC_REF_TITLE_HEIGHT);
    const height = docRefPreviewHeight(card);
    context.fillStyle = colors.header;
    context.fillRect(0, 0, card.width, height);
    if (image) {
      context.beginPath();
      context.rect(0, 0, card.width, height);
      context.clip();
      const scale = (card.previewMode === 'fit' ? Math.min : Math.max)(card.width / image.naturalWidth, height / image.naturalHeight);
      const width = image.naturalWidth * scale;
      const scaledHeight = image.naturalHeight * scale;
      context.drawImage(image, (card.width - width) / 2, (height - scaledHeight) / 2, width, scaledHeight);
    }
    context.restore();
  };

  const drawNote = (note: InkSelection['notes'][number], image: HTMLImageElement | null, opacity: number) => {
    const noteHeight = note.collapsed ? 32 : note.height;
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, note);
    roundedRect(context, 0, 0, note.width, noteHeight, 8);
    context.fillStyle = colors.surface;
    context.fill();
    context.strokeStyle = colors.border;
    context.stroke();
    context.clip();
    context.fillStyle = colors.header;
    context.fillRect(0, 0, note.width, 31);
    context.fillStyle = colors.text;
    context.font = '11px sans-serif';
    context.fillText('Markdown', 11, 20);
    if (!note.collapsed) {
      context.translate(0, 32);
      if (image) context.drawImage(image, 0, 0, note.width, noteHeight - 32);
      else printNoteFallback(context, note.content, note.width, noteHeight - 32);
    }
    context.restore();
  };

  const frameEntries = groups.flatMap((group, groupIndex) => group.content.pageFrames
    .map((frame) => ({ frame, opacity: group.opacity, groupIndex })));
  frameEntries.sort((a, b) => a.frame.z - b.frame.z || a.groupIndex - b.groupIndex);
  for (const { frame, opacity, groupIndex } of frameEntries) {
    if (shouldYield?.()) yield;
    if (clipWorldBox && !boxesIntersect(objectCullBox({ x: frame.x, y: frame.y, width: frame.w, height: frame.h, rotation: frame.rotation }), clipWorldBox)) continue;
    const sortedFrames = [...groups[groupIndex].content.pageFrames].sort((a, b) => a.z - b.z);
    const frameIndex = sortedFrames.findIndex(({ id }) => id === frame.id);
    drawFrame(frame, assets[groupIndex].pages[frameIndex], opacity);
  }

  const overview = coverScale === undefined ? undefined : createOverviewStrokeBatch(context, coverScale, dark);
  function* drawStrokes(strokes: readonly Stroke[], opacity: number, mask: boolean) {
    for (const stroke of strokes) {
      if (shouldYield?.()) {
        overview?.flush();
        yield;
      }
      if (Boolean(stroke.shape?.maskReveal) !== mask) continue;
      if (clipWorldBox) {
        const box = strokeCullBox(stroke);
        if (box && !boxesIntersect(box, clipWorldBox)) continue;
      }
      if (overview?.add(stroke, opacity)) continue;
      if (paintStroke) paintStroke(context, stroke, dark);
      else drawStroke(context, stroke, dark, !overview, undefined, opacity, false, false, previewLegacyWithV2);
    }
    overview?.flush();
  }

  for (const [groupIndex, { content, opacity, layerId }] of groups.entries()) {
    const objects = [...content.images, ...content.clips];
    for (const [index, object] of objects.entries()) {
      if (shouldYield?.()) yield;
      if (clipWorldBox && !boxesIntersect(objectCullBox(object), clipWorldBox)) continue;
      const image = assets[groupIndex].images[index];
      if (image || 'sourcePage' in object) drawObject(object, image, opacity);
    }
    for (const [index, card] of (content.docRefs ?? []).entries()) {
      if (shouldYield?.()) yield;
      if (clipWorldBox && !boxesIntersect(objectCullBox(card), clipWorldBox)) continue;
      drawCard(card, assets[groupIndex].covers[index], opacity);
    }
    yield* drawStrokes(content.strokes, opacity, false);
    if (strokeSource && layerId !== undefined) yield { layerId, opacity, mask: false };
    for (const [index, note] of content.notes.entries()) {
      if (shouldYield?.()) yield;
      const noteHeight = note.collapsed ? 32 : note.height;
      if (clipWorldBox && !boxesIntersect(objectCullBox({ ...note, height: noteHeight }), clipWorldBox)) continue;
      drawNote(note, assets[groupIndex].notes[index], opacity);
    }
  }

  for (const { content, opacity, layerId } of groups) {
    yield* drawStrokes(content.strokes, opacity, true);
    if (strokeSource && layerId !== undefined) yield { layerId, opacity, mask: true };
  }
}
function textFromSelection(selection: InkSelection) {
  return [...selection.notes.map((note) => note.content), ...(selection.docRefs ?? []).map((card) => card.titleSnapshot),
    ...selection.pageFrames.map(({ docId, page }) => `PDF ${docId} · P.${page}`)]
    .filter(Boolean).join('\n\n');
}

function mirror(serialized: string, text: string) {
  fallback = { serialized, text };
  try {
    localStorage.setItem(storageKey, serialized);
  } catch {
    // The tab still retains the complete selection when the storage quota is exceeded.
  }
}

function legacyCopy(html: string, text: string): boolean {
  let written = false;
  const listener = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/html', html);
    event.clipboardData.setData('text/plain', text);
    written = true;
  };
  document.addEventListener('copy', listener, true);
  try {
    return document.execCommand('copy') && written;
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', listener, true);
  }
}

let pendingCopy: { selection: InkSelection; controller: AbortController } | null = null;

async function blobHash(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await readBlobBytes(blob));
  let hash = 2166136261;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
  return `${bytes.length}:${(hash >>> 0).toString(16)}`;
}

async function decodedFingerprint(blob: Blob): Promise<ImageFingerprint | null> {
  let source: ImageBitmap | HTMLImageElement | undefined;
  let url: string | undefined;
  const canvas = document.createElement('canvas');
  try {
    if (typeof createImageBitmap === 'function') source = await createImageBitmap(blob);
    else {
      url = URL.createObjectURL(blob);
      source = await decodeImage(url);
    }
    const width = source.width || (source as HTMLImageElement).naturalWidth;
    const height = source.height || (source as HTMLImageElement).naturalHeight;
    if (!width || !height) return null;
    const sample = 64;
    canvas.width = Math.min(sample, width);
    canvas.height = Math.min(sample, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 2166136261;
    for (const byte of data) hash = Math.imul(hash ^ byte, 16777619);
    return { width, height, pixels: `${canvas.width}x${canvas.height}:${(hash >>> 0).toString(16)}` };
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    if (url) URL.revokeObjectURL(url);
    (source as ImageBitmap | undefined)?.close?.();
  }
}

export async function copySelection(selection: InkSelection, options: CopyOptions = {}, requireSystem = false): Promise<boolean> {
  if (!document.hasFocus() || document.visibilityState !== 'visible' || options.signal?.aborted) return false;
  const serialized = JSON.stringify({ version: 1, selection });
  const text = textFromSelection(selection);
  const html = `<div ${attribute}="${escapeHtml(serialized)}">${escapeHtml(text)}</div>`;
  if (!requireSystem) mirror(serialized, text);
  pendingCopy?.controller.abort();
  pendingCopy = null;
  function fallbackCopy() {
    if (!legacyCopy(html, text)) return false;
    lastCopied = undefined;
    if (requireSystem) mirror(serialized, text);
    return true;
  }
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    return !options.signal?.aborted && fallbackCopy();
  }
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const request = { selection, controller };
  pendingCopy = request;
  window.addEventListener('blur', () => controller.abort(), { signal });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') controller.abort();
  }, { signal });
  const isCurrent = () => pendingCopy === request && !signal.aborted && document.hasFocus() && document.visibilityState === 'visible';
  try {
    const png = await renderSelectionCopyPng(selection, { ...options, signal });
    if (!isCurrent()) return false;
    await validateSelectionPng(png, signal);
    if (!isCurrent()) return false;
    const [bytes, pixels] = await Promise.all([blobHash(png), decodedFingerprint(png)]);
    if (!isCurrent()) return false;
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' }),
      'image/png': png,
    })]);
    if (!isCurrent()) return false;
    lastCopied = { selection, bytes, pixels };
    if (requireSystem) mirror(serialized, text);
    return true;
  } catch {
    return isCurrent() && fallbackCopy();
  } finally {
    controller.abort();
    if (pendingCopy === request) pendingCopy = null;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numbers(value: Record<string, unknown>, fields: string[]): boolean {
  return fields.every((field) => Number.isFinite(value[field]));
}

function box(value: unknown): boolean {
  return record(value) && numbers(value, ['minX', 'minY', 'maxX', 'maxY']);
}

function entry(value: unknown): value is Record<string, unknown> {
  return record(value) && typeof value.id === 'string' && typeof value.targetId === 'string' && Number.isFinite(value.createdAt);
}

function positioned(value: unknown): value is Record<string, unknown> & { width: number; height: number } {
  return entry(value) && numbers(value, ['x', 'y', 'width', 'height']) && (value.width as number) > 0 && (value.height as number) > 0
    && (value.layerId === undefined || (typeof value.layerId === 'string' && value.layerId.length > 0))
    && (value.rotation === undefined || Number.isFinite(value.rotation)) && (value.skew === undefined || Number.isFinite(value.skew));
}

function pageFrameEntry(value: unknown): value is CanvasPageFrame {
  return entry(value) && numbers(value, ['x', 'y', 'w', 'h', 'z']) && Number(value.w) > 0 && Number(value.h) > 0
    && typeof value.docId === 'string' && !!value.docId && Number.isInteger(value.page) && Number(value.page) > 0
    && (value.layerId === undefined || (typeof value.layerId === 'string' && value.layerId.length > 0))
    && (value.rotation === undefined || Number.isFinite(value.rotation));
}

function imageEntry(value: unknown): boolean {
  if (!positioned(value) || typeof value.imageDataUrl !== 'string') return false;
  const hasInlineImage = imageUrlPattern.test(value.imageDataUrl);
  const hasBlobHash = (typeof value.imageSha256 === 'string' && sha256Pattern.test(value.imageSha256))
    || (typeof value.imageBlobHash === 'string' && sha256Pattern.test(value.imageBlobHash));
  if (!hasInlineImage && !(value.imageDataUrl === '' && hasBlobHash)) return false;
  if (value.crop === undefined) return true;
  const crop = value.crop;
  if (!record(crop) || !numbers(crop, ['x', 'y', 'width', 'height'])) return false;
  const { x, y, width, height } = crop as { x: number; y: number; width: number; height: number };
  return x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1.00001 && y + height <= 1.00001;
}

function point(value: unknown): boolean {
  return record(value) && numbers(value, ['x', 'y']);
}

function snappedShape(value: unknown): boolean {
  return value === undefined || (record(value) && Array.isArray(value.points) && value.points.every(point)
    && ['line', 'arrow', 'circle', 'ellipse', 'rectangle', 'square', 'triangle'].includes(String(value.kind))
    && (value.center === undefined || point(value.center))
    && ['rx', 'ry', 'angle'].every((field) => value[field] === undefined || Number.isFinite(value[field])));
}

function shapeStroke(value: unknown): boolean {
  return value === undefined || (record(value)
    && ['rect', 'rounded-rect', 'ellipse', 'line', 'arrow', 'triangle'].includes(String(value.kind))
    && ['stroke', 'fill', 'both'].includes(String(value.fillMode))
    && numbers(value, ['x1', 'y1', 'x2', 'y2', 'strokeWidth', 'opacity'])
    && Number(value.strokeWidth) >= 0 && Number(value.opacity) >= 0 && Number(value.opacity) <= 1
    && typeof value.strokeColor === 'string' && typeof value.fillColor === 'string'
    && ['maskReveal', 'revealed'].every((field) => value[field] === undefined || typeof value[field] === 'boolean')
    && ['cornerRadius', 'rotation'].every((field) => value[field] === undefined || Number.isFinite(value[field])));
}

function strokeEntry(value: unknown): boolean {
  return entry(value) && typeof value.layerId === 'string' && box(value.bbox) && snappedShape(value.snappedShape)
    && shapeStroke(value.shape)
    && (value.rulerSnap === undefined || (record(value.rulerSnap) && point(value.rulerSnap.start) && point(value.rulerSnap.end)))
    && record(value.brush) && typeof value.brush.color === 'string' && numbers(value.brush, ['size', 'opacity', 'smoothing'])
    && ['gel', 'fountain', 'ballpoint', 'pencil', 'highlighter', 'engineering', 'neon', 'eraser'].includes(String(value.brush.kind))
    && Array.isArray(value.points) && value.points.every((sample) => record(sample)
      && numbers(sample, ['x', 'y', 'pressure', 'tiltX', 'tiltY', 'timestamp']));
}

export function validateSelection(selection: unknown): InkSelection | null {
  if (!record(selection)) return null;
  const { strokes, notes, images, clips, docRefs, pageFrames = [] } = selection;
  if (!Array.isArray(strokes) || !strokes.every(strokeEntry)
    || !Array.isArray(notes) || !notes.every((note) => positioned(note) && typeof note.content === 'string' && typeof note.collapsed === 'boolean')
    || !Array.isArray(images) || !images.every(imageEntry)
    || !Array.isArray(clips) || !clips.every((clip) => positioned(clip) && imageEntry(clip)
      && typeof clip.sourceDocId === 'string' && Number.isInteger(clip.sourcePage) && box(clip.sourceRect))
    || (docRefs !== undefined && (!Array.isArray(docRefs) || !docRefs.every((card) => positioned(card)
      && typeof card.docId === 'string' && !!card.docId && typeof card.titleSnapshot === 'string' && Number.isFinite(card.updatedAt)
      && (card.previewMode === undefined || card.previewMode === 'crop' || card.previewMode === 'fit')
      && (card.previewHeight === undefined || Number.isFinite(card.previewHeight))
      && (card.preset === undefined || card.preset === 'S' || card.preset === 'M' || card.preset === 'L'))))
    || !Array.isArray(pageFrames) || !pageFrames.every(pageFrameEntry)) return null;
  return { strokes, notes, images, clips, pageFrames, ...(docRefs && { docRefs }) };
}

function deserialize(serialized: string | null): InkSelection | null {
  if (!serialized || serialized.length > maxSerializedLength) return null;
  try {
    const { version, selection } = JSON.parse(serialized) as { version: unknown; selection: unknown };
    const content = version === 1 && validateSelection(selection);
    return content && (content.strokes.length || content.notes.length || content.images.length || content.clips.length ||
      content.docRefs?.length || content.pageFrames.length)
      ? content : null;
  } catch {
    return null;
  }
}

function nativeSelection(html: string): InkSelection | null {
  if (!html.includes(attribute) || html.length > maxSerializedLength * 3) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  return deserialize(template.content.querySelector(`div[${attribute}]`)?.getAttribute(attribute) ?? null);
}

function readMirror(): InkSelection | null {
  try {
    const latest = localStorage.getItem(storageKey);
    return deserialize(latest) ?? deserialize(fallback?.serialized ?? null);
  } catch {
    return deserialize(fallback?.serialized ?? null);
  }
}

export async function readClipboard(data: DataTransfer | null): Promise<ClipboardContent | null> {
  // The system may still expose the previous item while the PNG is being encoded.
  if (pendingCopy) return { kind: 'inkos', selection: pendingCopy.selection };
  const html = data?.getData('text/html') ?? '';
  const text = data?.getData('text/plain') ?? '';
  const native = nativeSelection(html);
  if (native) return { kind: 'inkos', selection: native };
  const image = data && (Array.from(data.items).find((item) => item.type.startsWith('image/'))?.getAsFile()
    ?? Array.from(data.files).find((file) => file.type.startsWith('image/')));
  if (image) {
    const copied = lastCopied;
    if (copied) {
      const [bytes, pixels] = await Promise.all([blobHash(image), decodedFingerprint(image)]);
      if (bytes === copied.bytes || (pixels && copied.pixels && pixels.width === copied.pixels.width && pixels.height === copied.pixels.height && pixels.pixels === copied.pixels.pixels)) {
        return { kind: 'inkos', selection: copied.selection };
      }
    }
    return { kind: 'image', file: image };
  }
  // Some Chromium clipboard events expose an image MIME type without a readable
  // file. Preserve the in-app copy when the browser cannot provide image bytes.
  if (lastCopied && data?.types.some((type) => type.startsWith('image/'))) {
    return { kind: 'inkos', selection: lastCopied.selection };
  }
  if (text && !html && text === fallback?.text) {
    const selection = deserialize(fallback.serialized);
    if (selection) return { kind: 'inkos', selection };
  }
  if (text) return { kind: 'text', text };
  if (!data || data.types.length === 0) {
    const selection = readMirror();
    if (selection) return { kind: 'inkos', selection };
  }
  return null;
}
