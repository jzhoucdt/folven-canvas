import { Deflate } from 'pako';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TYPE_IHDR = new Uint8Array([0x49, 0x48, 0x44, 0x52]);
const TYPE_PHYS = new Uint8Array([0x70, 0x48, 0x59, 0x73]);
const TYPE_IDAT = new Uint8Array([0x49, 0x44, 0x41, 0x54]);
const TYPE_IEND = new Uint8Array([0x49, 0x45, 0x4e, 0x44]);

const IDAT_TARGET_BYTES = 256 * 1024;
const SCANLINE_BATCH_TARGET_BYTES = 512 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, bytes: Uint8Array): number {
  let value = crc >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    value = CRC_TABLE[(value ^ bytes[i]) & 0xff] ^ (value >>> 8);
  }
  return value >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: Uint8Array, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const chunk = new Uint8Array(12 + payload.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, payload.length);
  chunk.set(type, 4);
  if (payload.length > 0) chunk.set(payload, 8);
  const crc = (crc32Update(crc32Update(0xffffffff, type), payload) ^ 0xffffffff) >>> 0;
  view.setUint32(8 + payload.length, crc);
  return chunk;
}

export function makePhysChunk(dpi: number): Uint8Array<ArrayBuffer> {
  const ppm = Math.max(1, Math.round(dpi / 0.0254));
  const payload = new Uint8Array(9);
  const view = new DataView(payload.buffer);
  view.setUint32(0, ppm);
  view.setUint32(4, ppm);
  payload[8] = 1; // unit: meter
  return makePngChunk(TYPE_PHYS, payload);
}

/** Replace or insert PNG pHYs resolution metadata because canvas encoders default to 96 DPI. */
export async function setPngResolution(blob: Blob, dpi: number): Promise<Blob> {
  if (!Number.isFinite(dpi) || dpi <= 0) return blob;
  const raw = new Uint8Array(await blob.arrayBuffer());
  if (raw.length < 20) return blob;
  const input = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const phys = makePhysChunk(dpi);
  const parts: BlobPart[] = [raw.subarray(0, 8)];
  for (let offset = 8; offset + 12 <= raw.length;) {
    const length = input.getUint32(offset) + 12;
    if (offset + length > raw.length) break;
    const type = input.getUint32(offset + 4);
    if (type !== 0x70485973) parts.push(raw.subarray(offset, offset + length)); // skip existing pHYs
    if (type === 0x49484452) parts.push(phys); // insert right after IHDR
    offset += length;
  }
  return new Blob(parts, { type: 'image/png' });
}

export interface StreamingPngOptions {
  dpi?: number;
  level?: number;
}

/**
 * Lossless streaming RGBA PNG encoder backed by incremental pako.Deflate.
 * Accepts row strips sequentially so very large images never need a full-size RGBA buffer in memory.
 */
export class StreamingPngEncoder {
  readonly width: number;
  readonly height: number;
  private readonly parts: BlobPart[] = [];
  private readonly deflator: Deflate;
  private pendingIdat: Uint8Array[] = [];
  private pendingIdatBytes = 0;
  private rowsWritten = 0;
  private finished = false;
  private batchBuffer: Uint8Array | null = null;

