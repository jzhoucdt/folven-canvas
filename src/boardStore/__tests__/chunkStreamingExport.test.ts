import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { assertLegacyInkosV1StrokeLimit, LEGACY_INKOS_V1_STROKE_CEILING, LegacyInkosV1StrokeLimitError,
  makeChunkedWorkspacePackage, makeInkOSPackage, readInkOSPackage } from '../../export/backupFormat';
import { exportDocuments, type ExportOptions } from '../../export/exportEngine';
import { createDefaultLayers } from '../../store/layers';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { InkDocument, Stroke } from '../../types/ink';
import { registerChunkStoreEngine } from '../chunkClientBridge';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import { streamChunkedSvg, streamChunkedTileExport } from '../chunkStreamingExport';
import { setChunkedBoardEngineEnabledForTests } from '../featureFlags';

const targetId = 'board:chunk-export';
const layers = createDefaultLayers();
const bounds = { minX: 0, minY: 90, maxX: 3072, maxY: 110 };
const document: InkDocument = {
  id: 'chunk-export', title: 'Chunk export', kind: 'board', folderId: null, tags: [], starred: false, pinned: false,
  trashedAt: null, coverDataUrl: null, sourceSha256: null, pageCount: 0, syncState: 'local-only',
  readingState: { page: 1, scrollY: 0, zoom: 1, cameraX: 0, cameraY: 0, scratchpadOpen: false, scratchpadSplitRatio: .4 },
  lastOpenedAt: 1, createdAt: 1, updatedAt: 1,
};
const options: ExportOptions = { mode: 'canvas', format: 'svg', canvasScope: 'content', pageScope: 'all', padding: 0,
  scale: 1, paper: false, scratchpad: false, range: '' };

function line(id: string, x: number, color: string, endX = x + 10): Stroke {
  return {
    id, targetId, layerId: 'tool:gel', brush: { id: 'gel', name: 'Gel', kind: 'gel', color, size: 2, opacity: 1, smoothing: 0 },
    points: [x, endX].map((pointX, timestamp) => ({ x: pointX, y: 100, pressure: .5, tiltX: 0, tiltY: 0, timestamp })),
    bbox: { minX: x - 1, minY: 99, maxX: endX + 1, maxY: 101 }, createdAt: 1, updatedAt: 1, cluster_id: null, dirty: false,
  };
}

function setupEngine() {
  const files = new Map<string, Uint8Array>();
  const read = vi.fn(async (key: string) => files.get(key)?.slice());
  const engine = new ChunkStoreEngine({ targetId, adapter: {
    read,
    async writeAtomic(key: string, payload: Uint8Array) { files.set(key, payload.slice()); },
    async remove(key: string) { files.delete(key); },
  } });
  const allStrokes = vi.spyOn(engine, 'getAllStrokes').mockImplementation(() => { throw new Error('Full-board materialization'); });
  const drawList = vi.spyOn(engine, 'queryTileDrawList').mockImplementation(() => { throw new Error('Unbounded tile draw list'); });
  return { engine, read, allStrokes, drawList };
}

