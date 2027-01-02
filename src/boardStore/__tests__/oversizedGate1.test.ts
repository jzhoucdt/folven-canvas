import { describe, expect, it } from 'vitest';
import type { Stroke } from '../../types/ink';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import { OversizedIndex } from '../oversizedIndex';

function stroke(id: string, x: number, y: number, endX = x + 10): Stroke {
  const now = Number(id.replace(/\D/g, '')) || 1;
  return {
    id, targetId: 'board:test', layerId: 'ink', brush: { id: 'pen', name: 'Pen', kind: 'gel', color: '#111111', size: 2, opacity: 1, smoothing: 0 },
    points: [{ x, y, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: now }, { x: endX, y, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: now + 1 }],
    bbox: { minX: x, minY: y, maxX: endX, maxY: y }, cluster_id: null, dirty: true, createdAt: now, updatedAt: now,
  };
}

describe('Gate #1 chunkTransform and oversized index', () => {
  it('reclassifies both directions and rehomes by first point cell', async () => {
    const store = new ChunkStoreEngine({ targetId: 'board:test' });
    await store.createStroke(stroke('s1', 100, 100));
    expect(store.oversizedIndex.size).toBe(0);
    await store.applyChunkTransform(['s1'], { origin: [0, 0], scale: 1, delta: [0, 0] });
    await store.mutateStroke('s1', { points: [{ x: 100, y: 100, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 }, { x: 1300, y: 100, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 }] });
    expect(store.oversizedIndex.size).toBe(1);
    await store.mutateStroke('s1', { points: [{ x: 1200, y: 100, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 }, { x: 1210, y: 100, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 }] });
    expect(store.oversizedIndex.size).toBe(0);
    expect([...store.headers.keys()]).toEqual(['1,0']);
  });

  it('bounds the index and merges excess records into union groups', () => {
    const index = new OversizedIndex();
    index.replace(Array.from({ length: 5000 }, (_, i) => ({
      bbox: { minX: i, minY: i, maxX: i + 1, maxY: i + 1 }, chunkKey: `${i},0`, chunkId: `${i},0`, rid: i, zOrder: i,
      strokeId: `s${i}`, layerId: 'ink',
    })));
    expect(index.size).toBeLessThanOrEqual(4096);
    expect(index.byteLength).toBeLessThanOrEqual(96 * 1024);
    expect(index.encode().byteLength).toBeLessThanOrEqual(96 * 1024);
    expect(index.entries().every((entry) => 'union' in entry)).toBe(true);
  });

  it('keeps highlighter draw-list IDs unique and survives buffer eviction', async () => {
    const store = new ChunkStoreEngine({ targetId: 'board:test' });
    const highlighter = { ...stroke('h1', 100, 100), layerId: 'highlighter' };
    await store.createStroke(highlighter);
    await store.mutateStroke('h1', { points: [{ x: 100, y: 100, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 }, { x: 1500, y: 100, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 }] });
    expect(store.queryTileDrawList({ minX: 90, minY: 90, maxX: 1510, maxY: 110 }).map((item) => item.id)).toEqual(['h1']);
    store.evictAllBuffers();
    expect(store.hitTestPoint(120, 100, 2).map((item) => item.id)).toEqual(['h1']);
  });

  it('keeps logical deletes undoable until tombstones are purged', async () => {
    const store = new ChunkStoreEngine({ targetId: 'board:test' });
    await store.createStroke(stroke('s1', 100, 100));

    await store.deleteStroke('s1');
    expect(store.getStroke('s1')).toBeUndefined();
    expect(store.headers.get('0,0')?.tombstoneCount).toBe(1);
    expect(await store.undo()).toBe(true);
    expect(store.getStroke('s1')?.id).toBe('s1');
    expect(store.headers.get('0,0')?.tombstoneCount).toBe(0);

    await store.deleteStroke('s1');
    const purged = await store.purgeTombstones(Date.now() + 1);
    expect(purged).toBe(1);
    expect(store.headers.has('0,0')).toBe(false);
    expect(await store.undo()).toBe(false);
  });

  it('matches an in-memory oracle across deterministic operations with eviction after every op', async () => {
    const store = new ChunkStoreEngine({ targetId: 'board:test' });
    const oracle = new Map<string, Stroke>();
    let seed = 0x1234abcd;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    for (let op = 0; op < 250; op += 1) {
      const id = `s${Math.floor(random() * 36)}`;
      if (!oracle.has(id)) {
        const value = stroke(id, Math.floor(random() * 2200) - 1100, Math.floor(random() * 2000) - 1000);
        await store.createStroke(value); oracle.set(id, value);
      } else if (random() < 0.2) {
        await store.deleteStroke(id); oracle.delete(id);
      } else {
        const x = Math.floor(random() * 2200) - 1100;
        const value = oracle.get(id)!;
        const points = [{ ...value.points[0], x }, { ...value.points[1], x: x + 10 }];
        await store.mutateStroke(id, { points }); oracle.set(id, { ...value, points });
      }
      store.evictAllBuffers();
      expect(store.getAllStrokes().map((item) => item.id).sort()).toEqual([...oracle.keys()].sort());
    }
  });
});
