import { describe, expect, it } from 'vitest';
import type { BBox, Stroke } from '../../types/ink';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import { CHUNK_UNDO_BYTE_CAP, type ChunkUndoCommand, ChunkUndoManager } from '../chunkUndoManager';

const targetId = 'board:phase1b-history';

class ChunkDisk {
  readonly reads: string[] = [];
  readonly writes: string[] = [];
  failOnWrite?: number;
  private readonly files = new Map<string, Uint8Array>();

  async read(key: string): Promise<Uint8Array | undefined> {
    this.reads.push(key);
    return this.files.get(key)?.slice();
  }

  async writeAtomic(key: string, data: Uint8Array): Promise<void> {
    this.writes.push(key);
    if (this.writes.length === this.failOnWrite) throw new Error('Storage write failed');
    this.files.set(key, data.slice());
  }

  async remove(key: string): Promise<void> { this.files.delete(key); }
}

function withBounds(stroke: Stroke): Stroke {
  const radius = stroke.brush.size / 2;
  const xs = stroke.points.map(({ x }) => x);
  const ys = stroke.points.map(({ y }) => y);
  return { ...stroke, bbox: { minX: Math.min(...xs) - radius, minY: Math.min(...ys) - radius,
    maxX: Math.max(...xs) + radius, maxY: Math.max(...ys) + radius } };
}

function makeStroke(id: string, x: number, y: number, length = 18, count = 3): Stroke {
  return withBounds({
    id, targetId, layerId: 'ink', engineVersion: 1,
    brush: { id: 'pen', name: 'Pen', kind: 'gel', color: '#181818', size: 2, opacity: 1, smoothing: 0 },
    points: Array.from({ length: count }, (_, i) => ({ x: x + length * i / (count - 1), y: y + i % 2,
      pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1000 + i })),
    bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, createdAt: 1000, updatedAt: 1000, cluster_id: null, dirty: true,
  });
}

function home(stroke: Stroke): string {
  const { x, y } = stroke.points[0];
  return `${Math.floor(x / 1024)},${Math.floor(y / 1024)}`;
}

function isOversized(stroke: Stroke): boolean {
  const [cx, cy] = home(stroke).split(',').map(Number);
  const { minX, minY, maxX, maxY } = stroke.bbox;
  return minX + 64 < cx * 1024 || minY + 64 < cy * 1024 || maxX - 64 > (cx + 1) * 1024 || maxY - 64 > (cy + 1) * 1024;
}

function combineBounds(strokes: readonly Stroke[]): BBox | null {
  if (!strokes.length) return null;
  return { minX: Math.min(...strokes.map((stroke) => stroke.bbox.minX)), minY: Math.min(...strokes.map((stroke) => stroke.bbox.minY)),
    maxX: Math.max(...strokes.map((stroke) => stroke.bbox.maxX)), maxY: Math.max(...strokes.map((stroke) => stroke.bbox.maxY)) };
}

