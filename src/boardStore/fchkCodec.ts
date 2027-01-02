import { blake3 } from '@noble/hashes/blake3';
import { shouldUseInkEngineV2 } from '../engine/v2';
import type { BBox, Stroke, StrokePoint } from '../types/ink';
import { walCrc32c } from './storageAdapter';

export const FCHK_HEADER_BYTES = 128;
export const FCHK_ROW_BYTES = 64;
export const FCHK_CHUNK_SIZE = 1024;
const FCHK_MAGIC = 0x4643484b;
const FCHK_VERSION = 2;
// Original v2 rows stored a truncated micro pointer and omitted the point time origin.
const EXACT_ROWS = 1;
const MICRO_BLOCK_SIZE = 16;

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
  hashLayers?: boolean;
  preferV2Points?: boolean;
}

export interface EncodedFchkChunk {
  buffer: ArrayBuffer;
  header: FchkHeader;
  layerContentHashes?: ReadonlyMap<string, Uint8Array>;
}
export interface DecodedFchkChunk extends EncodedFchkChunk { strokes: Stroke[]; }
export interface FchkRegionQuery { strokes: Stroke[]; rowsVisited: number; }

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function crc32c(bytes: Uint8Array): number {
  return walCrc32c(bytes);
}

function pointMode(stroke: Stroke, cx: number, cy: number, preferV2Points: boolean): PointMode {
  const first = stroke.points[0];
  if (!first) return 0;
  if (!stroke.points.every((point) => {
    const elapsed = point.timestamp - first.timestamp;
    return Number.isInteger(elapsed) && elapsed >= 0 && elapsed <= 65535
      && Object.is(first.timestamp + elapsed, point.timestamp)
      && point.pressure >= 0 && point.pressure <= 1
      && fitsFixed(point.pressure, 1000, 1000);
  })) return 2;

  const needsCentipixel = stroke.engineVersion === 2
    || stroke.points.some((point) => !Object.is(point.tiltX, 0) || !Object.is(point.tiltY, 0));
  if (needsCentipixel || (preferV2Points && shouldUseInkEngineV2(stroke))) {
    if (stroke.points.every((point) => fitsFixed(point.x, 100, 2147483647)
      && fitsFixed(point.y, 100, 2147483647)
      && fitsFixed(point.tiltX, 10, 32767) && fitsFixed(point.tiltY, 10, 32767))) return 1;
    if (needsCentipixel) return 2;
  }

  const localX = first.x - cx * FCHK_CHUNK_SIZE;
  const localY = first.y - cy * FCHK_CHUNK_SIZE;
  return fitsFixed(localX, 8, 32767) && fitsFixed(localY, 8, 32767)
    && stroke.points.every((point) => fitsFixed(point.x - first.x, 8, 32767)
      && fitsFixed(point.y - first.y, 8, 32767)
      && Object.is(first.x + Math.round((point.x - first.x) * 8) / 8, point.x)
      && Object.is(first.y + Math.round((point.y - first.y) * 8) / 8, point.y)) ? 0 : 2;
}

function fitsFixed(value: number, scale: number, max: number): boolean {
  const fixed = Math.round(value * scale);
  return fixed >= -max - 1 && fixed <= max && Object.is((fixed || 0) / scale, value);
}