afterEach(async () => {
  setChunkedBoardEngineEnabledForTests(undefined);
  useInkStore.setState(useInkStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (inkDb.isOpen()) await inkDb.delete();
});

describe('chunk-backed streaming export', () => {
  it('yields SVG geometry lazily from the pinned revision after eviction and writes oversized ink once', async () => {
    const { engine, read, allStrokes } = setupEngine();
    await engine.createStrokes([line('wide', 100, '#123456', 2200), line('far', 2300, '#654321')]);
    expect(engine.oversizedIndex.size).toBe(1);
    engine.evictAllResident();
    const svg = streamChunkedSvg(engine, emptySelection, { bounds, layers });
    const header = await svg.next();
    expect(header.value).toMatch(/^<svg/);
    expect(read).not.toHaveBeenCalled();

    // Edits after opening the SVG keep their own revision, including changes
    // in a chunk the generator has not reached yet.
    await engine.deleteStroke('far');
    engine.evictAllResident();
    read.mockClear();
    let markup = String(header.value);
    for await (const part of svg) {
      markup += part;
      expect(engine.residentChunkCount).toBe(0);
    }
    expect(markup.match(/#123456/g)).toHaveLength(1);
    expect(markup.match(/#654321/g)).toHaveLength(1);
    expect(read).toHaveBeenCalled();
    expect(allStrokes).not.toHaveBeenCalled();
  });

  it('loads only tile candidates and draws an oversized home once per intersecting tile', async () => {
    const { engine, read, allStrokes, drawList } = setupEngine();
    await engine.createStrokes([line('wide', 100, '#123456', 2200), line('far', 2300, '#654321'), line('outside', 4200, '#ff00ff')]);
    engine.evictAllResident();
    let tileX = 0;
    const context = {
      setTransform() {}, clearRect() {}, save() {}, restore() {}, scale() {},
      translate(x: number) { tileX = -x; },
      getImageData(_x: number, _y: number, width: number, height: number) {
        return { data: new Uint8ClampedArray(width * height * 4) };
      },
    };
    vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
    const draws: [number, string][] = [];
    const png = await streamChunkedTileExport(engine, emptySelection, { bounds, layers, scale: 1, padding: 0,
      maxTileWidth: 1024, drawStroke(_context, stroke) {
        draws.push([Math.abs(tileX), stroke.id]);
        expect(engine.residentChunkCount).toBe(0);
      } });
    expect(png.type).toBe('image/png');
    expect(draws).toEqual([[0, 'wide'], [1024, 'wide'], [2048, 'far'], [2048, 'wide']]);
    expect(read.mock.calls.every(([key]) => !key.includes('4,0'))).toBe(true);
    expect(allStrokes).not.toHaveBeenCalled();
    expect(drawList).not.toHaveBeenCalled();
  });

  it('enforces Decision D from live metadata before pinning or reading any chunk', async () => {
    const { engine, read, allStrokes } = setupEngine();
    const count = vi.spyOn(engine, 'getTotalLiveStrokeCount').mockReturnValue(LEGACY_INKOS_V1_STROKE_CEILING + 1);
    const pin = vi.spyOn(engine, 'pinChunkManifest');
    const backup = { document, content: emptySelection, layers };
    const exportBackup = () => makeInkOSPackage(backup, { chunkEngines: [engine] });
    await expect(exportBackup()).rejects.toBeInstanceOf(LegacyInkosV1StrokeLimitError);
    await expect(exportBackup()).rejects.toThrow(/200,000.*请使用 v1\.1 分块归档导出[\s\S]*Use v1\.1 chunked archive export/);
    expect(pin).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(() => assertLegacyInkosV1StrokeLimit(LEGACY_INKOS_V1_STROKE_CEILING)).not.toThrow();

    count.mockReturnValue(LEGACY_INKOS_V1_STROKE_CEILING);
    await engine.createStroke(line('under-limit', 100, '#123456'));
    engine.evictAllResident();
    const bytes = await exportBackup();
    expect((await readInkOSPackage(bytes)).content.strokes.map(({ id }) => id)).toEqual(['under-limit']);
    expect(allStrokes).not.toHaveBeenCalled();
  });

  it('routes normal exports to chunk storage, excludes stale legacy rows and offers a chunk archive', async () => {
    const { engine, read, allStrokes } = setupEngine();
    setChunkedBoardEngineEnabledForTests(true);
    const unregister = registerChunkStoreEngine(engine);
    try {
      useInkStore.setState({ documents: [document], layers });
      await inkDb.documents.put(document);
      await inkDb.strokes.put(line('stale', 100, '#ff0000'));
      await engine.createStroke(line('stored', 100, '#123456'));
      engine.evictAllResident();
      const svg = await exportDocuments([document], options);
      const markup = await svg.blob.text();
      expect(markup).toContain('#123456');
      expect(markup).not.toContain('#ff0000');

      const count = vi.spyOn(engine, 'getTotalLiveStrokeCount').mockReturnValue(LEGACY_INKOS_V1_STROKE_CEILING);
      const compatible = await exportDocuments([document], { ...options, mode: 'inkos' });
      expect((await readInkOSPackage(compatible.blob)).content.strokes.map(({ id }) => id)).toEqual(['stored']);
      count.mockReturnValue(LEGACY_INKOS_V1_STROKE_CEILING + 1);
      read.mockClear();
      await expect(exportDocuments([document], { ...options, mode: 'inkos' })).rejects.toBeInstanceOf(LegacyInkosV1StrokeLimitError);
      expect(read).not.toHaveBeenCalled();
      const archive = await exportDocuments([document], { ...options, mode: 'inkos', backupFormat: 'chunked' });
      const zip = await JSZip.loadAsync(await archive.blob.arrayBuffer(), { checkCRC32: true });
      const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
      expect(manifest).toMatchObject({ schemaVersion: '1.1', strokes: [], chunkTargets: [{ targetId, totalStrokes: 1 }] });
      expect(await zip.file('chunks/0/0,0.fchk')!.async('uint8array')).toHaveLength(manifest.chunkTargets[0].chunks['0,0'].bytes);
      expect(allStrokes).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('writes ZIP64 directory records past the classic entry limit', async () => {
    const { engine } = setupEngine();
    const manifest = engine.getChunkManifest();
    const mockEngine = {
      ...engine,
      getTotalLiveStrokeCount: () => 65_535,
      pinChunkManifest: async () => ({ manifest, release: async () => {} }),
      iterateChunkBatches: engine.iterateChunkBatches.bind(engine),
      async *iterateChunkBlobs() {
        const bytes = Uint8Array.of(5);
        for (let i = 0; i < 65_534; i++) yield { chunkKey: `${i},0`, contentHash: 'hash', bytes };
      },
    };
    const archive = await makeChunkedWorkspacePackage({ document: { ...document, workspace: resolveStudyWorkspace(document, [document]) },
      childDocs: [], content: emptySelection, spatialLinks: [] }, new Map(), [mockEngine]);
    const footer = new DataView(await archive.slice(-98).arrayBuffer());
    expect(footer.getUint32(0, true)).toBe(0x06064b50);
    expect(footer.getBigUint64(32, true)).toBe(65_535n);
    expect(footer.getUint32(56, true)).toBe(0x07064b50);
    expect(footer.getUint32(76, true)).toBe(0x06054b50);
  });
});
