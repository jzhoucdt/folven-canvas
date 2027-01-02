import type { Stroke } from '../types/ink';
import { type EncodedFchkChunk, type EncodeFchkOptions, encodeFchkChunk, openFchkChunk } from './fchkCodec';

const TOMBSTONE_MAGIC = 0x46435453;
const HEADER_BYTES = 12;

export interface ChunkTombstone {
  stroke: Stroke;
  deletedAt: number;
}

export interface ChunkSnapshot {
  live: EncodedFchkChunk;
  tombstones?: { chunk: EncodedFchkChunk; deletedAt: Float64Array };
}

/**
 * Live-only chunks keep their standard FCHK representation. A deleted row stays
 * in a separate FCHK section until purged, so it never enters the live R-tree.
 */
export function writeChunkSnapshot(live: Stroke[], tombstones: ChunkTombstone[], options: EncodeFchkOptions) {
  const liveChunk = encodeFchkChunk(live, options);
  if (tombstones.length === 0) return { snapshot: { live: liveChunk }, bytes: new Uint8Array(liveChunk.buffer) };

  const deadChunk = encodeFchkChunk(tombstones.map(({ stroke }) => stroke), { ...options, hashLayers: false });
  const deletedAt = Float64Array.from(tombstones, (row) => row.deletedAt);
  const bytes = new Uint8Array(HEADER_BYTES + liveChunk.buffer.byteLength + deadChunk.buffer.byteLength + deletedAt.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, TOMBSTONE_MAGIC, true);
  view.setUint32(4, liveChunk.buffer.byteLength, true);
  view.setUint32(8, deadChunk.buffer.byteLength, true);
  bytes.set(new Uint8Array(liveChunk.buffer), HEADER_BYTES);
  bytes.set(new Uint8Array(deadChunk.buffer), HEADER_BYTES + liveChunk.buffer.byteLength);
  const metadataOffset = HEADER_BYTES + liveChunk.buffer.byteLength + deadChunk.buffer.byteLength;
  deletedAt.forEach((time, index) => { view.setFloat64(metadataOffset + index * 8, time, true); });
  return { snapshot: { live: liveChunk, tombstones: { chunk: deadChunk, deletedAt } }, bytes };
}

export function readChunkSnapshot(bytes: Uint8Array): ChunkSnapshot {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < HEADER_BYTES || view.getUint32(0, true) !== TOMBSTONE_MAGIC) {
    return { live: openFchkChunk(bytes) };
  }
  const deadOffset = HEADER_BYTES + view.getUint32(4, true);
  const metadataOffset = deadOffset + view.getUint32(8, true);
  if (metadataOffset > bytes.byteLength) throw new Error('Invalid chunk snapshot length');
  const live = openFchkChunk(bytes.subarray(HEADER_BYTES, deadOffset));
  const chunk = openFchkChunk(bytes.subarray(deadOffset, metadataOffset));
  if (metadataOffset + chunk.header.rowCount * 8 !== bytes.byteLength) throw new Error('Invalid chunk tombstones');
  const deletedAt = Float64Array.from({ length: chunk.header.rowCount }, (_, index) => view.getFloat64(metadataOffset + index * 8, true));
  return { live, tombstones: { chunk, deletedAt } };
}
