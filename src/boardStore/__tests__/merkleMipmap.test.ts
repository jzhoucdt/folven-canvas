import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { describe, expect, it, vi } from 'vitest';
import { GPU_CANVAS_MEMORY_MULTIPLIER } from '../../runtime/canvasMemoryGovernor';
import {
  compositeVisibleLayers, createMipmapMemorySubsystem, MerkleMipmapPyramid, type MerkleMipmapOptions,
  type MipmapCompositeLayer, mipmapTileBounds, selectMipmapLevel, shouldBuildCoarseMipmaps, type TileCoordinate,
} from '../merkleMipmap';
import { MAX_PACK_BYTES, type StorageAdapter } from '../storageAdapter';

const targetId = 'board:merkle';
const layerId = 'ink';
const coord = (level = 0, tx = 0, ty = 0, layer = layerId): TileCoordinate => ({ targetId, layerId: layer, level, tx, ty });
const hash = (value: number) => new Uint8Array(16).fill(value);
const pixels = (value: number) => ({ image: Uint8Array.of(value), byteLength: 4 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function fixture(overrides: Partial<MerkleMipmapOptions<Uint8Array>> = {}) {
  const getBaseDependencies = vi.fn(() => ({ chunkContentHashes: [hash(1)], oversizedFragmentHashes: [] }));
  const rasterize = vi.fn<MerkleMipmapOptions<Uint8Array>['rasterize']>(() => pixels(1));
  const downsample = vi.fn<MerkleMipmapOptions<Uint8Array>['downsample']>(() => pixels(2));
  const pyramid = new MerkleMipmapPyramid({
    rasterVersion: 1, adaptVersion: 1, getStrokeCount: () => 100,
    getBaseDependencies, rasterize, downsample, ...overrides,
  });
  return { pyramid, getBaseDependencies, rasterize, downsample };
}

class MemoryStorage implements StorageAdapter {
  readonly packs = new Map<string, Uint8Array>();
  readonly nearCapacity = new Set<string>();
  appendedSizes: number[] = [];
  writes = 0;

  async readRange(key: string, offset: number, length: number) {
    return this.packs.get(key)?.slice(offset, offset + length) ?? new Uint8Array();
  }

  async append(key: string, bytes: Uint8Array) {
    const before = this.packs.get(key) ?? new Uint8Array();
    const after = new Uint8Array(before.byteLength + bytes.byteLength);
    after.set(before);
    after.set(bytes, before.byteLength);
    this.packs.set(key, after);
    this.appendedSizes.push(bytes.byteLength);
    return before.byteLength;
  }

  async writeAtomic(key: string, bytes: Uint8Array) {
    this.writes += 1;
    this.packs.set(key, bytes.slice());
  }

  async truncate(key: string, size: number) {
    const bytes = this.packs.get(key);
    if (bytes) this.packs.set(key, bytes.slice(0, size));
  }

  async size(key: string) {
    if (this.nearCapacity.has(key)) return MAX_PACK_BYTES - 1;
    return this.packs.get(key)?.byteLength ?? 0;
  }

  async remove(key: string) { this.packs.delete(key); }
  async listKeys() { return [...this.packs.keys()]; }
  async flush() {}
  async close() {}
}

const identityCodec = {
  encode: (image: Uint8Array) => image,
  decode: (image: Uint8Array) => ({ image, byteLength: 4 }),
};

describe('per-layer Merkle mipmaps', () => {
  it('applies visibility, opacity and blend only when compositing cached layer tiles', async () => {
    const { pyramid, rasterize, getBaseDependencies } = fixture();
    const a = await pyramid.requestTile(coord());
    const b = await pyramid.requestTile(coord(0, 0, 0, 'wash'));
    const layers: MipmapCompositeLayer[] = [
      { id: layerId, visible: true, opacity: 1, blendMode: 'source-over' },
      { id: 'wash', visible: true, opacity: 0.8, blendMode: 'multiply' },
    ];
    const viewport = { pyramid, targetId, level: 0, bounds: mipmapTileBounds(coord()) };
    const draw = vi.fn();
    compositeVisibleLayers(layers, viewport, draw);
    expect(draw.mock.calls.map(([placement, composite]) => [placement.tile, composite])).toEqual([
      [a, { opacity: 1, blendMode: 'source-over' }],
      [b, { opacity: 0.8, blendMode: 'multiply' }],
    ]);

    draw.mockClear();
    layers[0] = { ...layers[0], visible: false };
    layers[1] = { ...layers[1], opacity: 0.27, blendMode: 'screen' };
    compositeVisibleLayers(layers, viewport, draw);
    expect(draw).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tile: b }), { opacity: 0.27, blendMode: 'screen' });
    expect(await pyramid.requestTile(coord(0, 0, 0, 'wash'))).toBe(b);
    expect(rasterize).toHaveBeenCalledTimes(2);
    expect(getBaseDependencies).toHaveBeenCalledTimes(2);
    expect(a?.key.depsDigest).toBe(b?.key.depsDigest);
  });

  it('hashes the sorted dependency union and changes only overlapping tiles and their ancestors', async () => {
    let edited = hash(2);
    // A halo around a chunk at the tile grid corner touches four base tiles.
    const edge = mipmapTileBounds(coord()).maxX;
    const changedBounds = { minX: edge - 64, minY: edge - 64, maxX: edge + 1088, maxY: edge + 1088 };
    const { pyramid, rasterize, downsample } = fixture({
      getBaseDependencies: ({ tx, ty }) => ({
        chunkContentHashes: tx <= 1 && ty <= 1 ? [edited, hash(1), hash(1)] : [hash(1)],
        oversizedFragmentHashes: [bytesToHex(hash(3)), hash(1)],
      }),
    });

    const target = coord(-3);
    const sibling = coord(-2, 1, 0);
    const before = await pyramid.requestTile(target);
    const siblingBefore = await pyramid.requestTile(sibling);
    const baseBefore = pyramid.getTileKey(coord());
    expect(baseBefore?.depsDigest).toBe(bytesToHex(blake3(Uint8Array.of(...hash(1), ...hash(2), ...hash(3)), { dkLen: 16 })));
    const baseDigest = baseBefore?.depsDigest ?? '';
    const digestBytes = Uint8Array.from(baseDigest.match(/../g) ?? [], (part) => Number.parseInt(part, 16));
    expect(pyramid.getTileKey(coord(-1))?.depsDigest).toBe(bytesToHex(blake3(Uint8Array.of(...digestBytes, ...digestBytes, ...digestBytes, ...digestBytes), { dkLen: 16 })));
    rasterize.mockClear();
    downsample.mockClear();

    edited = hash(4);
    pyramid.invalidateRegion(targetId, layerId, changedBounds);
    const after = await pyramid.requestTile(target);
    expect(after?.key.depsDigest).not.toBe(before?.key.depsDigest);
    expect(await pyramid.requestTile(sibling)).toBe(siblingBefore);
    expect(rasterize.mock.calls.map(([key]) => [key.tx, key.ty])).toEqual([[0, 0], [1, 0], [0, 1], [1, 1]]);
    expect(downsample.mock.calls.map(([key]) => [key.level, key.tx, key.ty])).toEqual([[-1, 0, 0], [-2, 0, 0], [-3, 0, 0]]);
  });

  it('uses the +0.6 up and +0.4 down thresholds in log2 zoom', () => {
    let level = -2;
    for (const offset of [0.49, 0.51, 0.48, 0.59]) level = selectMipmapLevel(2 ** (-2 + offset), level);
    expect(level).toBe(-2);
    expect(selectMipmapLevel(2 ** -1.39, level)).toBe(-1);
    level = -1;
    for (const offset of [0.49, 0.51, 0.41, 0.59]) level = selectMipmapLevel(2 ** (-2 + offset), level);
    expect(level).toBe(-1);
    expect(selectMipmapLevel(2 ** -1.61, level)).toBe(-2);
    expect(selectMipmapLevel(0.001, 0)).toBe(-6);
    expect(selectMipmapLevel(32, -6)).toBe(0);
  });

  it('keeps a stale tile during replacement and clips coarse or fine fallbacks', async () => {
    const { pyramid, getBaseDependencies, rasterize } = fixture();
    const previous = await pyramid.requestTile(coord());
    getBaseDependencies.mockReturnValue({ chunkContentHashes: [hash(2)], oversizedFragmentHashes: [] });
    pyramid.invalidateRegion(targetId, layerId, mipmapTileBounds(coord()));
    const fresh = deferred<ReturnType<typeof pixels>>();
    rasterize.mockReturnValueOnce(fresh.promise);
    const pending = pyramid.requestTile(coord());
    expect(pyramid.requestTile(coord())).toBe(pending);
    expect(pyramid.evict(4)).toBe(0);
    expect(pyramid.resolveTileForDisplay(coord())[0]?.tile).toBe(previous);
    fresh.resolve(pixels(2));
    expect(pyramid.resolveTileForDisplay(coord(-1))[0]?.clipBounds).toEqual(mipmapTileBounds(coord()));
    expect((await pending)?.image).toEqual(pixels(2).image);

    const fine = coord(0, -1, -1);
    const parent = coord(-1, -1, -1);
    const coarse = await pyramid.requestTile(parent);
    pyramid.evict(5 * 4);
    expect(pyramid.resolveTileForDisplay(fine)).toEqual([{
      tile: coarse, tileBounds: mipmapTileBounds(parent), clipBounds: mipmapTileBounds(fine),
    }]);
  });

  it('does not let a superseded asynchronous raster replace a newer tile', async () => {
    const { pyramid, getBaseDependencies, rasterize } = fixture();
    const slow = deferred<ReturnType<typeof pixels>>();
    const started = deferred<void>();
    rasterize.mockImplementationOnce(() => {
      started.resolve();
      return slow.promise;
    });
    const older = pyramid.requestTile(coord());
    await started.promise;
    getBaseDependencies.mockReturnValue({ chunkContentHashes: [hash(3)], oversizedFragmentHashes: [] });
    pyramid.invalidateRegion(targetId, layerId, mipmapTileBounds(coord()));
    const newer = await pyramid.requestTile(coord());
    slow.resolve(pixels(3));
    expect(await older).toBeUndefined();
    expect(pyramid.resolveTileForDisplay(coord())[0]?.tile).toBe(newer);
  });

  it('skips coarse levels below 64 strokes and avoids rasterizing empty overview branches', async () => {
    let strokeCount = 50;
    const { pyramid, downsample, rasterize } = fixture({
      getStrokeCount: () => strokeCount,
      getBaseDependencies: ({ tx, ty }) => ({ chunkContentHashes: tx === 0 && ty === 0 ? [hash(1)] : [], oversizedFragmentHashes: [] }),
    });
    expect(shouldBuildCoarseMipmaps(63)).toBe(false);
    expect(shouldBuildCoarseMipmaps(64)).toBe(true);
    expect(await pyramid.requestTile(coord(-6))).toBeUndefined();
    expect(rasterize).not.toHaveBeenCalled();
    expect(downsample).not.toHaveBeenCalled();
    await pyramid.requestTile(coord());
    strokeCount = 64;
    expect(await pyramid.requestTile(coord(-6))).toBeDefined();
    expect(rasterize).toHaveBeenCalledTimes(1);
    expect(downsample).toHaveBeenCalledTimes(6);
  });

  it('evicts normal tiles in LRU order before expensive tiles and accounts for GPU copies', async () => {
    const { pyramid, rasterize } = fixture();
    rasterize.mockReturnValueOnce({ ...pixels(1), brushKinds: ['pencil'] });
    const high = await pyramid.requestTile(coord());
    await pyramid.requestTile(coord(0, 1));
    await pyramid.requestTile(coord(0, 2));
    pyramid.resolveTileForDisplay(coord(0, 1));
    const subsystem = createMipmapMemorySubsystem(pyramid);
    expect(subsystem.getBytes()).toBe(12 * GPU_CANVAS_MEMORY_MULTIPLIER);
    expect(subsystem.evict(8, 'high', 0)).toBe(0);
    expect(subsystem.evict(8, 'high', Infinity)).toBe(8);
    expect(pyramid.resolveTileForDisplay(coord(0, 2))).toEqual([]);
    expect(pyramid.resolveTileForDisplay(coord(0, 1))).toHaveLength(1);
    expect(high?.costClass).toBe('high');
    expect(pyramid.resolveTileForDisplay(coord())[0]?.tile).toBe(high);
    expect(subsystem.getBytes()).toBe(8 * GPU_CANVAS_MEMORY_MULTIPLIER);
  });

  it('persists and reloads content-addressed records, rolling over 64 MiB without preallocation', async () => {
    const adapter = new MemoryStorage();
    const persistence = { adapter, ...identityCodec };
    const { pyramid, rasterize } = fixture({ persistence });
    expect(await adapter.listKeys()).toEqual([]);
    rasterize.mockReturnValueOnce({ ...pixels(7), brushKinds: ['watercolor'] });
    const first = await pyramid.requestTile(coord());
    const [firstPack] = await adapter.listKeys();
    expect(firstPack).toMatch(/^mipmap-pack-.+-0$/);
    adapter.nearCapacity.add(firstPack);
    await pyramid.requestTile(coord(0, 1));
    adapter.nearCapacity.clear();
    expect(await adapter.listKeys()).toEqual([firstPack, firstPack.replace(/-0$/, '-1')]);
    expect(MAX_PACK_BYTES).toBe(64 * 1024 * 1024);
    expect(adapter.appendedSizes.every((size) => size > 0 && size < 256)).toBe(true);
    expect(adapter.writes).toBe(0);

    const reopened = fixture({ persistence });
    expect(await reopened.pyramid.requestTile(coord())).toEqual(first);
    expect(reopened.rasterize).not.toHaveBeenCalled();
    await adapter.remove(firstPack);
    expect(reopened.pyramid.evict(4)).toBe(4);
    expect((await reopened.pyramid.requestTile(coord()))?.image).toEqual(pixels(1).image);
    expect(reopened.rasterize).toHaveBeenCalledTimes(1);
  });
});