function tightBbox(strokes: Stroke[]): BBox {
  if (strokes.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return strokes.reduce((bbox, stroke) => ({ minX: Math.min(bbox.minX, stroke.bbox.minX), minY: Math.min(bbox.minY, stroke.bbox.minY), maxX: Math.max(bbox.maxX, stroke.bbox.maxX), maxY: Math.max(bbox.maxY, stroke.bbox.maxY) }), { ...strokes[0].bbox });
}

function hashPayload(bytes: Uint8Array): Uint8Array { return blake3(bytes, { dkLen: 16 }); }

class FchkLayerHasher {
  private readonly hashers = new Map<string, ReturnType<typeof blake3.create>>();
  private readonly cell = new DataView(new ArrayBuffer(8));
  private readonly lengths = new DataView(new ArrayBuffer(12));

  constructor(cx: number, cy: number) {
    this.cell.setInt32(0, cx, true);
    this.cell.setInt32(4, cy, true);
  }

  add(layerId: string, strokeId: string, extra: Uint8Array, rowContent: Uint8Array, points: Uint8Array): void {
    let hasher = this.hashers.get(layerId);
    if (!hasher) {
      hasher = blake3.create({ dkLen: 16 }).update(new Uint8Array(this.cell.buffer));
      this.hashers.set(layerId, hasher);
    }
    // Hash row content independently of layer slots and offsets in the chunk container.
    const id = encoder.encode(strokeId);
    this.lengths.setUint32(0, id.length, true);
    this.lengths.setUint32(4, extra.length, true);
    this.lengths.setUint32(8, points.length, true);
    hasher.update(new Uint8Array(this.lengths.buffer)).update(id).update(extra).update(rowContent).update(points);
  }

  finish(): ReadonlyMap<string, Uint8Array> {
    return new Map([...this.hashers].map(([layer, hasher]) => [layer, hasher.digest()]));
  }
}

export function encodeFchkChunk(strokes: Stroke[], options: EncodeFchkOptions = {}): EncodedFchkChunk {
  const first = strokes.find((stroke) => stroke.points.length > 0)?.points[0];
  const cx = options.cx ?? Math.floor((first?.x ?? 0) / FCHK_CHUNK_SIZE);
  const cy = options.cy ?? Math.floor((first?.y ?? 0) / FCHK_CHUNK_SIZE);
  if ([cx, cy].some((cell) => !Number.isInteger(cell) || cell < -2147483648 || cell > 2147483647)) {
    throw new RangeError('FCHK chunk coordinates must fit signed 32-bit integers');
  }
  const chunkEpochMs = options.chunkEpochMs ?? Date.now();
  const modes = strokes.map((stroke) => pointMode(stroke, cx, cy, options.preferV2Points ?? false));
  const rowOff = FCHK_HEADER_BYTES;
  const ptOff = rowOff + strokes.length * FCHK_ROW_BYTES;
  const microOff = ptOff + strokes.reduce((size, stroke, index) => size + stroke.points.length * (modes[index] === 0 ? 8 : modes[index] === 1 ? 16 : 48), 0);
  const microBytes = strokes.reduce((size, stroke) => size + (stroke.points.length > MICRO_BLOCK_SIZE ? Math.ceil(stroke.points.length / MICRO_BLOCK_SIZE) * 8 : 0), 0);
  const idPoolOff = microOff + microBytes;
  const idPoolBytes = strokes.reduce((size, stroke) => size + (isUuid(stroke.id) ? 0 : 4 + encoder.encode(stroke.id).byteLength), 0);
  const extrasPoolOff = idPoolOff + idPoolBytes;
  const cellX = cx * FCHK_CHUNK_SIZE;
  const cellY = cy * FCHK_CHUNK_SIZE;
  const extras = strokes.map(({ id: _id, points, ...metadata }) => {
    const { bbox, ...rest } = metadata;
    const exactRowBox = fitsFixed(bbox.minX - cellX, 8, 32767) && fitsFixed(bbox.maxX - cellX, 8, 32767)
      && fitsFixed(bbox.minY - cellY, 8, 32767) && fitsFixed(bbox.maxY - cellY, 8, 32767);
    const timeOrigin = points[0]?.timestamp;
    return encoder.encode(JSON.stringify({
      ...rest,
      bbox: exactRowBox ? undefined : bbox,
      firstTimestamp: timeOrigin === metadata.createdAt ? undefined : timeOrigin,
    }));
  });
  const hilOff = extrasPoolOff + extras.reduce((size, value) => size + 4 + value.byteLength, 0);
  const order = strokes.length >= 64 ? strokes.map(({ bbox }, index) => ({
    index,
    code: hilbert16((bbox.minX + bbox.maxX) / 2 - cellX, (bbox.minY + bbox.maxY) / 2 - cellY),
  })).sort((a, b) => a.code - b.code || a.index - b.index).map(({ index }) => index) : [];
  const nodes = order.length ? buildPackedTree(order, strokes) : [];
  const crcOffset = hilOff + nodes.length * 16 + (nodes.length ? strokes.length * 4 : 0);
  const buffer = new ArrayBuffer(crcOffset + 4);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const layerHist = Array(8).fill(0) as number[];
  const layerSlots = new Map([...new Set(strokes.map((stroke) => stroke.layerId).sort())].map((layerId, index) => [layerId, Math.min(index, 7)]));
  const layerHasher = options.hashLayers ? new FchkLayerHasher(cx, cy) : undefined;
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
    const hexId = isUuid(stroke.id);
    if (hexId) {
      bytes.set(uuidToBytes(stroke.id), rowByte);
    } else {
      view.setUint32(rowByte, idCursor, true);
      const id = encoder.encode(stroke.id);
      view.setUint32(idCursor, id.byteLength, true);
      bytes.set(id, idCursor + 4);
      idCursor += 4 + id.byteLength;
    }
    view.setUint8(rowByte + 16, layerIdx);
    view.setUint8(rowByte + 17, 0);
    let flags = mode | (hexId ? 0 : (1 << 5)) | (1 << 10);
    if (stroke.dirty) flags |= 1 << 9;
    view.setUint16(rowByte + 18, flags, true);
    view.setUint32(rowByte + 20, colorToRgba(stroke.brush.color), true);
    view.setInt16(rowByte + 24, clampInt16(originX), true);
    view.setInt16(rowByte + 26, clampInt16(originY), true);
    writeLocalBox(view, rowByte + 28, stroke.bbox, cellX, cellY);
    view.setUint16(rowByte + 36, stroke.points.length & 0xffff, true);
    const microCount = stroke.points.length > MICRO_BLOCK_SIZE ? Math.ceil(stroke.points.length / MICRO_BLOCK_SIZE) : 0;
    view.setUint16(rowByte + 38, microCount, true);
    view.setUint32(rowByte + 40, pointCursor, true);
    view.setUint32(rowByte + 44, microCount ? microCursor : 0, true);
    view.setUint32(rowByte + 48, stroke.points.length, true);
    view.setUint32(rowByte + 52, hashSeed(stroke.id), true);
    const extra = extras[row];
    view.setUint32(rowByte + 60, extrasCursor, true);
    view.setUint32(extrasCursor, extra.byteLength, true); bytes.set(extra, extrasCursor + 4); extrasCursor += 4 + extra.byteLength;
    // Keep the original v2 packed field readable. New readers use the full pointer above.
    view.setUint16(rowByte + 56, microCount ? microCursor & 0xffff : 0, true);
    view.setUint16(rowByte + 58, microCount, true);
    const pointStart = pointCursor;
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
    layerHasher?.add(stroke.layerId, stroke.id, extra, bytes.subarray(rowByte + 18, rowByte + 36), bytes.subarray(pointStart, pointCursor));
    if (microCount) {
      for (let start = 0; start < stroke.points.length; start += MICRO_BLOCK_SIZE) {
        // Include the preceding point so the bridge between two blocks can be pruned safely.
        const block = stroke.points.slice(Math.max(0, start - 1), start + MICRO_BLOCK_SIZE);
        const xs = block.map((point) => point.x);
        const ys = block.map((point) => point.y);
        writeLocalBox(view, microCursor, {
          minX: Math.min(...xs), minY: Math.min(...ys),
          maxX: Math.max(...xs), maxY: Math.max(...ys),
        }, cellX, cellY);
        microCursor += 8;
      }
    }
  });
  view.setUint32(0, FCHK_MAGIC, true); view.setUint16(4, FCHK_VERSION, true); view.setUint16(6, EXACT_ROWS, true);
  view.setInt32(8, cx, true); view.setInt32(12, cy, true); view.setUint32(16, options.shardId ?? 0, true);
  view.setUint32(20, strokes.length, true); view.setUint32(24, strokes.reduce((n, stroke) => n + stroke.points.length, 0), true);
  view.setUint32(28, nodes.length, true);
  view.setBigUint64(32, BigInt(options.lsn ?? 0), true);
  const box = tightBbox(strokes);
  view.setFloat64(56, chunkEpochMs, true);
  layerHist.forEach((count, index) => { view.setUint32(64 + index * 4, count, true); });
  [box.minX, box.minY, box.maxX, box.maxY].forEach((n, index) => { view.setFloat32(96 + index * 4, n, true); });
  view.setUint32(112, rowOff, true); view.setUint32(116, ptOff, true); view.setUint32(120, hilOff, true); view.setUint32(124, crcOffset, true);
  if (nodes.length) writeTree(view, hilOff, nodes, order, cx, cy);
  const hash = hashPayload(bytes.subarray(FCHK_HEADER_BYTES, crcOffset));
  bytes.set(hash, 40);
  view.setUint32(crcOffset, crc32c(bytes.subarray(0, crcOffset)), true);
  const layerContentHashes = layerHasher?.finish();
  return { buffer, ...(layerContentHashes && { layerContentHashes }), header: { version: FCHK_VERSION, flags: EXACT_ROWS, cx, cy, shardId: options.shardId ?? 0, rowCount: strokes.length, ptCount: strokes.reduce((n, stroke) => n + stroke.points.length, 0), hilNodeCount: nodes.length, lsn: BigInt(options.lsn ?? 0), hash, chunkEpochMs, layerHist, tightBbox: box, rowOff, ptOff, hilOff, microOff, paletteOff: 0, extrasOff: extrasPoolOff } };
}

