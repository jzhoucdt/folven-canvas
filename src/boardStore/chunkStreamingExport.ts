import { selectionPng, type SelectionRenderOptions } from '../canvas/clipboard';
import type { PageFramePreview } from '../export/pageFramePreviews';
import { iterateSvg, type SvgExportOptions } from '../export/vectorExport';
import { resolveStrokeLayerId } from '../store/layers';
import type { BBox, CanvasTargetId, InkSelection, LayerMeta, PaperConfig, Stroke } from '../types/ink';
import type { ClientChunkStoreEngine } from './chunkClientBridge';
import type { ChunkManifest, PinnedChunkManifest } from './chunkStoreEngine';

export type ChunkExportEngine = Pick<ClientChunkStoreEngine, 'targetId' | 'getTotalLiveStrokeCount' | 'pinChunkManifest'
  | 'iterateChunkBatches' | 'iterateChunkBlobs'>;

export interface PinnedExportTarget {
  engine: ChunkExportEngine;
  pin: PinnedChunkManifest;
}

export async function withPinnedExportTargets<T>(engines: readonly ChunkExportEngine[],
  run: (targets: ReadonlyMap<CanvasTargetId, PinnedExportTarget>) => Promise<T>): Promise<T> {
  const targets = new Map<CanvasTargetId, PinnedExportTarget>();
  try {
    for (const engine of engines) {
      if (!targets.has(engine.targetId)) targets.set(engine.targetId, { engine, pin: await engine.pinChunkManifest() });
    }
    return await run(targets);
  } finally {
    await Promise.all([...targets.values()].map(({ pin }) => pin.release()));
  }
}

/** Renderers consume each batch before advancing to the next chunk. */
export interface ExportStrokeSource {
  readonly totalStrokes: number;
  batches(layerId: string, mask: boolean, bounds?: BBox): AsyncIterable<readonly Stroke[]>;
}

export function createChunkExportSource(engine: ChunkExportEngine, pin: PinnedChunkManifest,
  layers: readonly LayerMeta[], signal?: AbortSignal): ExportStrokeSource {
  const knownLayers = new Set(layers.map(({ id }) => id));
  const fallbackLayers = Object.keys(pin.manifest.layerCounts).filter((id) => !knownLayers.has(id));
  return {
    totalStrokes: pin.manifest.totalStrokes,
    async *batches(layerId, mask, bounds) {
      signal?.throwIfAborted();
      // Old raw layer IDs may map to different tool layers. Apply the same
      // resolver used for regular selections once the relevant batch is loaded.
      const layerIds = pin.manifest.layerCounts[layerId] ? [layerId, ...fallbackLayers] : fallbackLayers;
      if (!layerIds.length) return;
      for await (const { strokes } of engine.iterateChunkBatches({ pin, layerIds, bounds, evict: true })) {
        signal?.throwIfAborted();
        const matching = strokes.filter((stroke) => Boolean(stroke.shape?.maskReveal) === mask
          && resolveStrokeLayerId(stroke, layers) === layerId);
        if (matching.length) yield matching.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      }
    },
  };
}

export function mergeExportBounds(a: BBox | null, b: BBox | null): BBox | null {
  if (!a || !b) return a ?? b;
  return {
    minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY),
  };
}

export function getChunkExportBounds(manifest: ChunkManifest, layers: readonly LayerMeta[]): BBox | null {
  const visibility = new Map(layers.map(({ id, visible, opacity }) => [id, visible && opacity > 0]));
  if (![...visibility.values()].some(Boolean)) return null;
  let result: BBox | null = null;
  for (const { layerBounds } of Object.values(manifest.chunks)) {
    for (const [layerId, bounds] of Object.entries(layerBounds)) {
      if (visibility.get(layerId) !== false) result = mergeExportBounds(result, bounds);
    }
  }
  return result;
}

export interface ChunkSvgExportOptions extends SvgExportOptions {
  bounds: BBox;
  layers: readonly LayerMeta[];
  paper?: PaperConfig;
  scale?: number;
  docRefCover?: (docId: string) => string | undefined;
  pageFramePreview?: PageFramePreview;
  previewLegacyWithV2?: boolean;
}

export async function* streamChunkedSvg(engine: ChunkExportEngine, content: InkSelection,
  options: ChunkSvgExportOptions, pinned?: PinnedChunkManifest): AsyncGenerator<string> {
  const pin = pinned ?? await engine.pinChunkManifest();
  try {
    const { bounds, layers, paper, scale, docRefCover, pageFramePreview, previewLegacyWithV2 } = options;
    yield* iterateSvg(content, bounds, paper, scale, layers, docRefCover, pageFramePreview, previewLegacyWithV2,
      options, createChunkExportSource(engine, pin, layers, options.signal));
  } finally {
    if (!pinned) await pin.release();
  }
}

export async function streamChunkedTileExport(engine: ChunkExportEngine, content: InkSelection,
  options: SelectionRenderOptions & { bounds: BBox; layers: readonly LayerMeta[] }, pinned?: PinnedChunkManifest): Promise<Blob> {
  const pin = pinned ?? await engine.pinChunkManifest();
  try {
    return await selectionPng(content, {
      ...options,
      strokeSource: createChunkExportSource(engine, pin, options.layers, options.signal),
    });
  } finally {
    if (!pinned) await pin.release();
  }
}

