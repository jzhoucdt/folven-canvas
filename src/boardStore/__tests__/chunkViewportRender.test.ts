import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strokeBounds, transformSelectionStroke, translate } from '../../canvas/geometry';
import { ChunkLiveInkHandoff } from '../../canvas/liveInk';
import { buildStrokeOutlineV2 } from '../../engine/v2';
import {
  CanvasMemoryGovernor,
  MAIN_CHUNK_GEOMETRY_MAX_BYTES,
  WORKER_CHUNK_GEOMETRY_MAX_BYTES,
} from '../../runtime/canvasMemoryGovernor';
import { useInkStore } from '../../store/useInkStore';
import type { BBox, CanvasTargetId, Stroke, StrokePoint } from '../../types/ink';
import { getOpticalTier, setOpticalTier } from '../../ui/glass/glassEngine';
import { getChunkStoreEngineForTarget, registerChunkStoreEngine, waitForChunkTarget } from '../chunkClientBridge';
import { readChunkSnapshot } from '../chunkSnapshot';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import { ChunkViewportRenderer } from '../chunkViewportRenderer';
import { readFchkRow } from '../fchkCodec';
import { setChunkedBoardEngineEnabledForTests } from '../featureFlags';
import { type MipmapCompositeLayer, mipmapTileBounds } from '../merkleMipmap';
import type { ChunkStorageAdapter } from '../storageAdapter';
import { STAMP_ATLAS_BYTES, type StampStroke } from '../webgl2StampRenderer';

const targetId: CanvasTargetId = 'board:chunk-viewport';
const tile = (tx = 0, level = 0, layerId = 'ink') => ({ targetId, layerId, level, tx, ty: 0 });
const ink: MipmapCompositeLayer = { id: 'ink', visible: true, opacity: 1 };
const MiB = 1024 * 1024;
const releaseFixtures: (() => void)[] = [];