export function openFchkChunk(input: ArrayBuffer | Uint8Array): EncodedFchkChunk {
  const buffer = input instanceof Uint8Array ? Uint8Array.from(input).buffer : input;
  if (buffer.byteLength < FCHK_HEADER_BYTES + 4) throw new Error('FCHK chunk too short');
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== FCHK_MAGIC || view.getUint16(4, true) !== FCHK_VERSION) {
    throw new Error('Invalid FCHK header');
  }
  const bytes = new Uint8Array(buffer);
  const crcOffset = view.getUint32(124, true);
  if (crcOffset + 4 !== buffer.byteLength || crc32c(bytes.subarray(0, crcOffset)) !== view.getUint32(crcOffset, true)) {
    throw new Error('FCHK CRC32C mismatch');
  }
  const rowCount = view.getUint32(20, true);
  const hilNodeCount = view.getUint32(28, true);
  const rowOff = view.getUint32(112, true);
  const ptOff = view.getUint32(116, true);
  const hilOff = view.getUint32(120, true);
  const treeBytes = hilNodeCount ? hilNodeCount * 16 + rowCount * 4 : 0;
  if (rowOff !== FCHK_HEADER_BYTES || ptOff !== rowOff + rowCount * FCHK_ROW_BYTES
    || ptOff > hilOff || hilOff + treeBytes !== crcOffset) throw new Error('Invalid FCHK table offsets');

  const expectedHash = bytes.subarray(40, 56);
  const actualHash = hashPayload(bytes.subarray(FCHK_HEADER_BYTES, crcOffset));
  if (!expectedHash.every((value, index) => value === actualHash[index])) {
    throw new Error('FCHK BLAKE3 mismatch');
  }

  return {
    buffer,
    header: {
      version: FCHK_VERSION,
      flags: view.getUint16(6, true),
      cx: view.getInt32(8, true),
      cy: view.getInt32(12, true),
      shardId: view.getUint32(16, true),
      rowCount,
      ptCount: view.getUint32(24, true),
      hilNodeCount,
      lsn: view.getBigUint64(32, true),
      hash: Uint8Array.from(expectedHash),
      chunkEpochMs: view.getFloat64(56, true),
      layerHist: Array.from({ length: 8 }, (_, index) => view.getUint32(64 + index * 4, true)),
      tightBbox: {
        minX: view.getFloat32(96, true), minY: view.getFloat32(100, true),
        maxX: view.getFloat32(104, true), maxY: view.getFloat32(108, true),
      },
      rowOff, ptOff, hilOff,
      microOff: 0, paletteOff: 0, extrasOff: 0,
    },
  };
}

