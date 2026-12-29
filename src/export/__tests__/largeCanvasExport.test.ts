import 'fake-indexeddb/auto';
import { inflate } from 'pako';
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectionPng } from '../../canvas/clipboard';
import { emptySelection, strokeBounds } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { shapeFromDrag, shapeStrokePoints } from '../../engine/shapeStroke';
import type { CanvasImage, CanvasPageFrame, DocRefCard, InkSelection, MarkdownNote, PaperConfig, PdfClipCard, Stroke } from '../../types/ink';
import { generateCanvasPdf } from '../pdfExport';
import { crc32, StreamingPngEncoder } from '../streamingPng';
import { generateSvg } from '../vectorExport';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq8sAAAAASUVORK5CYII=';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_BASE64), (c) => c.charCodeAt(0));

interface ParsedPngChunk {
  type: string;
  data: Uint8Array;
  crcValid: boolean;
}

interface ParsedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  chunks: ParsedPngChunk[];
  phys?: { ppuX: number; ppuY: number; unit: number };
  rgba: Uint8Array;
}

function parseAndVerifyPng(bytes: Uint8Array, decodePixels = true): ParsedPng {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  expect(Array.from(bytes.subarray(0, 8))).toEqual(sig);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: ParsedPngChunk[] = [];
  const idatParts: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let phys: ParsedPng['phys'];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const typeBytes = bytes.subarray(offset + 4, offset + 8);
    const type = String.fromCharCode(...typeBytes);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const storedCrc = view.getUint32(offset + 8 + length);
    const computedCrc = crc32(bytes.subarray(offset + 4, offset + 8 + length));
    chunks.push({ type, data, crcValid: storedCrc === computedCrc });

    if (type === 'IHDR') {
      const ihdr = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = ihdr.getUint32(0);
      height = ihdr.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'pHYs') {
      const pv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      phys = { ppuX: pv.getUint32(0), ppuY: pv.getUint32(4), unit: data[8] };
    } else if (type === 'IDAT') {
      idatParts.push(data);
    }
    offset += 12 + length;
    if (type === 'IEND') break;
  }

  expect(offset).toBe(bytes.length);
  expect(chunks.length).toBeGreaterThanOrEqual(3);
  expect(chunks[0].type).toBe('IHDR');
  expect(chunks[chunks.length - 1].type).toBe('IEND');
  for (const chunk of chunks) {
    expect(chunk.crcValid).toBe(true);
  }

  let rgba = new Uint8Array(0);
  if (decodePixels) {
    const totalIdat = idatParts.reduce((sum, p) => sum + p.length, 0);
    const compressed = new Uint8Array(totalIdat);
    let pos = 0;
    for (const part of idatParts) {
      compressed.set(part, pos);
      pos += part.length;
    }
    const raw = inflate(compressed);
    const stride = width * 4;
    expect(raw.length).toBe(height * (stride + 1));
    rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      expect(raw[y * (stride + 1)]).toBe(0); // filter None
      rgba.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
    }
  }

  return { width, height, bitDepth, colorType, chunks, phys, rgba };
}

function parseHexRgba(style: string): [number, number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(style.trim());
  if (!m) return [0, 0, 0, 255];
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
}

