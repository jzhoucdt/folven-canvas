import type { BBox, LayerId } from '../types/ink';

export const OVERSIZED_INDEX_MAX_BYTES = 96 * 1024;
export const OVERSIZED_INDEX_MAX_ENTRIES = 4096;

export interface OversizedEntry {
  bbox: BBox;
  chunkKey: string;
  chunkId: string;
  rid: number;
  zOrder: number;
  strokeId: string;
  layerId: LayerId;
}

interface UnionEntry {
  bbox: BBox;
  chunkKey: string;
  chunkId: string;
  layerId: LayerId;
  union: true;
}

type IndexItem = OversizedEntry | UnionEntry;
const MAGIC = 0x4f564958;
const ENTRY_BYTES = 64;

/** Bounded per-board spatial catalog. Union records request a conservative chunk scan. */
export class OversizedIndex {
  private items: IndexItem[] = [];

  constructor(entries: OversizedEntry[] = []) {
    this.replace(entries);
  }

  get size(): number { return this.items.length; }
  get byteLength(): number { return estimatedBytes(this.items); }

  replace(entries: OversizedEntry[]): void {
    const unique = new Map(entries.map((entry) => [entry.strokeId, { ...entry, bbox: { ...entry.bbox } }]));
    const values = [...unique.values()];
    if (values.length <= Math.floor((OVERSIZED_INDEX_MAX_BYTES - 8) / ENTRY_BYTES)) {
      this.items = values;
      return;
    }
    const groups = new Map<string, OversizedEntry[]>();
    for (const entry of values) {
      const key = `${entry.chunkKey}\u0000${entry.layerId}`;
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
    }
    this.items = [...groups.values()].map((group) => ({
      bbox: group.reduce((bbox, entry) => unionBbox(bbox, entry.bbox), { ...group[0].bbox }),
      chunkKey: group[0].chunkKey,
      chunkId: group[0].chunkId,
      layerId: group[0].layerId,
      union: true,
    }));
    if (this.items.length > Math.floor((OVERSIZED_INDEX_MAX_BYTES - 8) / ENTRY_BYTES)) {
      const byLayer = new Map<string, IndexItem[]>();
      for (const item of this.items) {
        const group = byLayer.get(item.layerId) ?? [];
        group.push(item);
        byLayer.set(item.layerId, group);
      }
      this.items = [...byLayer.entries()].map(([layerId, group]) => ({
        bbox: group.reduce((bbox, item) => unionBbox(bbox, item.bbox), { ...group[0].bbox }),
        chunkKey: '*', chunkId: '*', layerId, union: true,
      }));
    }
    if (this.items.length > OVERSIZED_INDEX_MAX_ENTRIES || estimatedBytes(this.items) > OVERSIZED_INDEX_MAX_BYTES) {
      const byLayer = new Map<string, IndexItem[]>();
      for (const item of this.items) {
        const group = byLayer.get(item.layerId) ?? [];
        group.push(item);
        byLayer.set(item.layerId, group);
      }
      this.items = [...byLayer.entries()].map(([layerId, group]) => ({
        bbox: group.reduce((bbox, item) => unionBbox(bbox, item.bbox), { ...group[0].bbox }),
        chunkKey: '*', chunkId: '*', layerId, union: true,
      }));
      if (this.items.length > OVERSIZED_INDEX_MAX_ENTRIES || estimatedBytes(this.items) > OVERSIZED_INDEX_MAX_BYTES) {
        const all = this.items;
        this.items = all.length ? [{ bbox: all.reduce((bbox, item) => unionBbox(bbox, item.bbox), { ...all[0].bbox }), chunkKey: '*', chunkId: '*', layerId: '*', union: true }] : [];
      }
    }
  }

  upsert(entry: OversizedEntry): void {
    const entries = this.entries().filter((item): item is OversizedEntry => !('union' in item) && item.strokeId !== entry.strokeId);
    entries.push(entry);
    this.replace(entries);
  }