interface FchkRow {
  readonly stroke: Omit<Stroke, 'points'>;
  readonly mode: PointMode;
  readonly pointOffset: number;
  readonly pointCount: number;
  readonly microOffset: number;
  readonly originX: number;
  readonly originY: number;
  readonly firstTimestamp: number;
}

export function readFchkRow(chunk: EncodedFchkChunk, row: number): FchkRow {
  const { header, buffer } = chunk;
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const offset = header.rowOff + row * FCHK_ROW_BYTES;
  const flags = view.getUint16(offset + 18, true);
  const extrasOffset = view.getUint32(offset + 60, true);
  const extraLength = flags & (1 << 10) ? view.getUint32(extrasOffset, true) : 0;
  const { firstTimestamp: timeOrigin, ...metadata } = extraLength
    ? JSON.parse(decoder.decode(bytes.subarray(extrasOffset + 4, extrasOffset + 4 + extraLength))) as Partial<Stroke> & { firstTimestamp?: number }
    : {};
  const firstTimestamp = timeOrigin ?? metadata.createdAt ?? extrasOffset;
  const idOffset = view.getUint32(offset, true);
  const id = flags & (1 << 5)
    ? decoder.decode(bytes.subarray(idOffset + 4, idOffset + 4 + view.getUint32(idOffset, true)))
    : bytesToUuid(bytes.subarray(offset, offset + 16));
  const exact = (header.flags & EXACT_ROWS) !== 0;
  const brush: Stroke['brush'] = metadata.brush ?? {
    id: 'fchk', name: 'FCHK', kind: 'gel', color: rgbaToColor(view.getUint32(offset + 20, true)),
    size: 1, opacity: 1, smoothing: 0,
  };

  const decoded: FchkRow = {
    stroke: {
      targetId: 'board:fchk',
      layerId: String(view.getUint8(offset + 16)),
      cluster_id: null,
      dirty: (flags & (1 << 9)) !== 0,
      createdAt: firstTimestamp,
      updatedAt: firstTimestamp,
      ...metadata,
      id,
      brush,
      bbox: metadata.bbox ?? readLocalBox(view, offset + 28, header, false),
    },
    mode: (flags & 3) as PointMode,
    pointOffset: view.getUint32(offset + 40, true),
    pointCount: exact ? view.getUint32(offset + 48, true) : view.getUint16(offset + 36, true),
    microOffset: exact ? view.getUint32(offset + 44, true) : 0,
    originX: header.cx * FCHK_CHUNK_SIZE + view.getInt16(offset + 24, true) / 8,
    originY: header.cy * FCHK_CHUNK_SIZE + view.getInt16(offset + 26, true) / 8,
    firstTimestamp,
  };
  if (!exact && !metadata.bbox && decoded.pointCount) {
    const bboxOffset = offset + 28;
    const saturated = [0, 2, 4, 6].map((at) => {
      const value = view.getInt16(bboxOffset + at, true);
      return value === -32768 || value === 32767;
    });
    if (saturated.some(Boolean)) {
      // Original v2 rows clamped bounds without storing the exact fallback.
      const points = decodePoints(view, decoded);
      const padding = Math.max(0, brush.size / 2);
      let { x: minX, y: minY } = points[0];
      let maxX = minX;
      let maxY = minY;
      for (const { x, y } of points) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      const { bbox } = decoded.stroke;
      if (saturated[0]) bbox.minX = minX - padding;
      if (saturated[1]) bbox.minY = minY - padding;
      if (saturated[2]) bbox.maxX = maxX + padding;
      if (saturated[3]) bbox.maxY = maxY + padding;
    }
  }
  return decoded;
}