/** Minimal software-rasterizing Canvas2D mock supporting transforms and exact pixel readback. */
function createSoftwareCanvasMock() {
  let maxAllocatedW = 0;
  let maxAllocatedH = 0;
  let tileDrawCount = 0;

  const createCanvas = () => {
    let w = 0;
    let h = 0;
    let buffer = new Uint8ClampedArray(0);

    const resize = (nextW: number, nextH: number) => {
      w = nextW;
      h = nextH;
      maxAllocatedW = Math.max(maxAllocatedW, w);
      maxAllocatedH = Math.max(maxAllocatedH, h);
      buffer = new Uint8ClampedArray(w * h * 4);
    };

    let tx = 0;
    let ty = 0;
    let sx = 1;
    let sy = 1;
    const stack: Array<{ tx: number; ty: number; sx: number; sy: number; fillStyle: string; globalAlpha: number }> = [];

    const context = {
      canvas: null as unknown as { width: number; height: number },
      fillStyle: '#000000',
      strokeStyle: '#000000',
      lineWidth: 1,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      font: '12px sans-serif',
      setTransform(a: number, _b: number, _c: number, d: number, e: number, f: number) {
        sx = a;
        sy = d;
        tx = e;
        ty = f;
      },
      translate(dx: number, dy: number) {
        tx += dx * sx;
        ty += dy * sy;
      },
      scale(fx: number, fy: number) {
        sx *= fx;
        sy *= fy;
      },
      save() {
        stack.push({ tx, ty, sx, sy, fillStyle: this.fillStyle, globalAlpha: this.globalAlpha });
      },
      restore() {
        const prev = stack.pop();
        if (prev) {
          tx = prev.tx;
          ty = prev.ty;
          sx = prev.sx;
          sy = prev.sy;
          this.fillStyle = prev.fillStyle;
          this.globalAlpha = prev.globalAlpha;
        }
      },
      clearRect(rx: number, ry: number, rw: number, rh: number) {
        const x0 = Math.max(0, Math.floor(rx * sx + tx));
        const y0 = Math.max(0, Math.floor(ry * sy + ty));
        const x1 = Math.min(w, Math.ceil((rx + rw) * sx + tx));
        const y1 = Math.min(h, Math.ceil((ry + rh) * sy + ty));
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = (y * w + x) * 4;
            buffer[idx] = 0;
            buffer[idx + 1] = 0;
            buffer[idx + 2] = 0;
            buffer[idx + 3] = 0;
          }
        }
      },
      fillRect(rx: number, ry: number, rw: number, rh: number) {
        const [r, g, b, a] = parseHexRgba(this.fillStyle);
        const x0 = Math.max(0, Math.floor(rx * sx + tx));
        const y0 = Math.max(0, Math.floor(ry * sy + ty));
        const x1 = Math.min(w, Math.ceil((rx + rw) * sx + tx));
        const y1 = Math.min(h, Math.ceil((ry + rh) * sy + ty));
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = (y * w + x) * 4;
            buffer[idx] = r;
            buffer[idx + 1] = g;
            buffer[idx + 2] = b;
            buffer[idx + 3] = a;
          }
        }
      },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      fill() {},
      getImageData(gx: number, gy: number, gw: number, gh: number) {
        tileDrawCount++;
        if (gx === 0 && gy === 0 && gw === w && gh === h) {
          return { data: new Uint8ClampedArray(buffer), width: gw, height: gh };
        }
        const out = new Uint8ClampedArray(gw * gh * 4);
        for (let row = 0; row < gh; row++) {
          const srcStart = ((gy + row) * w + gx) * 4;
          out.set(buffer.subarray(srcStart, srcStart + gw * 4), row * gw * 4);
        }
        return { data: out, width: gw, height: gh };
      },
    };

    const canvas = {
      get width() { return w; },
      set width(val: number) { resize(val, h); },
      get height() { return h; },
      set height(val: number) { resize(w, val); },
      getContext: () => context,
      toBlob(cb: (blob: Blob) => void) {
        const enc = new StreamingPngEncoder(Math.max(1, w), Math.max(1, h));
        enc.pushRows(buffer, Math.max(1, h));
        cb(enc.finish());
      },
    };
    context.canvas = canvas;
    return canvas;
  };

  return {
    createCanvas,
    stats: () => ({ maxAllocatedW, maxAllocatedH, tileDrawCount }),
  };
}