function line(id: string, {
  x = 100, y = 100, to = x + 16, layerId = ink.id, kind = 'gel', createdAt = 1,
}: { x?: number; y?: number; to?: number; layerId?: string; kind?: StampStroke['brush']['kind']; createdAt?: number } = {}): Stroke {
  const points = [x, to].map((pointX, index) => ({ x: pointX, y, pressure: 0.55, tiltX: 0, tiltY: 0, timestamp: 20 + index * 7 }));
  const brush = { id: kind, name: kind, kind, size: 4, color: '#426782', opacity: kind === 'highlighter' ? 0.4 : 1, smoothing: 0 } as Stroke['brush'];
  return {
    id, targetId, layerId, brush, points, bbox: strokeBounds({ brush, points }),
    createdAt, updatedAt: createdAt, cluster_id: null, dirty: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function storage() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const read = vi.fn(async (key: string) => files.get(key)?.slice());
  const adapter: ChunkStorageAdapter = {
    read,
    async writeAtomic(key, bytes) { files.set(key, bytes.slice()); },
    async remove(key) { files.delete(key); },
  };
  return { adapter, files, read };
}

class RecordedPath {
  readonly vertices: number[][] = [];

  moveTo(...point: number[]) { this.vertices.push(point); }
  lineTo(...point: number[]) { this.vertices.push(point); }
  quadraticCurveTo(...point: number[]) { this.vertices.push(point); }
  ellipse(...point: number[]) { this.vertices.push(point); }
  closePath() {}
}

type Composite = { source: RecordingCanvas; opacity: number; blendMode: GlobalCompositeOperation; rect: number[] };

class RecordingContext {
  globalAlpha = 1;
  globalCompositeOperation: GlobalCompositeOperation = 'source-over';
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  readonly operations: ('clear' | 'draw')[] = [];
  private saved: { opacity: number; blendMode: GlobalCompositeOperation }[] = [];

  constructor(readonly canvas: RecordingCanvas) {}

  save() { this.saved.push({ opacity: this.globalAlpha, blendMode: this.globalCompositeOperation }); }
  restore() {
    const state = this.saved.pop();
    if (state) {
      this.globalAlpha = state.opacity;
      this.globalCompositeOperation = state.blendMode;
    }
  }
  beginPath() {}
  closePath() {}
  moveTo() {}
  lineTo() {}
  arc() {}
  clip() {}
  translate() {}
  scale() {}
  setLineDash() {}
  resetTransform() {}
  getTransform() { return { a: 1, b: 0 }; }
  setTransform = vi.fn();
  rect = vi.fn();
  fillRect = vi.fn();
  fill = vi.fn<(path?: RecordedPath, rule?: CanvasFillRule) => void>();
  stroke = vi.fn<(path?: RecordedPath) => void>();
  clearRect = vi.fn<CanvasRenderingContext2D['clearRect']>(() => { this.operations.push('clear'); });
  drawImage = vi.fn((source: RecordingCanvas, ...rect: number[]): Composite => {
    this.operations.push('draw');
    return { source, opacity: this.globalAlpha, blendMode: this.globalCompositeOperation, rect };
  });
}

function testGl() {
  const resource = () => ({});
  const noop = () => undefined;
  return {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    TEXTURE_2D_ARRAY: 0x8c1a, RGBA8: 0x8058, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601, CLAMP_TO_EDGE: 0x812f, ARRAY_BUFFER: 0x8892, FLOAT: 0x1406, STREAM_DRAW: 0x88e0,
    BLEND: 0x0be2, ONE: 1, ONE_MINUS_SRC_ALPHA: 0x0303, COLOR_BUFFER_BIT: 0x4000, TRIANGLE_STRIP: 5, NO_ERROR: 0,
    createShader: resource, shaderSource: noop, compileShader: noop, getShaderParameter: () => true, deleteShader: noop,
    createProgram: resource, attachShader: noop, linkProgram: noop, getProgramParameter: () => true, deleteProgram: noop,
    createVertexArray: resource, bindVertexArray: noop, deleteVertexArray: noop,
    createBuffer: resource, bindBuffer: noop, deleteBuffer: noop,
    createTexture: resource, activeTexture: noop, bindTexture: noop, deleteTexture: noop, getUniformLocation: resource,
    useProgram: noop, uniform1i: noop, uniform2f: noop, uniform4f: noop,
    enableVertexAttribArray: noop, vertexAttribPointer: noop, vertexAttribDivisor: noop,
    getError: () => 0, texParameteri: noop, texImage3D: vi.fn(),
    enable: noop, blendFunc: noop, clearColor: noop, clear: noop, viewport: noop,
    bufferData: noop, drawArraysInstanced: vi.fn(), isContextLost: vi.fn(() => false),
  };
}

class RecordingCanvas extends EventTarget {
  readonly ctx = new RecordingContext(this);

  constructor(public width: number, public height: number, private readonly gl?: ReturnType<typeof testGl>) {
    super();
  }

  getContext = vi.fn((type: string) => type === '2d' ? this.ctx : type === 'webgl2' ? this.gl ?? null : null);
}

function fixture(engine: ConstructorParameters<typeof ChunkViewportRenderer>[0], width = 256, height = 256, governor = new CanvasMemoryGovernor()) {
  const output = new RecordingCanvas(width, height);
  const gl = testGl();
  const gpu = new RecordingCanvas(1, 1, gl);
  const tiles: RecordingCanvas[] = [];
  const createStampCanvas = vi.fn((width: number, height: number) => {
    gpu.width = width;
    gpu.height = height;
    return gpu as unknown as OffscreenCanvas;
  });
  const renderer = new ChunkViewportRenderer(engine, {
    governor,
    createCanvas(width, height) {
      const canvas = new RecordingCanvas(width, height);
      tiles.push(canvas);
      return canvas as unknown as OffscreenCanvas;
    },
    stampOptions: { createCanvas: createStampCanvas, recoveryBackoffMs: 0 },
  });
  releaseFixtures.push(() => renderer.dispose());
  const render = (zoom = 1, layers: readonly MipmapCompositeLayer[] = [ink], x = 0, y = 0,
    presentWhen?: readonly { bounds: BBox; layerId: string; lsn: number }[]) => renderer.render(
    output.ctx as unknown as CanvasRenderingContext2D,
    { camera: { x, y, zoom }, dpr: 1, layers, darkPaper: false, presentWhen },
  );
  return { output, tiles, gl, gpu, createStampCanvas, renderer, render };
}

function resetComposite({ ctx }: RecordingCanvas) {
  ctx.operations.length = 0;
  ctx.drawImage.mockClear();
  ctx.clearRect.mockClear();
}

function assertNoWhiteFrame({ ctx }: RecordingCanvas) {
  if (ctx.operations.includes('clear')) expect(ctx.operations.at(-1)).toBe('draw');
}

async function renderReady(view: ReturnType<typeof fixture>, zoom = 1, layers = [ink]) {
  view.render(zoom, layers);
  await view.renderer.whenIdle();
  resetComposite(view.output);
  view.render(zoom, layers);
}

beforeEach(() => {
  vi.stubGlobal('Path2D', RecordedPath);
});

afterEach(() => {
  for (const release of releaseFixtures.splice(0).reverse()) release();
  setChunkedBoardEngineEnabledForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('chunk-backed viewport rendering', () => {
  it('updates layer visibility, opacity, and blend using the same cached layer rasters', async () => {
    const engine = new ChunkStoreEngine({ targetId });
    await engine.createStrokes([line('pen'), line('wash', { layerId: 'wash', y: 125 })]);
    const view = fixture(engine);
    const wash: MipmapCompositeLayer = { id: 'wash', visible: true, opacity: 0.7, blendMode: 'multiply' };
    await renderReady(view, 1, [ink, wash]);
    const initial = view.output.ctx.drawImage.mock.results.map(({ value }) => value);
    expect(initial).toMatchObject([{ opacity: 1, blendMode: 'source-over' }, { opacity: 0.7, blendMode: 'multiply' }]);
    expect(view.output.ctx.operations).toEqual(['clear', 'draw', 'draw']);
    expect(view.renderer.stats().rasterizedTiles).toBe(2);

    resetComposite(view.output);
    view.render(1, [{ ...ink, visible: false }, { ...wash, opacity: 0.28, blendMode: 'screen' }]);
    await view.renderer.whenIdle();
    expect(view.output.ctx.drawImage.mock.results.map(({ value }) => value)).toMatchObject([
      { source: initial[1].source, opacity: 0.28, blendMode: 'screen' },
    ]);
    expect(view.output.ctx.operations).toEqual(['clear', 'draw']);
    expect(view.renderer.stats().rasterizedTiles).toBe(2);

    resetComposite(view.output);
    view.render(1, [ink, wash]);
    expect(view.output.ctx.drawImage.mock.results.map(({ value }) => value.source)).toEqual(initial.map(({ source }) => source));
    expect(view.renderer.stats().rasterizedTiles).toBe(2);

    const edited = line('wash', { layerId: 'wash', y: 140 });
    await engine.mutateStroke(edited.id, { points: edited.points });
    await renderReady(view, 1, [ink, wash]);
    expect(view.output.ctx.drawImage.mock.results[0].value.source).toBe(initial[0].source);
    expect(view.output.ctx.drawImage.mock.results[1].value.source).not.toBe(initial[1].source);
    expect(view.renderer.stats().rasterizedTiles).toBe(3);
  });

  it('uses both hysteresis thresholds and keeps the prior image through continuous and stepped zoom', async () => {
    const engine = new ChunkStoreEngine({ targetId });
    await engine.createStrokes(Array.from({ length: 64 }, (_, index) => line(`zoom-${index}`, { x: 20 + index, y: 25 })));
    const view = fixture(engine);
    await renderReady(view);
    expect(view.renderer.stats().selectedLevel).toBe(0);
    for (const [logZoom, level] of [[-0.59, 0], [-0.61, -1], [-0.45, -1], [-0.41, -1], [-0.39, 0], [-2.1, -2], [0, 0]]) {
      resetComposite(view.output);
      view.render(2 ** logZoom);
      expect(view.renderer.stats().selectedLevel).toBe(level);
      assertNoWhiteFrame(view.output);
      await view.renderer.whenIdle();
      resetComposite(view.output);
      view.render(2 ** logZoom);
      expect(view.output.ctx.drawImage).toHaveBeenCalled();
      assertNoWhiteFrame(view.output);
    }
    expect(view.renderer.stats().coarseTilesBuilt).toBeGreaterThan(0);
  });

  it('keeps an unloaded tile distinct from a known empty tile and retains stale pixels during revalidation', async () => {
    const { adapter, files, read } = storage();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    const pen = line('cold');
    await engine.createStroke(pen);
    engine.evictAllResident();
    const cold = deferred<Uint8Array<ArrayBuffer> | undefined>();
    read.mockImplementationOnce(() => cold.promise);
    const view = fixture(engine, 2300, 140);
    view.render();
    expect(view.renderer.tileState(tile())).toBe('unloaded');
    await vi.waitFor(() => expect(view.renderer.tileState(tile(1))).toBe('empty'));
    expect(view.renderer.tileState(tile())).toBe('unloaded');
    cold.resolve([...files.values()][0]);
    await view.renderer.whenIdle();
    resetComposite(view.output);
    view.render();
    expect(view.renderer.tileState(tile())).toBe('ready');
    const previous = view.output.ctx.drawImage.mock.results[0].value.source;

    await engine.mutateStroke(pen.id, { brush: { ...pen.brush, color: '#654321' } });
    engine.evictAllResident();
    const refresh = deferred<Uint8Array<ArrayBuffer> | undefined>();
    read.mockImplementationOnce(() => refresh.promise);
    resetComposite(view.output);
    view.render();
    expect(view.renderer.tileState(tile())).toBe('stale');
    expect(view.output.ctx.operations.slice(0, 2)).toEqual(['clear', 'draw']);
    expect(view.output.ctx.clearRect.mock.calls.filter(([x]) => x === 0)).toEqual([[0, 0, 2048, 140]]);
    expect(view.output.ctx.drawImage.mock.results[0].value.source).toBe(previous);

    refresh.resolve([...files.values()][0]);
    await view.renderer.whenIdle();
    resetComposite(view.output);
    view.render();
    expect(view.renderer.tileState(tile())).toBe('ready');
    expect(view.output.ctx.drawImage.mock.results[0].value.source).not.toBe(previous);
    expect(view.output.ctx.operations.slice(0, 2)).toEqual(['clear', 'draw']);
    expect(view.output.ctx.clearRect.mock.calls.filter(([x]) => x === 0)).toEqual([[0, 0, 2048, 140]]);
  });

  it('clips oversized highlighter coverage to each tile and draws the sorted union exactly once per tile', async () => {
    const engine = new ChunkStoreEngine({ targetId });
    const marker = line('marker', { kind: 'highlighter', to: 2300, createdAt: 2 });
    await engine.createStrokes([marker, line('z'), line('a'), line('right', { x: 2200 }), line('other', { layerId: 'wash' })]);
    const query = vi.spyOn(engine, 'queryTileDrawList');
    const view = fixture(engine, 2350, 140);
    await renderReady(view);
    expect(query.mock.calls.map(([bounds, layers]) => [Object.values(bounds).map((value) => value || 0), layers])).toEqual([
      [Object.values(mipmapTileBounds(tile())), [ink.id]],
      [Object.values(mipmapTileBounds(tile(1))), [ink.id]],
    ]);
    expect(query.mock.results.map(({ value }) => (value as Stroke[]).map(({ id }) => id))).toEqual([
      ['a', 'z', marker.id], ['right', marker.id],
    ]);
    expect(view.output.ctx.drawImage).toHaveBeenCalledTimes(2);
    const [left, right] = view.output.ctx.drawImage.mock.results.map(({ value }) => value);
    const [leftX, , leftWidth] = left.rect.slice(-4);
    const [rightX, , rightWidth] = right.rect.slice(-4);
    expect(leftX + leftWidth).toBe(2048);
    expect(rightX).toBe(2048);
    expect(rightX + rightWidth).toBeLessThanOrEqual(2350);
    const leftPaint = left.source.ctx.fill.mock.calls.length + left.source.ctx.stroke.mock.calls.length;
    const rightPaint = right.source.ctx.fill.mock.calls.length + right.source.ctx.stroke.mock.calls.length;
    expect([leftPaint, rightPaint]).toEqual([3, 2]);
  });

  it.each(['watercolor', 'pencil', 'charcoal'] as const)('lazily draws visible %s with instanced WebGL2', async (kind) => {
    const engine = new ChunkStoreEngine({ targetId });
    await engine.createStroke(line(kind, { kind }));
    const view = fixture(engine);
    expect(view.createStampCanvas).not.toHaveBeenCalled();
    await renderReady(view, 1, [{ ...ink, visible: false }]);
    expect(view.createStampCanvas).not.toHaveBeenCalled();
    await renderReady(view);
    expect(view.gpu.getContext).toHaveBeenCalledExactlyOnceWith('webgl2', {
      alpha: true, antialias: false, premultipliedAlpha: true,
    });
    expect(view.gl.drawArraysInstanced).toHaveBeenCalledOnce();
    expect(view.gl.texImage3D).toHaveBeenCalledOnce();
    expect(view.renderer.stats().stamp).toMatchObject({ activeBackend: 'webgl2', atlasAllocatedBytes: STAMP_ATLAS_BYTES });
  });

  it('collapses coarse textured ink without creating a WebGL context, then recovers repeatedly at native level', async () => {
    const engine = new ChunkStoreEngine({ targetId });
    const textures = (['watercolor', 'pencil', 'charcoal'] as const).map((kind) => line(kind, { kind }));
    await engine.createStrokes([...textures, ...Array.from({ length: 61 }, (_, index) => line(`solid-${index}`))]);
    const view = fixture(engine);
    await renderReady(view, 0.35);
    expect(view.renderer.stats()).toMatchObject({ selectedLevel: -1, displayLevel: -1, stampBytes: 0 });
    expect(view.renderer.stats().coarseTilesBuilt).toBeGreaterThan(0);
    expect(view.createStampCanvas).not.toHaveBeenCalled();
    expect(view.gl.drawArraysInstanced).not.toHaveBeenCalled();
    expect(view.tiles.some(({ ctx }) => ctx.fill.mock.calls.length > 0 && ctx.stroke.mock.calls.length >= 2)).toBe(true);

    await renderReady(view);
    expect(view.gl.drawArraysInstanced).toHaveBeenCalledTimes(3);
    expect(view.renderer.stats().stamp?.atlasAllocatedBytes).toBe(STAMP_ATLAS_BYTES);
    for (const cycle of [1, 2]) {
      view.gl.isContextLost.mockReturnValue(true);
      const loss = new Event('webglcontextlost', { cancelable: true });
      view.gpu.dispatchEvent(loss);
      expect(loss.defaultPrevented).toBe(true);
      expect(view.renderer.stats().stamp?.atlasAllocatedBytes).toBe(0);
      await engine.mutateStroke(textures[0].id, { brush: { ...textures[0].brush, color: cycle === 1 ? '#112233' : '#123456' } });
      resetComposite(view.output);
      view.render();
      assertNoWhiteFrame(view.output);
      await view.renderer.whenIdle();
      expect(view.renderer.stats().stamp).toMatchObject({ activeBackend: 'webgl2-recovering', contextLossCount: cycle });
      expect(view.renderer.stats().stamp?.fallbackDrawCount).toBeGreaterThanOrEqual(cycle * 3);

      view.gl.isContextLost.mockReturnValue(false);
      view.gpu.dispatchEvent(new Event('webglcontextrestored'));
      await renderReady(view);
      expect(view.renderer.stats().stamp).toMatchObject({
        activeBackend: 'webgl2', contextRestoreCount: cycle, atlasAllocatedBytes: STAMP_ATLAS_BYTES,
      });
      expect(view.gl.texImage3D).toHaveBeenCalledTimes(cycle + 1);
    }
  });

  it('keeps the frozen live stroke until its Mode 1 commit is presented at the matching LSN', async () => {
    const { adapter, files } = storage();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    setChunkedBoardEngineEnabledForTests(true);
    useInkStore.setState(useInkStore.getInitialState(), true);
    releaseFixtures.push(registerChunkStoreEngine(engine));
    const base = line('v2', { kind: 'fountain', layerId: 'tool:fountain' });
    const layer = { ...ink, id: base.layerId };
    const points: StrokePoint[] = Array.from({ length: 40 }, (_, index) => ({
      x: (10000 + 113 * index) / 100,
      y: (10000 + index * index) / 100,
      pressure: (571 + index) / 1000,
      tiltX: 4.1,
      tiltY: -0.2,
      timestamp: 40 + index * 7,
    }));
    const engineVersion = 2;
    const stroke: Stroke = {
      ...base, points, engineVersion, pointerType: 'pen', pressureGamma: 1,
      bbox: strokeBounds({ brush: base.brush, points, engineVersion }),
    };
    const view = fixture(engine);
    const handoff = new ChunkLiveInkHandoff();
    const finish = handoff.retain(stroke);
    const tryClear = () => handoff.acknowledge(({ bbox, layerId }, lsn) => view.renderer.acknowledges(bbox, layerId, lsn));
    const commit = vi.fn(finish);
    expect(useInkStore.getState().addStroke(stroke, layer.id, commit)).toBe(true);
    expect(handoff.strokes).toEqual([stroke]);
    expect(commit).not.toHaveBeenCalled();
    expect(handoff.acknowledge(() => true)).toBe(false);
    await waitForChunkTarget(targetId);
    const lsn = engine.currentLsn;
    expect(lsn).toBeGreaterThan(0);
    expect(commit).toHaveBeenCalledExactlyOnceWith(lsn);
    expect(tryClear()).toBe(false);
    const bytes = [...files.values()][0];
    const { live } = readChunkSnapshot(bytes);
    expect(live.header.lsn).toBe(BigInt(lsn));
    expect(readFchkRow(live, 0).mode).toBe(1);
    const persisted = await engine.getStroke(stroke.id);
    expect(persisted?.points).toEqual(stroke.points);
    const preview = buildStrokeOutlineV2(stroke.points, stroke.brush, 1, { pointerType: 'pen', isFinal: false });
    const committed = buildStrokeOutlineV2(persisted!.points, persisted!.brush, 1, { pointerType: 'pen', isFinal: true });
    expect(committed.outlineSubpaths).toEqual(preview.outlineSubpaths);

    view.render(1, [layer]);
    await view.renderer.whenIdle();
    expect(handoff.strokes).toEqual([stroke]);
    expect(tryClear()).toBe(false);
    const coverage = [{ bounds: stroke.bbox, layerId: stroke.layerId, lsn }];
    expect(view.render(1, [layer], 0, 0, coverage)).toBe(true);
    expect(tryClear()).toBe(true);
    expect(view.renderer.acknowledges(stroke.bbox, stroke.layerId, lsn + 1)).toBe(false);
    expect(handoff.strokes).toEqual([]);
  });

  it('pins both sides of a selection transform before committing and holds the prior frame until both are ready', async () => {
    const { adapter } = storage();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    const selected = line('selection');
    const destination = line('existing', { x: 2200 });
    await engine.createStrokes([selected, destination]);
    const view = fixture(engine, 2350, 180);
    await renderReady(view);
    const matrix = translate(2100, 0);
    const next = transformSelectionStroke(selected, matrix, { now: 2 });
    const affected = [selected, next].map(({ layerId, bbox: bounds }) => ({ layerId, bounds }));
    const releaseChunks = engine.pinSelectionChunks([selected], [next]);
    const releaseTiles = view.renderer.pinCoverage(affected);
    try {
      expect(view.renderer.stats().pinnedRegions).toBe(2);
      expect(engine.residentChunkCount).toBe(2);
      expect(engine.evictResidentBytes(Infinity)).toBe(0);
      const pinRead = vi.spyOn(adapter, 'read');
      await engine.chunkTransform([selected.id], { matrix });
      expect(pinRead).not.toHaveBeenCalled();
      const coverage = affected.map((region) => ({ ...region, lsn: engine.currentLsn }));
      resetComposite(view.output);
      expect(view.render(1, [ink], 0, 0, coverage)).toBe(false);
      expect(view.output.ctx.clearRect).not.toHaveBeenCalled();
      await view.renderer.whenIdle();
      expect(view.render(1, [ink], 0, 0, coverage)).toBe(true);
      assertNoWhiteFrame(view.output);
      expect(view.renderer.tileState(tile())).toBe('empty');
      expect(view.renderer.tileState(tile(1))).toBe('ready');
      expect(coverage.every(({ bounds, layerId, lsn }) => view.renderer.acknowledges(bounds, layerId, lsn))).toBe(true);
    } finally {
      releaseTiles();
      releaseChunks();
    }
    expect(view.renderer.stats().pinnedRegions).toBe(0);
    expect(engine.evictResidentBytes(Infinity)).toBeGreaterThan(0);
    expect((await engine.getStroke(selected.id))?.points).toEqual(next.points);
  });

  it('reports bounded main and worker geometry LRUs plus stamp atlas and target bytes with specular optics', async () => {
    const governor = new CanvasMemoryGovernor({ softBudgetBytes: 220 * MiB, hardBudgetBytes: 320 * MiB });
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
    setOpticalTier('specular', { source: 'user' });
    setChunkedBoardEngineEnabledForTests(true);
    const { adapter } = storage();
    const main = new ChunkStoreEngine({ targetId, adapter, maxResidentChunks: 2 });
    const workerId: CanvasTargetId = 'board:chunk-viewport-worker';
    const workerStorage = storage();
    const worker = new ChunkStoreEngine({ targetId: workerId, adapter: workerStorage.adapter, residency: 'worker', maxResidentChunks: 2 });
    releaseFixtures.push(registerChunkStoreEngine(main, governor), registerChunkStoreEngine(worker, governor));
    const strokes = [line('pencil', { kind: 'pencil' }), line('middle', { x: 1200 }), line('right', { x: 2200 })];
    await main.createStrokes(strokes);
    await worker.createStrokes(strokes.map((stroke) => ({ ...stroke, targetId: workerId })));
    await worker.getStroke('middle');
    expect(workerStorage.read).not.toHaveBeenCalled();
    await worker.getStroke('pencil');
    await worker.getStroke('middle');
    expect(workerStorage.read).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/-0,0-\d+$/));
    await worker.getStroke('right');
    expect(workerStorage.read.mock.calls).toEqual([[expect.stringMatching(/-0,0-\d+$/)], [expect.stringMatching(/-2,0-\d+$/)]]);
    const view = fixture(main, 256, 256, governor);
    await renderReady(view);
    const snapshot = governor.snapshot();
    expect(main.residentChunkCount).toBe(2);
    expect(worker.residentChunkCount).toBe(2);
    expect(MAIN_CHUNK_GEOMETRY_MAX_BYTES).toBe(32 * MiB);
    expect(WORKER_CHUNK_GEOMETRY_MAX_BYTES).toBe(16 * MiB);
    expect(snapshot.subsystems['ink-chunk-geometry-main'].bytes).toBe(main.residentChunkBytes);
    expect(snapshot.subsystems['ink-chunk-geometry-worker'].bytes).toBe(worker.residentChunkBytes);
    expect(main.residentChunkBytes).toBeLessThanOrEqual(MAIN_CHUNK_GEOMETRY_MAX_BYTES);
    expect(worker.residentChunkBytes).toBeLessThanOrEqual(WORKER_CHUNK_GEOMETRY_MAX_BYTES);
    expect(view.renderer.stats().stampBytes).toBe(STAMP_ATLAS_BYTES + view.gpu.width * view.gpu.height * 4);
    expect(Object.values(snapshot.subsystems).some(({ bytes }) => bytes === view.renderer.stats().stampBytes)).toBe(true);
    governor.setBudgets(0, 0);
    expect(governor.snapshot().totalBytes).toBeLessThan(snapshot.totalBytes);
    expect(getOpticalTier()).toBe('specular');
  });

  it('activates only a registered chunk target and keeps a 50-stroke board under the small-canvas limits', async () => {
    const { adapter, files } = storage();
    const engine = new ChunkStoreEngine({ targetId, adapter });
    setChunkedBoardEngineEnabledForTests(false);
    releaseFixtures.push(registerChunkStoreEngine(engine));
    expect(getChunkStoreEngineForTarget(targetId)).toBeUndefined();
    setChunkedBoardEngineEnabledForTests(true);
    expect(getChunkStoreEngineForTarget(targetId)).toBe(engine);
    expect(getChunkStoreEngineForTarget('board:chunk-viewport-unregistered')).toBeUndefined();
    await engine.createStrokes(Array.from({ length: 50 }, (_, index) => line(`tiny-${index}`, { x: 20 + index * 3, y: 30 })));
    const view = fixture(engine);
    await renderReady(view);
    expect(view.output.ctx.drawImage).toHaveBeenCalledOnce();
    expect(view.renderer.stats()).toMatchObject({ selectedLevel: 0, displayLevel: 0, stampBytes: 0, coarseTilesBuilt: 0 });
    await renderReady(view, 0.35);
    expect(view.renderer.stats()).toMatchObject({ selectedLevel: -1, displayLevel: 0, stampBytes: 0, coarseTilesBuilt: 0 });
    expect(view.createStampCanvas).not.toHaveBeenCalled();
    expect(view.gpu.getContext).not.toHaveBeenCalled();
    expect(view.gl.texImage3D).not.toHaveBeenCalled();
    expect([...files.values()].reduce((bytes, file) => bytes + file.byteLength, 0)).toBeLessThan(32 * 1024);
  });
});
