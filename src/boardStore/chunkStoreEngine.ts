import type { BBox, Stroke } from '../types/ink';
import { encodeFchkChunk, hitTestFchkChunk } from './fchkCodec';
import { OversizedIndex, type OversizedEntry } from './oversizedIndex';

const CELL = 1024;
const HALO = 64;

export interface ChunkStorageAdapter {
  writeAtomic(key: string, data: Uint8Array): Promise<void>;
  remove?(key: string): Promise<void>;
}

export interface ChunkStoreEngineOptions {
  targetId: Stroke['targetId'];
  adapter?: ChunkStorageAdapter;
  shardId?: number;
}

interface Change { before: Stroke | null; after: Stroke | null; }
interface Tombstone { stroke: Stroke; deletedAt: number; tombstone: true; }

/** Client-side chunk catalog. Chunk buffers may be dropped and rebuilt from durable storage. */
export class ChunkStoreEngine {
  readonly targetId: Stroke['targetId'];
  readonly oversizedIndex = new OversizedIndex();
  readonly dirShards = new Map<string, string[]>();
  readonly headers = new Map<string, { layerHist: Record<string, number>; tightBbox: BBox | null; liveCount: number; tombstoneCount: number; dirtyLsn: number }>();
  private readonly adapter?: ChunkStorageAdapter;
  private readonly shardId: number;
  private readonly strokes = new Map<string, Stroke>();
  private readonly tombstones = new Map<string, Tombstone>();
  private readonly chunkBuffers = new Map<string, ArrayBuffer>();
  private undoStack: Change[][] = [];
  private redoStack: Change[][] = [];
  private lsn = 0;

  constructor(options: ChunkStoreEngineOptions) {
    this.targetId = options.targetId;
    this.adapter = options.adapter;
    this.shardId = options.shardId ?? 0;
  }

  async createStroke(stroke: Stroke): Promise<void> {
    if (stroke.targetId !== this.targetId) throw new Error('Stroke target does not match engine target');
    if (this.strokes.has(stroke.id)) throw new Error(`Stroke already exists: ${stroke.id}`);
    await this.commit([{ before: null, after: structuredClone(stroke) }], true);
  }

  async mutateStroke(id: string, patch: Partial<Stroke>): Promise<void> {
    const before = this.strokes.get(id);
    if (!before) throw new Error(`Missing stroke ${id}`);
    const after = recomputeStroke({ ...before, ...patch, id, targetId: this.targetId, points: patch.points ?? before.points });
    await this.commit([{ before, after }], true);
  }

  async deleteStroke(id: string): Promise<void> {
    const before = this.strokes.get(id);
    if (!before) return;
    await this.commit([{ before, after: null }], true);
  }

  /** Permanently removes deleted rows whose undo horizon has expired. Returns the number purged. */
  async purgeTombstones(cutoffMs: number): Promise<number> {
    const expired = [...this.tombstones.entries()].filter(([, tombstone]) => tombstone.deletedAt <= cutoffMs);
    if (!expired.length) return 0;
    for (const [id] of expired) this.tombstones.delete(id);

    const changedKeys = new Set(expired.map(([, tombstone]) => homeKey(tombstone.stroke)));
    const nextLsn = this.lsn + 1;
    this.lsn = nextLsn;
    for (const key of changedKeys) {
      const group = [...this.strokes.values()].filter((stroke) => homeKey(stroke) === key);
      const tombstoneCount = [...this.tombstones.values()].filter((item) => homeKey(item.stroke) === key).length;
      if (!group.length && !tombstoneCount) {
        this.headers.delete(key);
        this.dirShards.delete(key);
        this.chunkBuffers.delete(key);
        await this.adapter?.remove?.(this.storageKey(key));
        continue;
      }
      const header = this.headers.get(key);
      if (header) this.headers.set(key, { ...header, tombstoneCount, dirtyLsn: nextLsn });
      else this.headers.set(key, { layerHist: {}, tightBbox: null, liveCount: 0, tombstoneCount, dirtyLsn: nextLsn });
    }
    const expiredIds = new Set(expired.map(([id]) => id));
    this.undoStack = this.undoStack.map((changes) => changes.filter((change) => ![change.before?.id, change.after?.id].some((id) => id && expiredIds.has(id)))).filter((changes) => changes.length > 0);
    this.redoStack = this.redoStack.map((changes) => changes.filter((change) => ![change.before?.id, change.after?.id].some((id) => id && expiredIds.has(id)))).filter((changes) => changes.length > 0);
    return expired.length;
  }

  async undo(): Promise<boolean> {
    const changes = this.undoStack.pop();
    if (!changes) return false;
    await this.commit(changes.map(({ before, after }) => ({ before: after, after: before })), false);
    this.redoStack.push(changes);
    return true;
  }