function makeStroke(id: string, color: string, x1: number, y1: number, x2: number, y2: number): Stroke {
  const brush: Stroke['brush'] = { id: 'gel', name: 'Gel', kind: 'gel', color, size: 4, opacity: 1, smoothing: 0 };
  const points: Stroke['points'] = [
    { x: x1, y: y1, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
    { x: x2, y: y2, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
  ];
  return {
    id,
    targetId: 'board:test-large',
    layerId: 'annotation',
    brush,
    points,
    bbox: strokeBounds({ points, brush }),
    cluster_id: null,
    dirty: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('Infinite Canvas Export Overhaul', () => {
  beforeEach(async () => {
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await inkDb.delete();
  });

  describe('1. Unlimited Tiled / Streaming PNG Export', () => {
    it('assembles multi-strip and multi-column tiles seamlessly with zero seam errors and valid CRCs', async () => {
      const mock = createSoftwareCanvasMock();
      vi.stubGlobal('document', { createElement: () => mock.createCanvas() });

      const strokeA = makeStroke('s-red', '#e11d48', 10, 10, 90, 80);
      const strokeB = makeStroke('s-blue', '#2563eb', 30, 5, 85, 85);
      const selection: InkSelection = { ...emptySelection, strokes: [strokeA, strokeB] };
      const bounds = { minX: 0, minY: 0, maxX: 100, maxY: 90 };

      // Custom deterministic drawStroke that paints colored blocks spanning column seams (x=64,128) and strip seams (y=50,100)
      const drawStroke = (ctx: CanvasRenderingContext2D, stroke: Stroke) => {
        ctx.fillStyle = stroke.brush.color;
        if (stroke.id === 's-red') {
          ctx.fillRect(20, 15, 65, 55); // world [20..85]x[15..70] => px [40..170]x[30..140], crosses col seams 64,128 and strip seams 50,100!
        } else {
          ctx.fillRect(55, 40, 35, 35); // world [55..90]x[40..75] => px [110..180]x[80..150], crosses col seam 128 and strip seam 100!
        }
      };

      // Reference single-canvas PNG (200x180)
      const refBlob = await selectionPng(selection, {
        bounds,
        padding: 0,
        scale: 2,
        includePaperBackground: true,
        drawStroke,
        maxSingleCanvasDim: 512,
        maxSingleCanvasPixels: 1_000_000,
      });
      const refPng = parseAndVerifyPng(new Uint8Array(await refBlob.arrayBuffer()));

      // Tiled multi-column + multi-strip PNG (200x180 split into 4 cols x 4 strips = 16 tiles)
      const progressEvents: number[] = [];
      const tiledBlob = await selectionPng(selection, {
        bounds,
        padding: 0,
        scale: 2,
        includePaperBackground: true,
        drawStroke,
        dpi: 300,
        strictSize: true, // must NOT throw even if legacy caller sets strictSize!
        maxSingleCanvasDim: 80,
        maxTileWidth: 64,
        maxStripHeight: 50,
        onProgress: (p) => progressEvents.push(p),
      });
      const tiledPng = parseAndVerifyPng(new Uint8Array(await tiledBlob.arrayBuffer()));

      expect(tiledPng.width).toBe(200);
      expect(tiledPng.height).toBe(180);
      expect(tiledPng.bitDepth).toBe(8);
      expect(tiledPng.colorType).toBe(6);
      expect(tiledPng.phys).toEqual({ ppuX: 11811, ppuY: 11811, unit: 1 });
      // Every single pixel — including across all strip and column joins — must match reference bit-for-bit!
      expect(tiledPng.rgba).toEqual(refPng.rgba);
      expect(progressEvents.length).toBeGreaterThanOrEqual(16);
      expect(progressEvents[progressEvents.length - 1]).toBe(1);
    });

    it('exports a 10,000 x 12,000 px canvas (120 MP) without hitting size limits while capping peak tile canvas size', async () => {
      let peakTileWidth = 0;
      let peakTileHeight = 0;
      let curW = 0;
      let curH = 0;
      const reusableRowCache = new Map<number, Uint8ClampedArray>();

      const fastContext = {
        fillStyle: '#ffffff',
        setTransform() {},
        clearRect() {},
        fillRect() {},
        save() {},
        restore() {},
        translate() {},
        scale() {},
        getImageData(_x: number, _y: number, gw: number, gh: number) {
          const size = gw * gh * 4;
          let buf = reusableRowCache.get(size);
          if (!buf) {
            buf = new Uint8ClampedArray(size);
            buf.fill(255); // solid opaque white paper
            reusableRowCache.set(size, buf);
          }
          return { data: buf, width: gw, height: gh };
        },
      };

      const canvas = {
        get width() { return curW; },
        set width(val: number) { curW = val; peakTileWidth = Math.max(peakTileWidth, val); },
        get height() { return curH; },
        set height(val: number) { curH = val; peakTileHeight = Math.max(peakTileHeight, val); },
        getContext: () => fastContext,
      };
      vi.stubGlobal('document', { createElement: () => canvas });

      const stroke = makeStroke('huge-stroke', '#111827', 10, 10, 4990, 5990);
      const selection: InkSelection = { ...emptySelection, strokes: [stroke] };
      const bounds = { minX: 0, minY: 0, maxX: 5000, maxY: 6000 };

      const blob = await selectionPng(selection, {
        bounds,
        padding: 0,
        scale: 2, // 10,000 x 12,000 px = 120 MP (> 8192px & > 32MP!)
        dpi: 300,
        strictSize: true,
        drawStroke: () => {},
        maxTileWidth: 4096,
        maxStripHeight: 512,
        maxStripPixels: 4_000_000, // caps strip height to 400 rows (~16 MiB)
      });

      const parsed = parseAndVerifyPng(new Uint8Array(await blob.arrayBuffer()), false);
      expect(parsed.width).toBe(10000);
      expect(parsed.height).toBe(12000);
      expect(parsed.phys).toEqual({ ppuX: 11811, ppuY: 11811, unit: 1 });
      expect(peakTileWidth).toBeLessThanOrEqual(4096);
      expect(peakTileHeight).toBeLessThanOrEqual(400);
    }, 30_000);

    it('aborts multi-strip tiled PNG export cleanly when AbortSignal triggers', async () => {
      const mock = createSoftwareCanvasMock();
      vi.stubGlobal('document', { createElement: () => mock.createCanvas() });

      const controller = new AbortController();
      const selection: InkSelection = { ...emptySelection, strokes: [makeStroke('s1', '#000000', 0, 0, 100, 100)] };
      let progressCalls = 0;

      await expect(selectionPng(selection, {
        bounds: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
        padding: 0,
        scale: 2,
        maxSingleCanvasDim: 64,
        maxTileWidth: 64,
        maxStripHeight: 32,
        drawStroke: () => {},
        signal: controller.signal,
        onProgress: () => {
          progressCalls++;
          if (progressCalls === 2) controller.abort();
        },
      })).rejects.toThrow();

      expect(progressCalls).toBe(2);
      expect(mock.stats().tileDrawCount).toBeLessThan(20);
    });
  });

  describe('2. Self-Contained SVG Export with Embedded Media & Exact Z-Order', () => {
    it('embeds dehydrated images, PDF clips, blob: URLs, pageFrames, docRefs, notes and strokes with zero dangling blob: URLs', async () => {
      const imgHash = 'a'.repeat(64);
      const clipHash = 'b'.repeat(64);
      await inkDb.blobs.bulkPut([
        { sha256: imgHash, blob: new Blob([TINY_PNG_BYTES], { type: '' }) }, // empty MIME tests magic-byte sniffing!
        { sha256: clipHash, blob: new Blob([TINY_PNG_BYTES], { type: 'image/png' }) },
      ]);

      // Stub fetch to convert blob: URLs into base64 data URIs
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === 'blob:https://app.local/mock-image' || url === 'blob:https://app.local/mock-cover') {
          return new Response(TINY_PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
        }
        return new Response(null, { status: 404 });
      }));

      const dehydratedImage: CanvasImage = {
        id: 'img-dehydrated',
        targetId: 'board:svg-test',
        x: 20,
        y: 30,
        width: 120,
        height: 80,
        imageDataUrl: '',
        imageSha256: imgHash,
        createdAt: 1,
      };
      const blobUrlImage: CanvasImage = {
        id: 'img-blob-url',
        targetId: 'board:svg-test',
        x: 160,
        y: 30,
        width: 100,
        height: 60,
        imageDataUrl: 'blob:https://app.local/mock-image',
        createdAt: 2,
      };
      const dehydratedClip: PdfClipCard = {
        id: 'clip-pdf-cutout',
        targetId: 'board:svg-test',
        sourceDocId: 'pdf-linear-algebra',
        sourcePage: 7,
        sourceRect: { minX: 0, minY: 0, maxX: 100, maxY: 60 },
        x: 40,
        y: 140,
        width: 240,
        height: 150,
        imageDataUrl: '',
        imageBlobHash: clipHash,
        createdAt: 3,
      };
      const docRef: DocRefCard = {
        id: 'docref-1',
        targetId: 'board:svg-test',
        docId: 'doc-ref-target',
        titleSnapshot: '线性代数教材',
        previewMode: 'fit',
        x: 320,
        y: 40,
        width: 180,
        height: 220,
        createdAt: 4,
        updatedAt: 4,
      };
      const pageFrame: CanvasPageFrame = {
        id: 'frame-1',
        targetId: 'board:svg-test',
        docId: 'pdf-linear-algebra',
        page: 3,
        x: 10,
        y: 10,
        w: 300,
        h: 400,
        z: 1,
        createdAt: 5,
      };
      const note: MarkdownNote = {
        id: 'note-1',
        targetId: 'board:svg-test',
        x: 340,
        y: 280,
        width: 200,
        height: 120,
        content: '矩阵秩的定理\nrank(AB) <= min(rank(A), rank(B))',
        collapsed: false,
        createdAt: 6,
        updatedAt: 6,
      };
      const inkStroke = makeStroke('ink-1', '#e11d48', 50, 160, 220, 240);
      const maskShape = shapeFromDrag(
        { shapeKind: 'rounded-rect', fillMode: 'fill', color: '#aa1111', fillColor: '#e7ddc4', strokeWidth: 2, opacity: 0.35, maskReveal: true },
        { x: 60, y: 180 },
        { x: 180, y: 230 },
        false,
      );
      const maskStroke: Stroke = {
        ...inkStroke,
        id: 'mask-1',
        shape: maskShape,
        points: shapeStrokePoints(maskShape, 1),
        bbox: { minX: 59, minY: 179, maxX: 181, maxY: 231 },
      };

      const selection: InkSelection = {
        strokes: [inkStroke, maskStroke],
        images: [dehydratedImage, blobUrlImage],
        clips: [dehydratedClip],
        docRefs: [docRef],
        pageFrames: [pageFrame],
        notes: [note],
      };
      const paper: PaperConfig = { pattern: 'grid', tone: 'kokuyo', spacing: 24, opacity: 0.5 };
      const svg = await generateSvg(
        selection,
        { minX: 0, minY: 0, maxX: 600, maxY: 500 },
        paper,
        1,
        undefined,
        (docId) => (docId === 'doc-ref-target' ? 'blob:https://app.local/mock-cover' : undefined),
        (frame) => (frame.id === 'frame-1' ? TINY_PNG_DATA_URL : undefined),
      );

      // Must be valid self-contained SVG with ZERO dangling blob: URLs
      expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      expect(svg).not.toContain('blob:');

      // All 5 embedded images (pageFrame + dehydratedImage + blobUrlImage + dehydratedClip + docRef cover) must be inline data URIs
      const embeddedImageMatches = svg.match(/<image href="data:image\/png;base64,/g) ?? [];
      expect(embeddedImageMatches.length).toBe(5);

      // Clip badge, docRef title, note content (XML-escaped), and stroke color must all be present
      expect(svg).toContain('P.7');
      expect(svg).toContain('线性代数教材');
      expect(svg).toContain('矩阵秩的定理');
      expect(svg).toContain('rank(AB) &lt;= min(rank(A), rank(B))');
      expect(svg).toContain('#e11d48');

      // Exact visual z-order: paper -> pageFrame -> images/clips -> docRefs -> normal strokes -> notes -> mask-reveal strokes
      const posPaper = svg.indexOf('url(#ink-paper)');
      const posPageFrame = svg.indexOf('PDF · P.3');
      const posClip = svg.indexOf('P.7');
      const posDocRef = svg.indexOf('线性代数教材');
      const posStroke = svg.indexOf('#e11d48');
      const posNote = svg.indexOf('矩阵秩的定理');
      const posMask = svg.toLowerCase().indexOf('#e7ddc4');

      expect(posPaper).toBeGreaterThan(-1);
      expect(posPageFrame).toBeGreaterThan(posPaper);
      expect(posClip).toBeGreaterThan(posPageFrame);
      expect(posDocRef).toBeGreaterThan(posClip);
      expect(posStroke).toBeGreaterThan(posDocRef);
      expect(posNote).toBeGreaterThan(posStroke);
      expect(posMask).toBeGreaterThan(posNote);
    });
  });

  describe('3. Unblocked Large-Canvas PDF Export', () => {
    it('exports a huge 12,000 x 24,000 px board cleanly within PDF 14,400 pt spec bounds', async () => {
      const clipHash = 'c'.repeat(64);
      const imgHash = 'd'.repeat(64);
      await inkDb.blobs.bulkPut([
        { sha256: clipHash, blob: new Blob([TINY_PNG_BYTES], { type: 'image/png' }) },
        { sha256: imgHash, blob: new Blob([TINY_PNG_BYTES], { type: 'image/png' }) },
      ]);

      const selection: InkSelection = {
        strokes: [
          makeStroke('top-stroke', '#1e2955', 100, 100, 11800, 400),
          makeStroke('bottom-stroke', '#dc2626', 200, 23200, 11600, 23800),
        ],
        images: [{
          id: 'huge-board-img',
          targetId: 'board:test-large',
          x: 500,
          y: 600,
          width: 400,
          height: 300,
          imageDataUrl: '',
          imageSha256: imgHash,
          createdAt: 1,
        }],
        clips: [{
          id: 'huge-board-clip',
          targetId: 'board:test-large',
          sourceDocId: 'pdf-linear-algebra',
          sourcePage: 12,
          sourceRect: { minX: 0, minY: 0, maxX: 200, maxY: 100 },
          x: 800,
          y: 22000,
          width: 600,
          height: 400,
          imageDataUrl: '',
          imageSha256: clipHash,
          createdAt: 2,
        }],
        docRefs: [{
          id: 'huge-board-docref',
          targetId: 'board:test-large',
          docId: 'doc-1',
          titleSnapshot: '线代讲义',
          previewMode: 'fit',
          x: 2000,
          y: 12000,
          width: 240,
          height: 300,
          createdAt: 3,
          updatedAt: 3,
        }],
        pageFrames: [{
          id: 'huge-board-frame',
          targetId: 'board:test-large',
          docId: 'pdf-linear-algebra',
          page: 1,
          x: 100,
          y: 1000,
          w: 600,
          h: 800,
          z: 0,
          createdAt: 4,
        }],
        notes: [{
          id: 'huge-board-note',
          targetId: 'board:test-large',
          x: 3000,
          y: 18000,
          width: 300,
          height: 180,
          content: '特征值与特征向量',
          collapsed: false,
          createdAt: 5,
          updatedAt: 5,
        }],
      };

      const progressValues: number[] = [];
      const pdfBytes = await generateCanvasPdf(
        selection,
        { minX: 0, minY: 0, maxX: 12000, maxY: 24000 },
        {
          paper: { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 24, opacity: 0.5 },
          scale: 2, // raw requested = 18,000 x 36,000 pt (> 14,400 pt limit!)
          imageScale: 2,
          pageFramePreview: () => TINY_PNG_DATA_URL,
          onProgress: (p) => progressValues.push(p),
        },
      );

      expect(new TextDecoder().decode(pdfBytes.subarray(0, 5))).toBe('%PDF-');
      const parsed = await PDFDocument.load(pdfBytes);
      expect(parsed.getPageCount()).toBe(1);

      const page = parsed.getPage(0);
      const { width, height } = page.getSize();
      expect(width).toBeLessThanOrEqual(14400);
      expect(height).toBeLessThanOrEqual(14400);
      expect(width).toBeCloseTo(7200, 1);
      expect(height).toBeCloseTo(14400, 1);

      // Embedded image XObjects for pageFrame + image + clip must exist
      const xObjects = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
      expect(xObjects?.keys().length ?? 0).toBeGreaterThanOrEqual(3);
      expect(progressValues[progressValues.length - 1]).toBe(1);
    });
  });
});
