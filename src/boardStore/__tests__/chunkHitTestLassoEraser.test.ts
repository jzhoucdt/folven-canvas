import { blake3 } from '@noble/hashes/blake3';
import { describe, expect, it, vi } from 'vitest';
import type { BBox, Stroke } from '../../types/ink';
import { hitTestChunkSegment, queryChunkLasso } from '../chunkHitTest';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import {
  crc32c,
  decodeFchkChunk,
  encodeFchkChunk,
  FCHK_HEADER_BYTES,
  openFchkChunk,
  queryFchkRows,
  readFchkRow,
  someFchkPointBlock,
} from '../fchkCodec';
import type { ChunkStorageAdapter } from '../storageAdapter';

const targetId = 'board:spatial';

function stroke(id: string, coords: readonly (readonly [number, number])[], layerId = 'ink'): Stroke {
  const xs = coords.map(([x]) => x);
  const ys = coords.map(([, y]) => y);
  return {
    id, targetId, layerId,
    brush: { id: 'pen', name: 'Pen', kind: 'gel', color: '#111111', size: 2, opacity: 1, smoothing: 0 },
    points: coords.map(([x, y], timestamp) => ({ x, y, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp })),
    bbox: {
      minX: Math.min(...xs) - 1, minY: Math.min(...ys) - 1,
      maxX: Math.max(...xs) + 1, maxY: Math.max(...ys) + 1,
    },
    cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  };
}

function rectangle({ minX, minY, maxX, maxY }: BBox) {
  return [
    { x: minX, y: minY }, { x: maxX, y: minY },
    { x: maxX, y: maxY }, { x: minX, y: maxY },
  ];
}

function trackedAdapter() {
  const stored = new Map<string, Uint8Array>();
  const read = vi.fn(async (key: string) => stored.get(key)?.slice());
  const adapter: ChunkStorageAdapter = {
    read,
    async writeAtomic(key, bytes) { stored.set(key, bytes.slice()); },
    async remove(key) { stored.delete(key); },
  };
  return { adapter, read, stored };
}