describe('chunk undo and redo over cold storage', () => {
  it('caps both history stacks, retains compact ID commands, and loads only the affected chunk', async () => {
    expect(new ChunkUndoManager().byteCap).toBe(CHUNK_UNDO_BYTE_CAP);
    expect(CHUNK_UNDO_BYTE_CAP).toBe(8 * 1024 * 1024);

    const disk = new ChunkDisk();
    const byteCap = 384;
    const engine = new ChunkStoreEngine({ targetId, adapter: disk, undoByteCap: byteCap });
    for (let i = 0; i < 12; i++) {
      await engine.createStroke(makeStroke(`other-${i}`, 1024 * (i + 1) + 100, 200));
      await engine.evictAllResident();
      expect(engine.undoManager.byteLength).toBeLessThanOrEqual(byteCap);
    }
    expect(engine.undoManager.undoDepth).toBeLessThan(12);

    const large = makeStroke('large', 50, 50, 500, 2048);
    await engine.createStroke(large);
    await engine.evictAllResident();
    expect(engine.undoManager.undoTop).toBeDefined();
    expect(engine.residentChunkCount).toBe(0);

    disk.reads.length = 0;
    disk.writes.length = 0;
    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(new Set(disk.reads).size).toBe(1);
    expect(new Set(disk.writes).size).toBe(1);
    expect(engine.headers.get('0,0')?.tombstoneCount).toBe(1);
    expect(await engine.getStroke(large.id)).toBeUndefined();

    await engine.evictAllResident();
    expect(await engine.redo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(large.id)).toEqual(large);
    expect(engine.undoManager.byteLength).toBeLessThanOrEqual(byteCap);

    await engine.mutateStroke(large.id, { layerId: 'new-layer' });
    await engine.evictAllResident();
    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(large.id)).toEqual(large);
    expect(engine.undoManager.byteLength).toBeLessThanOrEqual(byteCap);

    await engine.mutateStroke(large.id, { points: large.points.slice(1) });
    await engine.evictAllResident();
    expect(engine.undoManager.byteLength).toBe(0);
    expect(await engine.undo()).toBe(false);
    expect(await engine.redo()).toBe(false);
  });

  it('replays a grouped erase until its tombstones are purged', async () => {
    const engine = new ChunkStoreEngine({ targetId, adapter: new ChunkDisk() });
    const first = makeStroke('first', 100, 100);
    const second = makeStroke('second', 1300, 100);
    await engine.createStroke(first);
    await engine.createStroke(second);
    await engine.evictAllResident();

    await engine.deleteStrokes([first.id, second.id]);
    await engine.evictAllResident();
    expect(engine.headers.get('0,0')?.tombstoneCount).toBe(1);
    expect(engine.headers.get('1,0')?.tombstoneCount).toBe(1);
    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(first.id)).toEqual(first);
    expect(await engine.getStroke(second.id)).toEqual(second);

    expect(await engine.redo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(first.id)).toBeUndefined();
    expect(await engine.getStroke(second.id)).toBeUndefined();
    expect(await engine.purgeTombstones(Date.now() + 1000)).toBe(2);
    await engine.evictAllResident();
    expect(await engine.undo()).toBe(false);
    expect(engine.headers.size).toBe(0);
  });

  it('restores exact geometry, home cell, and oversized membership after an inverse transform', async () => {
    const engine = new ChunkStoreEngine({ targetId, adapter: new ChunkDisk() });
    const original = makeStroke('transformed', 980.001, 100.123, 80.02, 24);
    await engine.createStroke(original);
    await engine.evictAllResident();
    expect(engine.headers.get('0,0')?.oversizedCount).toBe(0);

    const transform = { origin: [980.021, 100.231], scale: 17.3, delta: [125.7, 22.123] } as const;
    await engine.chunkTransform([original.id], transform);
    await engine.evictAllResident();
    expect(engine.headers.has('0,0')).toBe(false);
    expect(engine.dirShards.get('1,0')).toEqual([original.id]);
    expect(engine.headers.get('1,0')?.oversizedCount).toBe(1);
    expect(engine.oversizedIndex.size).toBe(1);
    const transformed = await engine.getStroke(original.id);

    await engine.evictAllResident();
    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(original.id)).toEqual(original);
    expect(engine.dirShards.get('0,0')).toEqual([original.id]);
    expect(engine.headers.has('1,0')).toBe(false);
    expect(engine.headers.get('0,0')?.oversizedCount).toBe(0);
    expect(engine.oversizedIndex.size).toBe(0);

    await engine.evictAllResident();
    expect(await engine.redo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(original.id)).toEqual(transformed);
    expect(engine.oversizedIndex.size).toBe(1);
  });

  it('restores metadata cleared by an affine lasso transform', async () => {
    const engine = new ChunkStoreEngine({ targetId, adapter: new ChunkDisk() });
    const stroke = makeStroke('note-ink', 50.1234, 50.5678);
    stroke.cluster_id = 'recognized';
    stroke.dirty = false;
    stroke.transcription = { clusterId: 'recognized', text: 'Example', source: 'local-ocr', bbox: stroke.bbox, updatedAt: 1000 };
    await engine.createStroke(stroke);
    await engine.evictAllResident();

    const transform = { matrix: { a: 1, b: 0.3, c: 0.2, d: 2, e: 1300, f: 1200 }, scaleStrokeWidth: true, updatedAt: 2000 };
    await engine.chunkTransform([stroke.id], transform);
    await engine.evictAllResident();
    const transformed = await engine.getStroke(stroke.id);
    expect(transformed).toMatchObject({ cluster_id: null, dirty: true, updatedAt: 2000 });
    expect(transformed?.transcription).toBeUndefined();

    await engine.evictAllResident();
    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(stroke.id)).toEqual(stroke);
    expect(await engine.redo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(stroke.id)).toEqual(transformed);
  });

  it('keeps a two-chunk undo retryable after the second chunk write fails', async () => {
    const disk = new ChunkDisk();
    const engine = new ChunkStoreEngine({ targetId, adapter: disk });
    const moving = makeStroke('moving', 960, 170);
    for (const stroke of [moving, makeStroke('left', 70, 120), makeStroke('right', 1100, 120)]) {
      await engine.createStroke(stroke);
      await engine.evictAllResident();
    }

    await engine.chunkTransform([moving.id], { origin: [960, 170], scale: 80, delta: [150, 0] });
    await engine.evictAllResident();
    const committed = await engine.getAllStrokes();
    const token = engine.undoManager.undoTop;
    await engine.evictAllResident();
    disk.failOnWrite = disk.writes.length + 2;

    await expect(engine.undo()).rejects.toThrow('Storage write failed');
    await engine.evictAllResident();
    expect(engine.undoManager.undoTop).toBe(token);
    expect(engine.undoManager.redoTop).toBeUndefined();
    expect(await engine.getAllStrokes()).toEqual(committed);
    expect(engine.dirShards.get('1,0')).toContain(moving.id);
    expect(engine.oversizedIndex.size).toBe(1);

    await engine.evictAllResident();
    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(moving.id)).toEqual(moving);
    expect(engine.dirShards.get('0,0')).toContain(moving.id);
    expect(engine.oversizedIndex.size).toBe(0);
  });

  it('replays distinct stroke payloads when a tombstoned ID is explicitly recreated', async () => {
    const engine = new ChunkStoreEngine({ targetId, adapter: new ChunkDisk() });
    const original = makeStroke('reused', 100, 100);
    const replacement = makeStroke(original.id, 1150, -40);
    await engine.createStroke(original);
    await engine.evictAllResident();
    await engine.deleteStroke(original.id);
    await engine.evictAllResident();
    await engine.createStroke(replacement);
    await engine.evictAllResident();

    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(original.id)).toBeUndefined();
    expect(await engine.undo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(original.id)).toEqual(original);
    expect(await engine.redo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.redo()).toBe(true);
    await engine.evictAllResident();
    expect(await engine.getStroke(original.id)).toEqual(replacement);
  });

  it('keeps replay tokens on storage failure and preserves the remaining IDs when pruning', async () => {
    const manager = new ChunkUndoManager();
    const mutation: ChunkUndoCommand = { kind: 'mutate', changes: [{ id: 'a', before: { authorName: undefined }, after: { authorName: 'Author' } }] };
    manager.record(mutation);
    manager.record({ kind: 'delete', ids: ['a', 'b'] });
    const token = manager.undoTop;
    const before = manager.byteLength;
    await expect(manager.undo(async () => { throw new Error('Storage unavailable'); })).rejects.toThrow('Storage unavailable');
    expect(manager.undoTop).toBe(token);
    expect(manager.redoTop).toBeUndefined();
    expect(manager.byteLength).toBe(before);

    await manager.undo(async (command, direction) => {
      expect(direction).toBe('undo');
      expect(command).toStrictEqual({ kind: 'delete', ids: ['a', 'b'] });
    });
    expect(manager.redoTop).toBe(token);
    await manager.undo(async (command) => { expect(command).toStrictEqual(mutation); });
    manager.forgetStrokeIds(new Set(['a']));
    expect(manager.redoTop).toBe(token);
    expect(manager.redoDepth).toBe(1);
    await manager.redo(async (command, direction) => {
      expect(direction).toBe('redo');
      expect(command).toStrictEqual({ kind: 'delete', ids: ['b'] });
    });
    expect(manager.undoTop).toBe(token);
  });

  it('matches a whole-board reference over 180 operations with forced eviction after each operation', async () => {
    type Op = 'create' | 'erase' | 'mutate' | 'transform' | 'undo' | 'redo';
    const disk = new ChunkDisk();
    const engine = new ChunkStoreEngine({ targetId, adapter: disk });
    const undo: Map<string, Stroke>[] = [];
    const redo: Map<string, Stroke>[] = [];
    const tombstones = new Map<string, Stroke>();
    let live = new Map<string, Stroke>();
    let seed = 0x1b1c4fe;
    let nextId = 0;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed / 0x100000000 * n);
    };
    const scheduled: Op[] = ['create', 'create', 'erase', 'undo', 'redo', 'undo', 'transform', 'undo', 'redo', 'mutate'];
    const operations: Op[] = ['create', 'create', 'erase', 'mutate', 'transform', 'undo', 'redo'];
    const exercised = new Set<Op>();

    for (let step = 0; step < 180; step++) {
      const before = live;
      const ids = [...before.keys()];
      const rolled = scheduled[step] ?? operations[random(operations.length)];
      const op = ids.length || rolled === 'undo' || rolled === 'redo' ? rolled : 'create';
      const context = `step ${step + 1} (${op})`;
      if (op === 'undo' || op === 'redo') {
        const source = op === 'undo' ? undo : redo;
        const target = op === 'undo' ? redo : undo;
        const previous = source.pop();
        expect(await engine[op](), context).toBe(Boolean(previous));
        if (previous) {
          target.push(before);
          live = previous;
          exercised.add(op);
        }
      } else {
        undo.push(before);
        redo.length = 0;
        live = new Map(before);
        const selected = step === 2 || step === 6 ? ids : [...new Set([ids[random(ids.length)], ids[random(ids.length)]])];
        if (op === 'create') {
          const x = step < 2 ? 970 + step * 300 : (random(9) - 4) * 1024 + 80 + random(830) + 0.123;
          const y = step < 2 ? 100 : (random(5) - 2) * 1024 + 50 + random(600);
          const stroke = makeStroke(`stroke-${++nextId}`, x, y, random(5) === 0 ? 1500 : 18 + random(80));
          await engine.createStroke(stroke);
          live.set(stroke.id, stroke);
        } else if (op === 'erase') {
          if (step === 2) {
            const hits = await engine.hitTestSegment(960, 100, 1280, 100, 1);
            expect(new Set(hits.map(({ id }) => id)), context).toEqual(new Set(selected));
            await engine.deleteStrokes(hits.map(({ id }) => id));
          } else await engine.deleteStrokes(selected);
          for (const id of selected) live.delete(id);
        } else if (op === 'mutate') {
          const id = selected[0];
          const item = live.get(id)!;
          const dx = random(2) ? -1110 : 1041;
          const points = item.points.map((point) => ({ ...point, x: point.x + dx }));
          const patch = { points, layerId: item.layerId === 'ink' ? 'notes' : 'ink',
            authorName: item.authorName ? undefined : 'Oracle author' };
          await engine.mutateStroke(id, patch);
          live.set(id, withBounds({ ...item, ...patch }));
        } else {
          const first = live.get(selected[0])!.points[0];
          const origin = [first.x, first.y] as const;
          const scale = step === 6 ? 32 : [0.5, 1, 1.3, 2][random(4)];
          const delta = [random(2) ? -1140 : 1190, random(110) - 55] as const;
          if (step === 6) {
            const { minX: left, minY: top, maxX: right, maxY: bottom } = combineBounds([...live.values()])!;
            const bbox = { minX: left - 1, minY: top - 1, maxX: right + 1, maxY: bottom + 1 };
            const polygon = [{ x: bbox.minX, y: bbox.minY }, { x: bbox.maxX, y: bbox.minY },
              { x: bbox.maxX, y: bbox.maxY }, { x: bbox.minX, y: bbox.maxY }];
            const selection = await engine.queryLassoPolygon(polygon, bbox);
            await engine.chunkTransform(selection, { origin, scale, delta });
          } else await engine.chunkTransform(selected, { origin, scale, delta });
          for (const id of selected) {
            const item = live.get(id)!;
            const points = item.points.map(({ x, y, ...point }) => ({ ...point,
              x: origin[0] + (x - origin[0]) * scale + delta[0], y: origin[1] + (y - origin[1]) * scale + delta[1] }));
            live.set(id, withBounds({ ...item, points, brush: { ...item.brush, size: item.brush.size * scale } }));
          }
        }
        exercised.add(op);
      }

      for (const [id, stroke] of before) if (!live.has(id)) tombstones.set(id, stroke);
      for (const id of live.keys()) tombstones.delete(id);
      await engine.evictAllResident();
      expect(engine.residentChunkCount, context).toBe(0);
      expect(engine.undoManager.undoDepth, context).toBe(undo.length);
      expect(engine.undoManager.redoDepth, context).toBe(redo.length);
      expect(engine.undoManager.byteLength, context).toBeLessThanOrEqual(CHUNK_UNDO_BYTE_CAP);

      const stored = await engine.getAllStrokes();
      expect(new Map(stored.map((item) => [item.id, item])), context).toEqual(live);
      const keys = new Set([...live.values(), ...tombstones.values()].map(home));
      expect(new Set(engine.headers.keys()), context).toEqual(keys);
      const indexIds = engine.oversizedIndex.entries().map((entry) => 'strokeId' in entry ? entry.strokeId : 'union');
      expect(new Set(indexIds), context).toEqual(new Set([...live.values()].filter(isOversized).map(({ id }) => id)));
      for (const key of keys) {
        const rows = [...live.values()].filter((stroke) => home(stroke) === key);
        const retired = [...tombstones.values()].filter((stroke) => home(stroke) === key);
        const layerHist: Record<string, number> = {};
        for (const { layerId } of rows) layerHist[layerId] = (layerHist[layerId] ?? 0) + 1;
        expect(engine.headers.get(key), `${context}, chunk ${key}`).toMatchObject({
          liveCount: rows.length, tombstoneCount: retired.length, oversizedCount: rows.filter(isOversized).length,
          layerHist, tightBbox: combineBounds(rows),
        });
        expect(new Set(engine.dirShards.get(key) ?? []), context).toEqual(new Set(rows.map(({ id }) => id)));
      }
      await engine.evictAllResident();
    }
    expect(exercised).toEqual(new Set(operations));
    expect(disk.reads.length).toBeGreaterThan(180);
  });
});