  remove(strokeId: string): void {
    this.replace(this.entries().filter((item): item is OversizedEntry => !('union' in item) && item.strokeId !== strokeId));
  }

  entries(): IndexItem[] { return this.items.map((item) => ({ ...item, bbox: { ...item.bbox } })); }

  query(bbox: BBox): IndexItem[] {
    return this.items.filter((item) => intersects(item.bbox, bbox)).map((item) => ({ ...item, bbox: { ...item.bbox } }));
  }

  encode(): ArrayBuffer {
    const encoder = new TextEncoder();
    const strings = this.items.map((item) => encoder.encode('union' in item ? `${item.chunkKey}\0${item.chunkId}\0${item.layerId}` : `${item.chunkKey}\0${item.chunkId}\0${item.strokeId}\0${item.layerId}`));
    const stringBytes = strings.reduce((sum, value) => sum + value.length, 0);
    const buffer = new ArrayBuffer(8 + this.items.length * ENTRY_BYTES + stringBytes);
    const view = new DataView(buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, this.items.length, true);
    let stringOffset = 8 + this.items.length * ENTRY_BYTES;
    this.items.forEach((item, index) => {
      const base = 8 + index * ENTRY_BYTES;
      view.setFloat32(base, item.bbox.minX, true); view.setFloat32(base + 4, item.bbox.minY, true);
      view.setFloat32(base + 8, item.bbox.maxX, true); view.setFloat32(base + 12, item.bbox.maxY, true);
      view.setUint32(base + 16, 'union' in item ? 0 : item.rid, true); view.setUint32(base + 20, 'union' in item ? 0 : item.zOrder, true);
      view.setUint32(base + 24, stringOffset, true); view.setUint32(base + 28, strings[index].length, true);
      view.setUint32(base + 32, 'union' in item ? 1 : 0, true);
      new Uint8Array(buffer, stringOffset, strings[index].length).set(strings[index]);
      stringOffset += strings[index].length;
    });
    return buffer;
  }

  static decode(buffer: ArrayBuffer): OversizedIndex {
    const view = new DataView(buffer);
    if (view.byteLength < 8 || view.getUint32(0, true) !== MAGIC) throw new Error('Invalid oversized index');
    const count = view.getUint32(4, true);
    if (count > OVERSIZED_INDEX_MAX_ENTRIES || 8 + count * ENTRY_BYTES > view.byteLength) throw new Error('Invalid oversized index length');
    const decoder = new TextDecoder();
    const result = new OversizedIndex();
    result.items = Array.from({ length: count }, (_, index) => {
      const base = 8 + index * ENTRY_BYTES;
      const offset = view.getUint32(base + 24, true); const length = view.getUint32(base + 28, true);
      const parts = decoder.decode(new Uint8Array(buffer, offset, length)).split('\0');
      const bbox = { minX: view.getFloat32(base, true), minY: view.getFloat32(base + 4, true), maxX: view.getFloat32(base + 8, true), maxY: view.getFloat32(base + 12, true) };
      if (view.getUint32(base + 32, true)) return { bbox, chunkKey: parts[0], chunkId: parts[1], layerId: parts[2], union: true };
      return { bbox, rid: view.getUint32(base + 16, true), zOrder: view.getUint32(base + 20, true), chunkKey: parts[0], chunkId: parts[1], strokeId: parts[2], layerId: parts[3] };
    });
    return result;
  }
}

function intersects(a: BBox, b: BBox): boolean { return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY; }
function unionBbox(a: BBox, b: BBox): BBox { return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }; }
function estimatedBytes(items: IndexItem[]): number {
  const encoder = new TextEncoder();
  return 8 + items.length * ENTRY_BYTES + items.reduce((sum, item) => sum + encoder.encode('union' in item ? `${item.chunkKey}\0${item.chunkId}\0${item.layerId}` : `${item.chunkKey}\0${item.chunkId}\0${item.strokeId}\0${item.layerId}`).length, 0);
}