function decodePoints(view: DataView, row: FchkRow, start = 0, end = row.pointCount): StrokePoint[] {
  const { mode, firstTimestamp, originX, originY } = row;
  const stride = mode === 0 ? 8 : mode === 1 ? 16 : 48;
  const points = new Array<StrokePoint>(end - start);
  let cursor = row.pointOffset + start * stride;
  for (let index = 0; index < points.length; index++, cursor += stride) {
    if (mode === 0) {
      points[index] = {
        x: originX + view.getInt16(cursor, true) / 8,
        y: originY + view.getInt16(cursor + 2, true) / 8,
        timestamp: firstTimestamp + view.getUint16(cursor + 4, true),
        pressure: view.getUint16(cursor + 6, true) / 1000,
        tiltX: 0, tiltY: 0,
      };
    } else if (mode === 1) {
      points[index] = {
        x: view.getInt32(cursor, true) / 100,
        y: view.getInt32(cursor + 4, true) / 100,
        pressure: view.getUint16(cursor + 8, true) / 1000,
        timestamp: firstTimestamp + view.getUint16(cursor + 10, true),
        tiltX: view.getInt16(cursor + 12, true) / 10,
        tiltY: view.getInt16(cursor + 14, true) / 10,
      };
    } else {
      points[index] = {
        x: view.getFloat64(cursor, true),
        y: view.getFloat64(cursor + 8, true),
        pressure: view.getFloat64(cursor + 16, true),
        tiltX: view.getFloat64(cursor + 24, true),
        tiltY: view.getFloat64(cursor + 32, true),
        timestamp: view.getFloat64(cursor + 40, true),
      };
    }
  }
  return points;
}