  async redo(): Promise<boolean> {
    const changes = this.redoStack.pop();
    if (!changes) return false;
    await this.commit(changes, false);
    this.undoStack.push(changes);
    return true;
  }

  async applyChunkTransform(ids: string[], transform: { origin: [number, number]; scale: number; delta: [number, number] }): Promise<void> {
    const changes = ids.map((id) => {
      const before = this.strokes.get(id);
      if (!before) throw new Error(`Missing stroke ${id}`);
      const points = before.points.map((point) => ({ ...point, x: transform.origin[0] + (point.x - transform.origin[0]) * transform.scale + transform.delta[0], y: transform.origin[1] + (point.y - transform.origin[1]) * transform.scale + transform.delta[1] }));
      return { before, after: recomputeStroke({ ...before, points, brush: { ...before.brush, size: before.brush.size * transform.scale } }) };
    });
    await this.commit(changes, true);
  }

  chunkTransform(ids: string[], transform: { origin: [number, number]; scale: number; delta: [number, number] }): Promise<void> {
    return this.applyChunkTransform(ids, transform);
  }

  hitTestPoint(x: number, y: number, radius = 0, layerIds?: string[]): Stroke[] {
    const query = { minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius };
    const keys = this.chunkKeysIntersecting(query);
    const hits = new Map<string, Stroke>();
    for (const key of keys) {
      const buffer = this.chunkBuffers.get(key);
      if (buffer) {
        for (const stroke of hitTestFchkChunk(buffer, x, y, radius)) if (!layerIds || layerIds.includes(stroke.layerId)) hits.set(stroke.id, stroke);
      } else {
        for (const stroke of this.strokes.values()) if (homeKey(stroke) === key && bboxIntersects(stroke.bbox, query) && (!layerIds || layerIds.includes(stroke.layerId)) && exactHit(stroke, x, y, radius)) hits.set(stroke.id, stroke);
      }
    }
    for (const item of this.oversizedIndex.query(query)) {
      const candidates = 'union' in item ? [...this.strokes.values()].filter((stroke) => isOversized(stroke) && (item.chunkKey === '*' || homeKey(stroke) === item.chunkKey) && (item.layerId === '*' || stroke.layerId === item.layerId)) : [this.strokes.get(item.strokeId)].filter((stroke): stroke is Stroke => !!stroke);
      for (const stroke of candidates) if ((!layerIds || layerIds.includes(stroke.layerId)) && exactHit(stroke, x, y, radius)) hits.set(stroke.id, stroke);
    }
    return [...hits.values()].sort(orderStrokes);
  }

  queryTileDrawList(bbox: BBox, layerIds?: string[]): Stroke[] {
    const hits = new Map<string, Stroke>();
    for (const stroke of this.strokes.values()) if (bboxIntersects(stroke.bbox, bbox) && (!layerIds || layerIds.includes(stroke.layerId))) hits.set(stroke.id, stroke);
    for (const item of this.oversizedIndex.query(bbox)) {
      const candidates = 'union' in item ? [...this.strokes.values()].filter((stroke) => isOversized(stroke) && (item.chunkKey === '*' || homeKey(stroke) === item.chunkKey) && (item.layerId === '*' || stroke.layerId === item.layerId)) : [this.strokes.get(item.strokeId)].filter((stroke): stroke is Stroke => !!stroke);
      for (const stroke of candidates) if (bboxIntersects(stroke.bbox, bbox) && (!layerIds || layerIds.includes(stroke.layerId))) hits.set(stroke.id, stroke);
    }
    return [...hits.values()].sort(orderStrokes);
  }

  getStroke(id: string): Stroke | undefined { const value = this.strokes.get(id); return value && structuredClone(value); }
  getAllStrokes(): Stroke[] { return [...this.strokes.values()].map((stroke) => structuredClone(stroke)); }
  evictAllBuffers(): void { this.chunkBuffers.clear(); }