describe('chunk-backed spatial queries', () => {
  it('scans 63 rows and visits a bounded subset through the packed Hilbert tree at 64 rows', () => {
    const strokes = Array.from({ length: 64 }, (_, index) => stroke(`row-${index}`, [[10 + index * 10, 10]]));
    const region = { minX: 18, minY: 8, maxX: 22, maxY: 12 };
    const small = openFchkChunk(encodeFchkChunk(strokes.slice(0, 63)).buffer);
    const large = openFchkChunk(encodeFchkChunk(strokes).buffer);
    expect(small.header.hilNodeCount).toBe(0);
    expect(queryFchkRows(small, region)).toEqual({ rows: [1], rowsVisited: 63 });
    expect(large.header.hilNodeCount).toBeGreaterThan(0);
    expect(queryFchkRows(large, region).rows).toEqual([1]);
    expect(queryFchkRows(large, region).rowsVisited).toBeLessThan(16);
    expect(hitTestChunkSegment(large, 20, 0, 20, 30, 0).map(({ id }) => id)).toEqual(['row-1']);
  });

  it('prunes 16-point blocks beyond 64 KiB and keeps the segment bridging two blocks', () => {
    const filler = stroke('filler', Array.from({ length: 8500 }, () => [1, 200] as const));
    const bridged = stroke('bridged', [
      ...Array.from({ length: 16 }, () => [10, 10] as const),
      ...Array.from({ length: 16 }, () => [90, 90] as const),
    ]);
    const rightAngle = stroke('right-angle', [
      ...Array.from({ length: 16 }, (_, index) => [10 + index * 5, 10] as const),
      ...Array.from({ length: 16 }, () => [85, 90] as const),
    ]);
    const chunk = openFchkChunk(encodeFchkChunk([filler, bridged, rightAngle]).buffer);
    const row = readFchkRow(chunk, 1);
    expect(row.microOffset).toBeGreaterThan(65535);

    const missed = { minX: 48, minY: 48, maxX: 52, maxY: 52 };
    const missedBlock = vi.fn(() => false);
    expect(queryFchkRows(chunk, missed).rows).toContain(2);
    expect(someFchkPointBlock(chunk, readFchkRow(chunk, 2), missed, missedBlock)).toBe(false);
    expect(missedBlock).toHaveBeenCalledTimes(0);
    expect(hitTestChunkSegment(chunk, 80, 19, 80, 21, 0)).toEqual([]);

    expect(hitTestChunkSegment(chunk, 50, 48, 50, 52, 0).map(({ id }) => id)).toEqual(['bridged']);
    const lasso = { minX: 48, minY: 48, maxX: 52, maxY: 52 };
    expect(queryChunkLasso(chunk, rectangle(lasso), lasso)).toEqual(['bridged']);
  });

  it('uses even-odd lasso parity and includes the interiors of filled shapes', () => {
    const value = stroke('filled', [[110, 110], [190, 190]]);
    value.shape = {
      kind: 'rect', x1: 110, y1: 110, x2: 190, y2: 190, fillMode: 'both',
      strokeColor: '#000000', fillColor: '#FFFFFF', strokeWidth: 2, opacity: 1,
    };
    const chunk = encodeFchkChunk([
      stroke('top', [[50, 20]]), stroke('bottom', [[50, 80]]), stroke('outside', [[18, 50]]),
      value, { ...value, id: 'outline', shape: { ...value.shape, fillMode: 'stroke' } },
    ]);
    const bowTie = [{ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }, { x: 100, y: 0 }];
    expect(queryChunkLasso(chunk, bowTie, { minX: 0, minY: 0, maxX: 100, maxY: 100 })).toEqual(['top', 'bottom']);
    const insideShape = { minX: 145, minY: 145, maxX: 155, maxY: 155 };
    expect(queryChunkLasso(chunk, rectangle(insideShape), insideShape)).toEqual(['filled']);
    expect(hitTestChunkSegment(chunk, 145, 145, 155, 155, 1).map(({ id }) => id)).toEqual(['filled']);
  });

  it('preserves finite exact boxes, large time gaps and arbitrary IDs through reload', () => {
    const value = stroke('550E8400-E29B-41D4-A716-446655440000', [[0.125, 1.75], [25000000.33, 100.01]]);
    value.engineVersion = 2;
    value.points[1].timestamp = 80000;
    value.bbox.maxX = 25000001.33;
    const chunk = openFchkChunk(encodeFchkChunk([value]).buffer);

    expect(decodeFchkChunk(chunk.buffer).strokes).toEqual([value]);
    expect(queryFchkRows(chunk, {
      minX: 25000000.33, minY: 100.01, maxX: 25000000.33, maxY: 100.01,
    }).rows).toEqual([0]);
    const signedZero = stroke('signed-zero', [[10, 20]]);
    signedZero.points[0].tiltX = -0;
    expect(decodeFchkChunk(encodeFchkChunk([signedZero]).buffer).strokes).toEqual([signedZero]);
  });

  it('prunes packed trees conservatively around saturated oversized bounds in both v2 row layouts', () => {
    const wide = stroke('wide', [[20, 100], [-9000, 100], [9000, 100]]);
    const filler = Array.from({ length: 63 }, (_, index) => stroke(`filler-${index}`, [[10 + index * 10, 300]]));
    const exact = encodeFchkChunk([wide, ...filler]);
    const buffer = exact.buffer.slice(0);
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    // The original v2 layout used the old row fields and lacked the exact bbox extra.
    view.setUint16(6, 0, true);
    const extrasOffset = view.getUint32(FCHK_HEADER_BYTES + 60, true);
    const extraLength = view.getUint32(extrasOffset, true);
    const extraBytes = bytes.subarray(extrasOffset + 4, extrasOffset + 4 + extraLength);
    const { bbox: _bbox, ...metadata } = JSON.parse(new TextDecoder().decode(extraBytes)) as Partial<Stroke>;
    const extra = new TextEncoder().encode(JSON.stringify(metadata));
    view.setUint32(extrasOffset, extra.byteLength, true);
    extraBytes.set(extra);
    const crcOffset = buffer.byteLength - 4;
    bytes.set(blake3(bytes.subarray(FCHK_HEADER_BYTES, crcOffset), { dkLen: 16 }), 40);
    view.setUint32(crcOffset, crc32c(bytes.subarray(0, crcOffset)), true);
    const older = openFchkChunk(buffer);

    for (const chunk of [exact, older]) {
      expect(chunk.header.hilNodeCount).toBeGreaterThan(0);
      for (const x of [-8900, 8900]) {
        const bbox = { minX: x, minY: 100, maxX: x, maxY: 100 };
        expect(queryFchkRows(chunk, bbox).rows).toEqual([0]);
        expect(hitTestChunkSegment(chunk, x, 90, x, 110, 0).map(({ id }) => id)).toEqual(['wide']);
      }
    }
  });

  it('loads the oversized home chunk through the index and returns it once', async () => {
    const { adapter, read, stored } = trackedAdapter();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    await engine.createStroke(stroke('oversized', [[10, 100], [9000, 100]]));
    const [oversizedHome] = stored.keys();
    await engine.createStroke(stroke('unrelated', [[3072, 2000]]));
    await engine.evictAllResident();
    read.mockClear();

    expect((await engine.hitTestPoint(8900, 100, 0, ['ink'])).map(({ id }) => id)).toEqual(['oversized']);
    expect(read).toHaveBeenCalledExactlyOnceWith(oversizedHome);
    await engine.evictAllResident();
    read.mockClear();
    expect((await engine.queryRect({ minX: 0, minY: 98, maxX: 9000, maxY: 102 })).map(({ id }) => id)).toEqual(['oversized']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await engine.hitTestPoint(8900, 100, 0, ['another-layer'])).toEqual([]);
  });

  it('loads only the intersecting chunk body during a diagonal eraser sweep', async () => {
    const { adapter, read, stored } = trackedAdapter();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    await engine.createStroke(stroke('crossed', [[1490, 1500], [1510, 1500]]));
    const [crossedHome] = stored.keys();
    await engine.createStroke(stroke('inside-sweep-aabb', [[1490, 200], [1510, 200]]));
    await engine.evictAllResident();
    read.mockClear();

    const hits = await engine.hitTestSegment(0, 0, 3000, 3000, 2);
    expect(hits.map(({ id }) => id)).toEqual(['crossed']);
    expect(read).toHaveBeenCalledExactlyOnceWith(crossedHome);
  });

  it('represents an enclosed chunk without a body load and enumerates only a filtered layer', async () => {
    const { adapter, read } = trackedAdapter();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    await engine.createStroke(stroke('first', [[20, 20], [40, 20]]));
    await engine.createStroke(stroke('second', [[400, 400], [500, 400]], 'other'));
    await engine.evictAllResident();
    read.mockClear();

    const all = { minX: 0, minY: 0, maxX: 1024, maxY: 1024 };
    expect(await engine.queryLassoPolygon(rectangle(all), all)).toEqual([{ chunkKey: '0,0', allRows: true }]);
    const diamond = [
      { x: 256, y: -512 }, { x: 1024, y: 256 }, { x: 256, y: 1024 }, { x: -512, y: 256 },
    ];
    expect(await engine.queryLassoPolygon(diamond, { minX: -512, minY: -512, maxX: 1024, maxY: 1024 })).toEqual([
      { chunkKey: '0,0', allRows: true },
    ]);
    expect(read).toHaveBeenCalledTimes(0);
    expect(await engine.queryLassoPolygon(rectangle(all), all, ['ink'])).toEqual([
      { chunkKey: '0,0', strokeIds: ['first'] },
    ]);
    expect(read).toHaveBeenCalledTimes(1);

    const concave = [
      { x: 0, y: 0 }, { x: 1024, y: 0 }, { x: 1024, y: 50 },
      { x: 50, y: 50 }, { x: 50, y: 1024 }, { x: 0, y: 1024 },
    ];
    expect(await engine.queryLassoPolygon(concave, all)).toEqual([{ chunkKey: '0,0', strokeIds: ['first'] }]);
  });

  it('skips empty geometry even inside a fully enclosed chunk', async () => {
    const engine = new ChunkStoreEngine({ targetId });
    const empty = { ...stroke('empty', [[0, 0]]), points: [] };
    await engine.createStrokes([empty, stroke('dot', [[10, 10]])]);
    const area = { minX: -2, minY: -2, maxX: 20, maxY: 20 };
    expect(engine.queryLassoPolygon(rectangle(area), area)).toEqual([{ chunkKey: '0,0', strokeIds: ['dot'] }]);
  });

  it('limits background residency and reloads a specifically evicted chunk', async () => {
    const { adapter, read } = trackedAdapter();
    const engine = new ChunkStoreEngine({ targetId, adapter, maxResidentChunks: 1 });
    await engine.createStrokes([stroke('first', [[20, 20]]), stroke('second', [[1100, 20]])]);
    expect(engine.residentChunkCount).toBe(1);
    read.mockClear();

    expect((await engine.hitTestPoint(20, 20)).map(({ id }) => id)).toEqual(['first']);
    expect(read).toHaveBeenCalledTimes(1);
    await engine.hitTestPoint(20, 20);
    expect(read).toHaveBeenCalledTimes(1);
    engine.evictChunk('0,0');
    expect(engine.residentChunkCount).toBe(0);
    expect(engine.headers.size).toBe(2);
    await engine.hitTestPoint(20, 20);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('transforms an all-rows lasso through both Gate #1 classifications and home cells', async () => {
    const { adapter } = trackedAdapter();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    await engine.createStroke(stroke('moving', [[100, 100], [900, 100]]));
    const all = { minX: 0, minY: 0, maxX: 1024, maxY: 1024 };
    const selection = await engine.queryLassoPolygon(rectangle(all), all);
    await engine.evictAllResident();

    await engine.chunkTransform(selection, { origin: [0, 0], scale: 2, delta: [1200, 0] });
    expect(engine.headers.has('0,0')).toBe(false);
    expect(engine.headers.get('1,0')).toMatchObject({ cx: 1, cy: 0, liveCount: 1, oversizedCount: 1 });
    expect(engine.dirShards.get('1,0')).toEqual(['moving']);
    expect(engine.oversizedIndex.entries()).toMatchObject([{ chunkKey: '1,0', strokeId: 'moving' }]);
    await engine.evictAllResident();
    expect((await engine.hitTestPoint(2990, 200, 0)).map(({ id }) => id)).toEqual(['moving']);

    await engine.chunkTransform(['moving'], { origin: [0, 0], scale: 0.5, delta: [-600, 0] });
    expect(engine.headers.has('1,0')).toBe(false);
    expect(engine.headers.get('0,0')).toMatchObject({ liveCount: 1, oversizedCount: 0 });
    expect(engine.dirShards.get('0,0')).toEqual(['moving']);
    expect(engine.oversizedIndex.size).toBe(0);
    await engine.evictAllResident();
    expect((await engine.hitTestPoint(2990, 200, 0)).map(({ id }) => id)).toEqual([]);
    expect((await engine.hitTestPoint(200, 100, 0)).map(({ id }) => id)).toEqual(['moving']);
  });
});