export function decodeFchkRow(chunk: EncodedFchkChunk, index: number, row = readFchkRow(chunk, index)): Stroke {
  return { ...row.stroke, points: decodePoints(new DataView(chunk.buffer), row) };
}

export function getFchkLayerContentHashes({ header, buffer }: EncodedFchkChunk): ReadonlyMap<string, Uint8Array> {
  const chunk = { header, buffer };
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const hasher = new FchkLayerHasher(header.cx, header.cy);
  for (let row = 0; row < header.rowCount; row++) {
    const { stroke, pointOffset, pointCount, mode } = readFchkRow(chunk, row);
    const offset = header.rowOff + row * FCHK_ROW_BYTES;
    const extrasOffset = view.getUint32(offset + 60, true);
    const extrasStart = extrasOffset + 4;
    const extraLength = view.getUint16(offset + 18, true) & (1 << 10) ? view.getUint32(extrasOffset, true) : 0;
    const pointEnd = pointOffset + pointCount * (mode === 0 ? 8 : mode === 1 ? 16 : 48);
    hasher.add(stroke.layerId, stroke.id, bytes.subarray(extrasStart, extrasStart + extraLength),
      bytes.subarray(offset + 18, offset + 36), bytes.subarray(pointOffset, pointEnd));
  }
  return hasher.finish();
}

export function decodeFchkChunk(input: ArrayBuffer | Uint8Array): DecodedFchkChunk {
  const chunk = openFchkChunk(input);
  const strokes = Array.from({ length: chunk.header.rowCount }, (_, row) => decodeFchkRow(chunk, row));
  return { ...chunk, strokes };
}

/** Decodes only blocks that reach the query, including each block's leading bridge. */
export function someFchkPointBlock(
  chunk: EncodedFchkChunk, row: FchkRow, bbox: BBox, test: (points: StrokePoint[]) => boolean,
): boolean {
  if (!row.pointCount) return false;
  const view = new DataView(chunk.buffer);
  if (!row.microOffset) return test(decodePoints(view, row));
  for (let start = 0; start < row.pointCount; start += MICRO_BLOCK_SIZE) {
    const offset = row.microOffset + start / MICRO_BLOCK_SIZE * 8;
    if (!intersects(readLocalBox(view, offset, chunk.header, true), bbox)) continue;
    if (test(decodePoints(view, row, Math.max(0, start - 1), Math.min(row.pointCount, start + MICRO_BLOCK_SIZE)))) return true;
  }
  return false;
}

export function hitTestFchkChunk(input: EncodedFchkChunk | ArrayBuffer, x: number, y: number, radius = 0): Stroke[] {
  const chunk = input instanceof ArrayBuffer ? openFchkChunk(input) : input;
  const bbox = { minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius };
  const hits: Stroke[] = [];
  for (const index of queryFchkRows(chunk, bbox).rows) {
    const row = readFchkRow(chunk, index);
    if (!intersects(row.stroke.bbox, bbox)) continue;
    const reach = radius + row.stroke.brush.size / 2;
    const pointBox = { minX: x - reach, minY: y - reach, maxX: x + reach, maxY: y + reach };
    if (someFchkPointBlock(chunk, row, pointBox, (points) => {
      if (points.length === 1) return Math.hypot(x - points[0].x, y - points[0].y) <= reach;
      for (let index = 1; index < points.length; index++) {
        if (segmentDistance(x, y, points[index - 1], points[index]) <= reach) return true;
      }
      return false;
    })) hits.push(decodeFchkRow(chunk, index, row));
  }
  return hits;
}

