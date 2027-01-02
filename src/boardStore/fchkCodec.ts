import { blake3 } from '@noble/hashes/blake3';
import type { BBox, Stroke, StrokePoint } from '../types/ink';

export const FCHK_HEADER_BYTES = 128;
export const FCHK_ROW_BYTES = 64;
export const FCHK_CHUNK_SIZE = 1024;
const FCHK_MAGIC = 0x4643484b;
const FCHK_VERSION = 2;

export type PointMode = 0 | 1 | 2;

export interface FchkHeader {
  version: number;
  flags: number;
  cx: number;
  cy: number;
  shardId: number;
  rowCount: number;
  ptCount: number;
  hilNodeCount: number;
  lsn: bigint;
  hash: Uint8Array;
  chunkEpochMs: number;
  layerHist: number[];
  tightBbox: BBox;
  rowOff: number;
  ptOff: number;
  hilOff: number;
  microOff: number;
  paletteOff: number;
  extrasOff: number;
}

export interface EncodeFchkOptions {
  cx?: number;
  cy?: number;
  shardId?: number;
  lsn?: bigint | number;
  chunkEpochMs?: number;
}

export interface EncodedFchkChunk { buffer: ArrayBuffer; header: FchkHeader; }
export interface DecodedFchkChunk { buffer: ArrayBuffer; header: FchkHeader; strokes: Stroke[]; }
export interface FchkRegionQuery { strokes: Stroke[]; rowsVisited: number; }

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pointMode(stroke: Stroke): PointMode {
  const quantized = stroke.points.every((point) => point.x * 100 === Math.round(point.x * 100)
    && point.y * 100 === Math.round(point.y * 100)
    && point.pressure * 1000 === Math.round(point.pressure * 1000)
    && point.tiltX * 10 === Math.round(point.tiltX * 10)
    && point.tiltY * 10 === Math.round(point.tiltY * 10)
    && Number.isInteger(point.timestamp));
  if (stroke.engineVersion === 2 || stroke.points.some((point) => point.tiltX !== 0 || point.tiltY !== 0)) return quantized ? 1 : 2;
  if (stroke.points.some((point) => point.x * 8 !== Math.round(point.x * 8) || point.y * 8 !== Math.round(point.y * 8)
    || point.pressure * 1000 !== Math.round(point.pressure * 1000) || !Number.isInteger(point.timestamp))) return 2;
  if (stroke.points.every((point) => Number.isFinite(point.x * 100) && Number.isFinite(point.y * 100))) {
    const origin = stroke.points[0];
    if (origin && stroke.points.every((point) => Math.abs(point.x - origin.x) <= 4095 && Math.abs(point.y - origin.y) <= 4095)) return 0;
  }
  return 2;
}