  private async commit(changes: Change[], remember: boolean): Promise<void> {
    const next = new Map(this.strokes);
    for (const { before, after } of changes) {
      if (before) next.delete(before.id);
      if (after) {
        next.set(after.id, recomputeStroke(after));
        this.tombstones.delete(after.id);
      } else if (before) {
        this.tombstones.set(before.id, { stroke: structuredClone(before), deletedAt: Date.now(), tombstone: true });
      }
    }
    const changedKeys = new Set<string>();
    for (const { before, after } of changes) { if (before) changedKeys.add(homeKey(before)); if (after) changedKeys.add(homeKey(after)); }
    const nextLsn = this.lsn + 1;
    const encoded = new Map<string, ArrayBuffer>();
    for (const key of changedKeys) {
      const [cx, cy] = key.split(',').map(Number);
      const chunkStrokes = [...next.values()].filter((stroke) => homeKey(stroke) === key);
      if (chunkStrokes.length) encoded.set(key, encodeFchkChunk(chunkStrokes, { cx, cy, shardId: this.shardId, lsn: nextLsn }).buffer);
    }
    if (this.adapter) for (const [key, buffer] of encoded) await this.adapter.writeAtomic(this.storageKey(key), new Uint8Array(buffer));
    this.strokes.clear(); for (const [id, stroke] of next) this.strokes.set(id, stroke);
    this.lsn = nextLsn;
    for (const key of changedKeys) {
      const group = [...this.strokes.values()].filter((stroke) => homeKey(stroke) === key);
      const tombstoneCount = [...this.tombstones.values()].filter((item) => homeKey(item.stroke) === key).length;
      if (!group.length && !tombstoneCount) { this.headers.delete(key); this.dirShards.delete(key); this.chunkBuffers.delete(key); await this.adapter?.remove?.(this.storageKey(key)); continue; }
      const layerHist: Record<string, number> = {};
      let tightBbox: BBox | null = null;
      for (const stroke of group) { layerHist[stroke.layerId] = (layerHist[stroke.layerId] ?? 0) + 1; tightBbox = tightBbox ? union(tightBbox, stroke.bbox) : { ...stroke.bbox }; }
      this.headers.set(key, { layerHist, tightBbox, liveCount: group.length, tombstoneCount, dirtyLsn: nextLsn });
      this.dirShards.set(key, group.map((stroke) => stroke.id));
      const buffer = encoded.get(key); if (buffer) this.chunkBuffers.set(key, buffer);
      else if (!group.length) { this.chunkBuffers.delete(key); await this.adapter?.remove?.(this.storageKey(key)); }
    }
    this.oversizedIndex.replace([...this.strokes.values()].filter(isOversized).map((stroke) => this.indexEntry(stroke)));
    if (remember) { this.undoStack.push(changes.map(({ before, after }) => ({ before: before && structuredClone(before), after: after && structuredClone(after) }))); this.redoStack = []; }
  }

  private indexEntry(stroke: Stroke): OversizedEntry { return { bbox: { ...stroke.bbox }, chunkKey: homeKey(stroke), chunkId: homeKey(stroke), rid: hashId(stroke.id), zOrder: stroke.createdAt, strokeId: stroke.id, layerId: stroke.layerId }; }
  private storageKey(key: string): string { return `chunk:${this.targetId}:${key}`; }
  private chunkKeysIntersecting(bbox: BBox): string[] {
    const result: string[] = [];
    const minX = Math.floor((bbox.minX - HALO) / CELL); const maxX = Math.floor((bbox.maxX + HALO) / CELL);
    const minY = Math.floor((bbox.minY - HALO) / CELL); const maxY = Math.floor((bbox.maxY + HALO) / CELL);
    for (let cx = minX; cx <= maxX; cx++) for (let cy = minY; cy <= maxY; cy++) result.push(`${cx},${cy}`);
    return result;
  }
}

function recomputeStroke(stroke: Stroke): Stroke {
  if (!stroke.points.length) return { ...stroke, bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 } };
  const padding = Math.max(0, stroke.brush.size / 2);
  const xs = stroke.points.map((point) => point.x); const ys = stroke.points.map((point) => point.y);
  return { ...stroke, bbox: { minX: Math.min(...xs) - padding, minY: Math.min(...ys) - padding, maxX: Math.max(...xs) + padding, maxY: Math.max(...ys) + padding } };
}
function homeKey(stroke: Stroke): string { const point = stroke.points[0]; return `${Math.floor(point.x / CELL)},${Math.floor(point.y / CELL)}`; }
function isOversized(stroke: Stroke): boolean {
  const [cx, cy] = homeKey(stroke).split(',').map(Number); const bbox = stroke.bbox;
  return bbox.minX < cx * CELL - HALO || bbox.minY < cy * CELL - HALO || bbox.maxX > (cx + 1) * CELL + HALO || bbox.maxY > (cy + 1) * CELL + HALO;
}
function bboxIntersects(a: BBox, b: BBox): boolean { return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY; }
function union(a: BBox, b: BBox): BBox { return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }; }
function orderStrokes(a: Stroke, b: Stroke): number { return a.layerId.localeCompare(b.layerId) || a.createdAt - b.createdAt || a.id.localeCompare(b.id); }
function hashId(id: string): number { let hash = 2166136261; for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return hash >>> 0; }
function exactHit(stroke: Stroke, x: number, y: number, radius: number): boolean {
  const points = stroke.points; const threshold = radius + stroke.brush.size / 2;
  if (points.length === 1) return Math.hypot(points[0].x - x, points[0].y - y) <= threshold;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]; const b = points[i]; const dx = b.x - a.x; const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)) <= threshold) return true;
  }
  return false;
}