  constructor(width: number, height: number, options: StreamingPngOptions = {}) {
    if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
      throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`);
    }
    this.width = width;
    this.height = height;

    this.parts.push(PNG_SIGNATURE);

    const ihdr = new Uint8Array(13);
    const view = new DataView(ihdr.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    ihdr[8] = 8; // bit depth: 8
    ihdr[9] = 6; // color type: RGBA
    ihdr[10] = 0; // compression: deflate
    ihdr[11] = 0; // filter: adaptive
    ihdr[12] = 0; // interlace: none
    this.parts.push(makePngChunk(TYPE_IHDR, ihdr));

    if (options.dpi !== undefined && Number.isFinite(options.dpi) && options.dpi > 0) {
      this.parts.push(makePhysChunk(options.dpi));
    }

    this.deflator = new Deflate({ level: options.level ?? 6 });
    this.deflator.onData = (chunk: Uint8Array) => {
      if (chunk.length === 0) return;
      // Copy chunk because pako may reuse internal output buffers across pushes.
      const copy = new Uint8Array(chunk.length);
      copy.set(chunk);
      this.pendingIdat.push(copy);
      this.pendingIdatBytes += copy.length;
      if (this.pendingIdatBytes >= IDAT_TARGET_BYTES) {
        this.flushIdat();
      }
    };
  }

  private flushIdat(): void {
    if (this.pendingIdatBytes === 0) return;
    let payload: Uint8Array;
    if (this.pendingIdat.length === 1) {
      payload = this.pendingIdat[0];
    } else {
      payload = new Uint8Array(this.pendingIdatBytes);
      let offset = 0;
      for (const piece of this.pendingIdat) {
        payload.set(piece, offset);
        offset += piece.length;
      }
    }
    this.parts.push(new Blob([makePngChunk(TYPE_IDAT, payload)]));
    this.pendingIdat = [];
    this.pendingIdatBytes = 0;
  }

  pushRows(rgba: Uint8Array | Uint8ClampedArray, rowCount: number): void {
    if (this.finished) throw new Error('StreamingPngEncoder already finished');
    if (!Number.isInteger(rowCount) || rowCount < 0) {
      throw new RangeError(`Invalid rowCount: ${rowCount}`);
    }
    if (rowCount === 0) return;
    if (this.rowsWritten + rowCount > this.height) {
      throw new RangeError(`PNG row overflow: ${this.rowsWritten + rowCount} > ${this.height}`);
    }
    const rowBytes = this.width * 4;
    const expectedBytes = rowBytes * rowCount;
    if (rgba.length < expectedBytes) {
      throw new RangeError(`RGBA buffer too small: ${rgba.length} < ${expectedBytes}`);
    }

    const scanlineBytes = rowBytes + 1;
    const rowsPerBatch = Math.max(1, Math.min(rowCount, Math.floor(SCANLINE_BATCH_TARGET_BYTES / scanlineBytes)));
    const neededBatchBytes = rowsPerBatch * scanlineBytes;
    if (!this.batchBuffer || this.batchBuffer.length < neededBatchBytes) {
      this.batchBuffer = new Uint8Array(neededBatchBytes);
    }

    let row = 0;
    while (row < rowCount) {
      const count = Math.min(rowsPerBatch, rowCount - row);
      const batch = this.batchBuffer.subarray(0, count * scanlineBytes);
      for (let i = 0; i < count; i++) {
        const dst = i * scanlineBytes;
        const src = (row + i) * rowBytes;
        batch[dst] = 0; // filter type 0 (None)
        batch.set(rgba.subarray(src, src + rowBytes), dst + 1);
      }
      const ok = this.deflator.push(batch, false);
      if (!ok || this.deflator.err !== 0) {
        throw new Error(this.deflator.msg || 'PNG deflate stream failed');
      }
      row += count;
    }

    this.rowsWritten += rowCount;
  }

  finish(): Blob {
    if (this.finished) throw new Error('StreamingPngEncoder already finished');
    if (this.rowsWritten !== this.height) {
      throw new Error(`Incomplete PNG rows: wrote ${this.rowsWritten} of ${this.height}`);
    }
    this.finished = true;
    const ok = this.deflator.push(new Uint8Array(0), true);
    if (!ok || this.deflator.err !== 0) {
      throw new Error(this.deflator.msg || 'PNG deflate finish failed');
    }
    this.flushIdat();
    this.parts.push(makePngChunk(TYPE_IEND, new Uint8Array(0)));
    this.batchBuffer = null;
    return new Blob(this.parts, { type: 'image/png' });
  }
}
