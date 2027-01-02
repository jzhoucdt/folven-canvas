/// <reference lib="webworker" />

import '../polyfills';
import { applyHostMemoryTier } from '../runtime/hostMemoryTier';
import { InkRasterCache, materializeLegacyRasterRequest, rasterizeInkTile } from './inkRaster';
import type { InkRasterMessage, InkRasterResponse } from './inkRaster';

const scope = self as unknown as DedicatedWorkerGlobalScope;
// The client sends compact limits before its first raster job when needed.
applyHostMemoryTier('standard');
const cache = new InkRasterCache();

scope.onmessage = ({ data }: MessageEvent<InkRasterMessage>) => {
  if ('kind' in data && data.kind === 'budgets') {
    applyHostMemoryTier(data.tier);
    cache.setBudgets(data.strokeEntries, data.geometryEntries);
    scope.postMessage({ kind: 'cache', id: data.id, cacheBytes: cache.getBytes() } satisfies InkRasterResponse);
    return;
  }
  if ('kind' in data && data.kind === 'delete') {
    cache.remove(data.strokeIds);
    scope.postMessage({ kind: 'cache', id: data.id, cacheBytes: cache.getBytes() } satisfies InkRasterResponse);
    return;
  }
  const id = data.id;
  let bitmap: ImageBitmap | undefined;
  try {
    if ('request' in data) {
      const legacyBitmap = rasterizeInkTile(materializeLegacyRasterRequest(data.request));
      scope.postMessage({ id, kind: 'bitmap', bitmap: legacyBitmap } satisfies InkRasterResponse, [legacyBitmap]);
      return;
    }
    const result = cache.render(data);
    result.cacheBytes = cache.getBytes();
    if (result.kind !== 'bitmap') {
      scope.postMessage(result);
      return;
    }
    bitmap = result.bitmap;
    scope.postMessage(result, [bitmap]);
  } catch {
    bitmap?.close();
    scope.postMessage({ id, kind: 'error' } satisfies InkRasterResponse);
  }
};