/** Returns only fixed-table row handles. Callers can reject a row without decoding samples. */
export function queryFchkRows(chunk: EncodedFchkChunk, bbox: BBox): { rows: number[]; rowsVisited: number } {
  const { header, buffer } = chunk;
  const view = new DataView(buffer);
  const rows: number[] = [];
  let rowsVisited = 0;
  const visitRow = (row: number) => {
    rowsVisited++;
    const offset = header.rowOff + row * FCHK_ROW_BYTES + 28;
    if (intersects(readLocalBox(view, offset, header, true), bbox)) rows.push(row);
  };

  if (!header.hilNodeCount) {
    for (let row = 0; row < header.rowCount; row++) visitRow(row);
    return { rows, rowsVisited };
  }

  const sortedOffset = header.hilOff + header.hilNodeCount * 16;
  const pending = [header.hilNodeCount - 1];
  while (pending.length) {
    const offset = header.hilOff + pending.pop()! * 16;
    if (!intersects(readLocalBox(view, offset, header, true), bbox)) continue;
    const start = view.getUint32(offset + 8, true);
    const count = view.getUint16(offset + 12, true);
    const leaf = view.getUint16(offset + 14, true) === 1;
    if (leaf) {
      for (let index = 0; index < count; index++) visitRow(view.getUint32(sortedOffset + (start + index) * 4, true));
    } else {
      for (let index = 0; index < count; index++) pending.push(start + index);
    }
  }
  return { rows, rowsVisited };
}

export function queryChunkRegion(input: EncodedFchkChunk | ArrayBuffer, bbox: BBox): FchkRegionQuery {
  const chunk = input instanceof ArrayBuffer ? openFchkChunk(input) : input;
  const { rows, rowsVisited } = queryFchkRows(chunk, bbox);
  const strokes: Stroke[] = [];
  for (const index of rows) {
    const row = readFchkRow(chunk, index);
    if (intersects(row.stroke.bbox, bbox)) strokes.push(decodeFchkRow(chunk, index, row));
  }
  return { strokes, rowsVisited };
}

function segmentDistance(x: number, y: number, a: StrokePoint, b: StrokePoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
}

interface PackedNode { bbox: BBox; start: number; count: number; leaf: boolean; }
function buildPackedTree(order: number[], strokes: Stroke[]): PackedNode[] {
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
  return nodes;
}
function writeTree(view: DataView, offset: number, nodes: PackedNode[], order: number[], cx: number, cy: number): void {
  nodes.forEach((node, index) => {
    const at = offset + index * 16;
    writeLocalBox(view, at, node.bbox, cx * FCHK_CHUNK_SIZE, cy * FCHK_CHUNK_SIZE);
    view.setUint32(at + 8, node.start, true); view.setUint16(at + 12, node.count, true); view.setUint16(at + 14, node.leaf ? 1 : 0, true);
  });
  const sortedOffset = offset + nodes.length * 16;
  order.forEach((row, index) => {
    view.setUint32(sortedOffset + index * 4, row, true);
  });
}
function writeLocalBox(view: DataView, offset: number, bbox: BBox, x: number, y: number): void {
  view.setInt16(offset, clampInt16(Math.floor((bbox.minX - x) * 8)), true);
  view.setInt16(offset + 2, clampInt16(Math.floor((bbox.minY - y) * 8)), true);
  view.setInt16(offset + 4, clampInt16(Math.ceil((bbox.maxX - x) * 8)), true);
  view.setInt16(offset + 6, clampInt16(Math.ceil((bbox.maxY - y) * 8)), true);
}

function readLocalBox(view: DataView, offset: number, header: FchkHeader, conservative: boolean): BBox {
  const x = header.cx * FCHK_CHUNK_SIZE;
  const y = header.cy * FCHK_CHUNK_SIZE;
  const minX = view.getInt16(offset, true);
  const minY = view.getInt16(offset + 2, true);
  const maxX = view.getInt16(offset + 4, true);
  const maxY = view.getInt16(offset + 6, true);
  // A saturated bound is open-ended. Older v2 bounds were rounded to nearest.
  const pad = conservative && !(header.flags & EXACT_ROWS) ? 1 / 16 : 0;
  return {
    minX: conservative && minX === -32768 ? -Infinity : x + minX / 8 - pad,
    minY: conservative && minY === -32768 ? -Infinity : y + minY / 8 - pad,
    maxX: conservative && maxX === 32767 ? Infinity : x + maxX / 8 + pad,
    maxY: conservative && maxY === 32767 ? Infinity : y + maxY / 8 + pad,
  };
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
function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value); }
function uuidToBytes(value: string): Uint8Array { return Uint8Array.from(value.replaceAll('-', '').match(/.{2}/g) ?? [], (pair) => Number.parseInt(pair, 16)); }
function bytesToUuid(value: Uint8Array): string { const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join(''); return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`; }