function tightBbox(strokes: Stroke[]): BBox {
  if (strokes.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return strokes.reduce((bbox, stroke) => ({ minX: Math.min(bbox.minX, stroke.bbox.minX), minY: Math.min(bbox.minY, stroke.bbox.minY), maxX: Math.max(bbox.maxX, stroke.bbox.maxX), maxY: Math.max(bbox.maxY, stroke.bbox.maxY) }), { ...strokes[0].bbox });
}

function hashPayload(bytes: Uint8Array): Uint8Array { return blake3(bytes, { dkLen: 16 }); }

export function encodeFchkChunk(strokes: Stroke[], options: EncodeFchkOptions = {}): EncodedFchkChunk {
  const first = strokes.find((stroke) => stroke.points.length > 0)?.points[0];
  const cx = options.cx ?? Math.floor((first?.x ?? 0) / FCHK_CHUNK_SIZE);
  const cy = options.cy ?? Math.floor((first?.y ?? 0) / FCHK_CHUNK_SIZE);
  const modes = strokes.map(pointMode);
  const rowOff = FCHK_HEADER_BYTES;
  const ptOff = rowOff + strokes.length * FCHK_ROW_BYTES;
  const microOff = ptOff + strokes.reduce((size, stroke, index) => size + stroke.points.length * (modes[index] === 0 ? 8 : modes[index] === 1 ? 16 : 48), 0);
  const microBytes = strokes.reduce((size, stroke) => size + (stroke.points.length > 16 ? Math.ceil(stroke.points.length / 16) * 8 : 0), 0);
  const idPoolOff = microOff + microBytes;
  const idPoolBytes = strokes.reduce((size, stroke) => size + (isUuid(stroke.id) ? 0 : 4 + encoder.encode(stroke.id).byteLength), 0);
  const extrasPoolOff = idPoolOff + idPoolBytes;
  const extras = strokes.map((stroke) => encoder.encode(JSON.stringify({ targetId: stroke.targetId, layerId: stroke.layerId, brush: stroke.brush, engineVersion: stroke.engineVersion, pointerType: stroke.pointerType, snappedShape: stroke.snappedShape, rulerSnap: stroke.rulerSnap, shape: stroke.shape, authorUserId: stroke.authorUserId, authorName: stroke.authorName, cluster_id: stroke.cluster_id, transcription: stroke.transcription, transcriptionFingerprint: stroke.transcriptionFingerprint, via: stroke.via, batchId: stroke.batchId, pressureGamma: stroke.pressureGamma, createdAt: stroke.createdAt, updatedAt: stroke.updatedAt, dirty: stroke.dirty })));
  const hilOff = extrasPoolOff + extras.reduce((size, value) => size + 4 + value.byteLength, 0);
  const hilbertOrder = strokes.map((stroke, index) => ({ index, code: hilbert16((stroke.bbox.minX + stroke.bbox.maxX) / 2 - cx * FCHK_CHUNK_SIZE, (stroke.bbox.minY + stroke.bbox.maxY) / 2 - cy * FCHK_CHUNK_SIZE) })).sort((a, b) => a.code - b.code || a.index - b.index);
  const nodes = strokes.length >= 64 ? buildPackedTree(hilbertOrder.map(({ index }) => index), strokes, cx, cy) : [];
  const crcOffset = hilOff + nodes.length * 16 + (nodes.length ? strokes.length * 4 : 0);
  const buffer = new ArrayBuffer(crcOffset + 4);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const rowView = new Uint32Array(buffer, rowOff, strokes.length * 16);
  const rowSigned = new Int32Array(buffer, rowOff, strokes.length * 16);
  const layerHist = Array(8).fill(0) as number[];
  const layerSlots = new Map([...new Set(strokes.map((stroke) => stroke.layerId).sort())].map((layerId, index) => [layerId, Math.min(index, 7)]));
  let pointCursor = ptOff;
  let microCursor = microOff;
  let idCursor = idPoolOff;
  let extrasCursor = extrasPoolOff;
  strokes.forEach((stroke, row) => {
    const rowByte = rowOff + row * FCHK_ROW_BYTES;
    const firstPoint = stroke.points[0] ?? { x: 0, y: 0, pressure: 0, tiltX: 0, tiltY: 0, timestamp: stroke.createdAt };
    const originX = Math.round((firstPoint.x - cx * FCHK_CHUNK_SIZE) * 8);
    const originY = Math.round((firstPoint.y - cy * FCHK_CHUNK_SIZE) * 8);
    const layerIdx = layerSlots.get(stroke.layerId) ?? 0;
    layerHist[layerIdx] += 1;
    const mode = modes[row];
    if (isUuid(stroke.id)) {
      bytes.set(uuidToBytes(stroke.id), rowByte);
    } else {
      view.setUint32(rowByte, idCursor, true);
      view.setUint16(rowByte + 18, (mode & 3) | (1 << 5), true);
      const id = encoder.encode(stroke.id);
      view.setUint32(idCursor, id.byteLength, true);
      bytes.set(id, idCursor + 4);
      idCursor += 4 + id.byteLength;
    }
    view.setUint8(rowByte + 16, layerIdx);
    view.setUint8(rowByte + 17, 0);
    let flags = mode | (isUuid(stroke.id) ? 0 : (1 << 5));
    if (stroke.dirty) flags |= 1 << 9;
    view.setUint16(rowByte + 18, flags, true);
    view.setUint32(rowByte + 20, colorToRgba(stroke.brush.color), true);
    view.setInt16(rowByte + 24, clampInt16(originX), true);
    view.setInt16(rowByte + 26, clampInt16(originY), true);
    const b = stroke.bbox;
    for (const [index, value] of [b.minX - cx * FCHK_CHUNK_SIZE, b.minY - cy * FCHK_CHUNK_SIZE, b.maxX - cx * FCHK_CHUNK_SIZE, b.maxY - cy * FCHK_CHUNK_SIZE].entries()) view.setInt16(rowByte + 28 + index * 2, clampInt16(Math.round(value * 8)), true);
    view.setUint16(rowByte + 36, stroke.points.length & 0xffff, true);
    const microCount = stroke.points.length > 16 ? Math.ceil(stroke.points.length / 16) : 0;
    view.setUint16(rowByte + 38, microCount, true);
    view.setUint32(rowByte + 40, pointCursor, true);
    view.setUint32(rowByte + 44, row, true);
    view.setUint32(rowByte + 48, row, true);
    view.setUint32(rowByte + 52, hashSeed(stroke.id), true);
    const extra = extras[row];
    view.setUint16(rowByte + 18, view.getUint16(rowByte + 18, true) | (1 << 10), true);
    view.setUint32(rowByte + 60, extrasCursor, true);
    view.setUint32(extrasCursor, extra.byteLength, true); bytes.set(extra, extrasCursor + 4); extrasCursor += 4 + extra.byteLength;
    const rowMicroOff = microCount ? microCursor : 0;
    view.setUint32(rowByte + 56, rowMicroOff, true);
    // The two typed views intentionally keep row-table access allocation-free.
    rowView[row * 16 + 14] = (microCount << 16) | (rowMicroOff & 0xffff);
    rowSigned[row * 16 + 7] = view.getInt32(rowByte + 28, true);
    for (const point of stroke.points) {
    if (mode === 0) {
        view.setInt16(pointCursor, clampInt16(Math.round((point.x - firstPoint.x) * 8)), true);
        view.setInt16(pointCursor + 2, clampInt16(Math.round((point.y - firstPoint.y) * 8)), true);
        view.setUint16(pointCursor + 4, clampUint16(point.timestamp - firstPoint.timestamp), true);
        view.setUint16(pointCursor + 6, pressure1000(point.pressure), true);
        pointCursor += 8;
      } else if (mode === 1) {
        view.setInt32(pointCursor, Math.round(point.x * 100), true);
        view.setInt32(pointCursor + 4, Math.round(point.y * 100), true);
        view.setUint16(pointCursor + 8, pressure1000(point.pressure), true);
        view.setUint16(pointCursor + 10, clampUint16(point.timestamp - firstPoint.timestamp), true);
        view.setInt16(pointCursor + 12, Math.round(point.tiltX * 10), true);
        view.setInt16(pointCursor + 14, Math.round(point.tiltY * 10), true);
        pointCursor += 16;
      } else {
        for (const n of [point.x, point.y, point.pressure, point.tiltX, point.tiltY, point.timestamp]) { view.setFloat64(pointCursor, n, true); pointCursor += 8; }
      }
    }
    if (microCount) {
      for (let start = 0; start < stroke.points.length; start += 16) {
        const block = stroke.points.slice(start, start + 16);
        const minX = Math.min(...block.map((point) => point.x)); const minY = Math.min(...block.map((point) => point.y));
        const maxX = Math.max(...block.map((point) => point.x)); const maxY = Math.max(...block.map((point) => point.y));
        for (const value of [minX, minY, maxX, maxY]) { view.setInt16(microCursor, clampInt16(Math.round(value * 8)), true); microCursor += 2; }
      }
    }
  });
  view.setUint32(0, FCHK_MAGIC, true); view.setUint16(4, FCHK_VERSION, true); view.setUint16(6, 0, true);
  view.setInt32(8, cx, true); view.setInt32(12, cy, true); view.setUint32(16, options.shardId ?? 0, true);
  view.setUint32(20, strokes.length, true); view.setUint32(24, strokes.reduce((n, stroke) => n + stroke.points.length, 0), true);
  view.setUint32(28, nodes.length, true);
  view.setBigUint64(32, BigInt(options.lsn ?? 0), true);
  const box = tightBbox(strokes);
  view.setFloat64(56, options.chunkEpochMs ?? Date.now(), true);
  layerHist.forEach((count, index) => { view.setUint32(64 + index * 4, count, true); });
  [box.minX, box.minY, box.maxX, box.maxY].forEach((n, index) => { view.setFloat32(96 + index * 4, n, true); });
  view.setUint32(112, rowOff, true); view.setUint32(116, ptOff, true); view.setUint32(120, hilOff, true); view.setUint32(124, crcOffset, true);
  if (nodes.length) writeTree(view, hilOff, nodes, hilbertOrder.map(({ index }) => index), strokes, cx, cy);
  const hash = hashPayload(bytes.subarray(FCHK_HEADER_BYTES, crcOffset));
  bytes.set(hash, 40);
  view.setUint32(crcOffset, crc32c(bytes.subarray(0, crcOffset)), true);
  return { buffer, header: { version: FCHK_VERSION, flags: 0, cx, cy, shardId: options.shardId ?? 0, rowCount: strokes.length, ptCount: strokes.reduce((n, stroke) => n + stroke.points.length, 0), hilNodeCount: nodes.length, lsn: BigInt(options.lsn ?? 0), hash, chunkEpochMs: options.chunkEpochMs ?? 0, layerHist, tightBbox: box, rowOff, ptOff, hilOff, microOff, paletteOff: 0, extrasOff: extrasPoolOff } };
}

export function decodeFchkChunk(input: ArrayBuffer | Uint8Array): DecodedFchkChunk {
  const buffer = input instanceof Uint8Array ? Uint8Array.from(input).buffer : input;
  const view = new DataView(buffer); const bytes = new Uint8Array(buffer);
  if (buffer.byteLength < FCHK_HEADER_BYTES + 4 || view.getUint32(0, true) !== FCHK_MAGIC) throw new Error('Invalid FCHK magic');
  if (view.getUint16(4, true) !== FCHK_VERSION) throw new Error('Unsupported FCHK version');
  const crcOffset = view.getUint32(124, true);
  if (crcOffset + 4 !== buffer.byteLength || crc32c(bytes.subarray(0, crcOffset)) !== view.getUint32(crcOffset, true)) throw new Error('FCHK CRC32C mismatch');
  const expectedHash = bytes.subarray(40, 56); const actualHash = hashPayload(bytes.subarray(FCHK_HEADER_BYTES, crcOffset));
  if (!expectedHash.every((value, index) => value === actualHash[index])) throw new Error('FCHK BLAKE3 mismatch');
  const rowCount = view.getUint32(20, true); const rowOff = view.getUint32(112, true); const ptOff = view.getUint32(116, true);
  const hilOff = view.getUint32(120, true);
  const header: FchkHeader = { version: 2, flags: view.getUint16(6, true), cx: view.getInt32(8, true), cy: view.getInt32(12, true), shardId: view.getUint32(16, true), rowCount, ptCount: view.getUint32(24, true), hilNodeCount: view.getUint32(28, true), lsn: view.getBigUint64(32, true), hash: Uint8Array.from(expectedHash), chunkEpochMs: view.getFloat64(56, true), layerHist: Array.from({ length: 8 }, (_, index) => view.getUint32(64 + index * 4, true)), tightBbox: { minX: view.getFloat32(96, true), minY: view.getFloat32(100, true), maxX: view.getFloat32(104, true), maxY: view.getFloat32(108, true) }, rowOff, ptOff, hilOff, microOff: 0, paletteOff: 0, extrasOff: 0 };
  const strokes: Stroke[] = [];
  for (let row = 0; row < rowCount; row += 1) {
    const offset = rowOff + row * FCHK_ROW_BYTES; const mode = view.getUint16(offset + 18, true) & 3 as PointMode;
    const pointCount = view.getUint16(offset + 36, true); let pointCursor = view.getUint32(offset + 40, true);
    const firstX = header.cx * FCHK_CHUNK_SIZE + view.getInt16(offset + 24, true) / 8; const firstY = header.cy * FCHK_CHUNK_SIZE + view.getInt16(offset + 26, true) / 8;
    const flags = view.getUint16(offset + 18, true);
    const extrasOffset = view.getUint32(offset + 60, true);
    const extraLength = (flags & (1 << 10)) ? view.getUint32(extrasOffset, true) : 0;
    const extra = extraLength ? JSON.parse(decoder.decode(bytes.subarray(extrasOffset + 4, extrasOffset + 4 + extraLength))) as Partial<Stroke> : {};
    const firstTimestamp = extra.createdAt ?? view.getUint32(offset + 60, true); const points: StrokePoint[] = [];
    for (let index = 0; index < pointCount; index += 1) {
      if (mode === 0) {
        points.push({ x: firstX + view.getInt16(pointCursor, true) / 8, y: firstY + view.getInt16(pointCursor + 2, true) / 8, timestamp: firstTimestamp + view.getUint16(pointCursor + 4, true), pressure: view.getUint16(pointCursor + 6, true) / 1000, tiltX: 0, tiltY: 0 }); pointCursor += 8;
      } else if (mode === 1) {
      points.push({ x: view.getInt32(pointCursor, true) / 100, y: view.getInt32(pointCursor + 4, true) / 100, pressure: view.getUint16(pointCursor + 8, true) / 1000, timestamp: firstTimestamp + view.getUint16(pointCursor + 10, true), tiltX: view.getInt16(pointCursor + 12, true) / 10, tiltY: view.getInt16(pointCursor + 14, true) / 10 }); pointCursor += 16;
      } else {
        points.push({ x: view.getFloat64(pointCursor, true), y: view.getFloat64(pointCursor + 8, true), pressure: view.getFloat64(pointCursor + 16, true), tiltX: view.getFloat64(pointCursor + 24, true), tiltY: view.getFloat64(pointCursor + 32, true), timestamp: view.getFloat64(pointCursor + 40, true) }); pointCursor += 48;
      }
    }
    const color = rgbaToColor(view.getUint32(offset + 20, true));
    const rowFlags = view.getUint16(offset + 18, true);
    const id = (rowFlags & (1 << 5)) !== 0
      ? decoder.decode(bytes.subarray(view.getUint32(offset, true) + 4, view.getUint32(offset, true) + 4 + view.getUint32(view.getUint32(offset, true), true)))
      : bytesToUuid(bytes.subarray(offset, offset + 16));
    const cellX = header.cx * FCHK_CHUNK_SIZE; const cellY = header.cy * FCHK_CHUNK_SIZE;
    strokes.push({ id, targetId: extra.targetId ?? 'board:fchk', layerId: extra.layerId ?? String(view.getUint8(offset + 16)), brush: extra.brush ?? { id: 'fchk', name: 'FCHK', kind: 'gel', color, size: 1, opacity: 1, smoothing: 0 }, points, bbox: { minX: cellX + view.getInt16(offset + 28, true) / 8, minY: cellY + view.getInt16(offset + 30, true) / 8, maxX: cellX + view.getInt16(offset + 32, true) / 8, maxY: cellY + view.getInt16(offset + 34, true) / 8 }, cluster_id: extra.cluster_id ?? null, dirty: extra.dirty ?? ((flags & (1 << 9)) !== 0), createdAt: extra.createdAt ?? firstTimestamp, updatedAt: extra.updatedAt ?? firstTimestamp, ...extra });
  }
  return { buffer, header, strokes };
}

export function hitTestFchkChunk(chunk: DecodedFchkChunk | ArrayBuffer, x: number, y: number, radius = 0): Stroke[] {
  const decoded = chunk instanceof ArrayBuffer ? decodeFchkChunk(chunk) : chunk;
  const query = { minX: x - radius - 1, minY: y - radius - 1, maxX: x + radius + 1, maxY: y + radius + 1 };
  const candidates = decoded.header.hilNodeCount ? queryChunkRegion(decoded, query).strokes : decoded.strokes;
  const rowsById = new Map<string, number>();
  candidates.forEach((stroke) => { const index = decoded.strokes.indexOf(stroke); if (index >= 0) rowsById.set(stroke.id, index); });
  return candidates.filter((stroke) => {
    const box = stroke.bbox;
    if (x + radius < box.minX || x - radius > box.maxX || y + radius < box.minY || y - radius > box.maxY) return false;
    const rowIndex = rowsById.get(stroke.id);
    if (rowIndex !== undefined && !microBoxesMayHit(decoded, rowIndex, x, y, radius + 1)) return false;
    for (let index = 1; index < stroke.points.length; index += 1) if (segmentDistance(x, y, stroke.points[index - 1], stroke.points[index]) <= radius + stroke.brush.size / 2) return true;
    return stroke.points.length === 1 && Math.hypot(x - stroke.points[0].x, y - stroke.points[0].y) <= radius + 1;
  });
}

function microBoxesMayHit(decoded: DecodedFchkChunk, row: number, x: number, y: number, radius: number): boolean {
  const view = new DataView(decoded.buffer); const rowOffset = decoded.header.rowOff + row * FCHK_ROW_BYTES;
  const count = view.getUint16(rowOffset + 38, true); if (!count) return true;
  const microOffset = view.getUint32(rowOffset + 56, true);
  for (let block = 0; block < count; block += 1) {
    const offset = microOffset + block * 8; const cellX = decoded.header.cx * FCHK_CHUNK_SIZE; const cellY = decoded.header.cy * FCHK_CHUNK_SIZE;
    const box = { minX: cellX + view.getInt16(offset, true) / 8, minY: cellY + view.getInt16(offset + 2, true) / 8, maxX: cellX + view.getInt16(offset + 4, true) / 8, maxY: cellY + view.getInt16(offset + 6, true) / 8 };
    if (x + radius >= box.minX && x - radius <= box.maxX && y + radius >= box.minY && y - radius <= box.maxY) return true;
  }
  return false;
}

export function queryChunkRegion(chunk: DecodedFchkChunk | ArrayBuffer, bbox: BBox): FchkRegionQuery {
  const decoded = chunk instanceof ArrayBuffer ? decodeFchkChunk(chunk) : chunk;
  const { header, buffer } = decoded;
  if (!header.hilNodeCount) return { strokes: decoded.strokes.filter((stroke) => intersects(stroke.bbox, bbox)), rowsVisited: header.rowCount };
  const view = new DataView(buffer); const sortedOffset = header.hilOff + header.hilNodeCount * 16;
  const pending = [header.hilNodeCount - 1]; const candidates: number[] = []; let rowsVisited = 0;
  while (pending.length) {
    const nodeIndex = pending.pop()!; const offset = header.hilOff + nodeIndex * 16;
    const nodeBox = readTreeBox(view, offset, header.cx, header.cy);
    if (!intersects(nodeBox, bbox)) continue;
    const start = view.getUint32(offset + 8, true); const count = view.getUint16(offset + 12, true); const leaf = view.getUint16(offset + 14, true) === 1;
    if (leaf) {
      for (let i = 0; i < count; i += 1) { const row = view.getUint32(sortedOffset + (start + i) * 4, true); rowsVisited += 1; candidates.push(row); }
    } else for (let i = 0; i < count; i += 1) pending.push(start + i);
  }
  return { strokes: candidates.map((row) => decoded.strokes[row]).filter((stroke) => intersects(stroke.bbox, bbox)), rowsVisited };
}

function segmentDistance(x: number, y: number, a: StrokePoint, b: StrokePoint): number { const dx = b.x - a.x; const dy = b.y - a.y; const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)); }
interface PackedNode { bbox: BBox; start: number; count: number; leaf: boolean; }
function buildPackedTree(order: number[], strokes: Stroke[], cx: number, cy: number): PackedNode[] {
  const nodes: PackedNode[] = []; let level: number[] = [];
  for (let start = 0; start < order.length; start += 8) {
    const rows = order.slice(start, start + 8); const bbox = rows.map((row) => strokes[row].bbox).reduce(unionBox);
    level.push(nodes.length); nodes.push({ bbox, start, count: rows.length, leaf: true });
  }
  while (level.length > 1) {
    const parent: number[] = [];
    for (let i = 0; i < level.length; i += 8) {
      const children = level.slice(i, i + 8); const bbox = children.map((index) => nodes[index].bbox).reduce(unionBox);
      parent.push(nodes.length); nodes.push({ bbox, start: children[0], count: children.length, leaf: false });
    }
    level = parent;
  }
  void cx; void cy;
  return nodes;
}
function writeTree(view: DataView, offset: number, nodes: PackedNode[], order: number[], _strokes: Stroke[], cx: number, cy: number): void {
  nodes.forEach((node, index) => {
    const at = offset + index * 16; const cellX = cx * FCHK_CHUNK_SIZE; const cellY = cy * FCHK_CHUNK_SIZE;
    [node.bbox.minX - cellX, node.bbox.minY - cellY, node.bbox.maxX - cellX, node.bbox.maxY - cellY].forEach((value, i) => {
      view.setInt16(at + i * 2, clampInt16(Math.round(value * 8)), true);
    });
    view.setUint32(at + 8, node.start, true); view.setUint16(at + 12, node.count, true); view.setUint16(at + 14, node.leaf ? 1 : 0, true);
  });
  const sortedOffset = offset + nodes.length * 16;
  order.forEach((row, index) => {
    view.setUint32(sortedOffset + index * 4, row, true);
  });
}
function readTreeBox(view: DataView, offset: number, cx: number, cy: number): BBox {
  const x = cx * FCHK_CHUNK_SIZE; const y = cy * FCHK_CHUNK_SIZE;
  return { minX: x + view.getInt16(offset, true) / 8, minY: y + view.getInt16(offset + 2, true) / 8, maxX: x + view.getInt16(offset + 4, true) / 8, maxY: y + view.getInt16(offset + 6, true) / 8 };
}
function hilbert16(x: number, y: number): number {
  let ix = Math.max(0, Math.min(65535, Math.floor(x / FCHK_CHUNK_SIZE * 65535)));
  let iy = Math.max(0, Math.min(65535, Math.floor(y / FCHK_CHUNK_SIZE * 65535)));
  let distance = 0;
  for (let scale = 32768; scale > 0; scale >>= 1) {
    const rx = (ix & scale) ? 1 : 0; const ry = (iy & scale) ? 1 : 0;
    distance += scale * scale * ((3 * rx) ^ ry);
    if (ry === 0) { if (rx === 1) { ix = 65535 - ix; iy = 65535 - iy; } const swap = ix; ix = iy; iy = swap; }
  }
  return distance;
}
function unionBox(a: BBox, b: BBox): BBox { return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }; }
function intersects(a: BBox, b: BBox): boolean { return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY; }
function clampInt16(value: number): number { return Math.max(-32768, Math.min(32767, value)); }
function clampUint16(value: number): number { return Math.max(0, Math.min(65535, Math.round(value))); }
function pressure1000(value: number): number { return clampUint16(Math.round(Math.max(0, Math.min(1, value)) * 1000)); }
function colorToRgba(color: string): number { const value = color.replace('#', ''); const full = value.length === 6 ? `${value}ff` : value.padEnd(8, 'f'); return Number.parseInt(full, 16) >>> 0; }
function rgbaToColor(value: number): string { return `#${value.toString(16).padStart(8, '0').slice(0, 6)}`; }
function hashSeed(value: string): number { let hash = 2166136261; for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return hash >>> 0; }
function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value); }
function uuidToBytes(value: string): Uint8Array { return Uint8Array.from(value.replaceAll('-', '').match(/.{2}/g) ?? [], (pair) => Number.parseInt(pair, 16)); }
function bytesToUuid(value: Uint8Array): string { const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join(''); return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`; }
