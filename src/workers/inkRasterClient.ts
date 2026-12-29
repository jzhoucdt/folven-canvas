import { maxCachedRasterGeometry, maxCachedRasterStrokes, packRasterStrokes, trimRasterCache } from './inkRaster';
import type { InkRasterMessage, InkRasterRequest, InkRasterResponse, InkRasterTileRequest } from './inkRaster';
import { canvasMemoryGovernor } from '../runtime/canvasMemoryGovernor';
import type { Stroke } from '../types/ink';

export type { InkRasterRequest, InkRasterTileRequest } from './inkRaster';

export type InkRasterDegradeReason = 'worker-unavailable' | 'offscreen-canvas-unavailable' | 'offscreen-2d-unavailable' |
  'worker-start-failed' | 'worker-error' | 'worker-message-error' | 'worker-post-failed' | 'rasterization-failed';

export interface InkRasterWorkerStats {
  thread: 'main' | 'worker';
  degraded: boolean;
  reasons: InkRasterDegradeReason[];
}

type ResolveBitmap = (bitmap: ImageBitmap | undefined) => void;
interface PendingIncremental {
  request: InkRasterTileRequest;
  resolve: ResolveBitmap;
  attempts: number;
}

const pending = new Map<number, PendingIncremental | ResolveBitmap>();
const syncedStrokes = new Map<string, Stroke>();
const syncedStrokeBytes = new Map<string, number>();
let totalSyncedBytes = 0;
let worker: Worker | null | undefined;
let reasons: InkRasterDegradeReason[] = [];
let nextId = 0;

function estimateSyncedStrokeBytes(stroke: Stroke): number {
  return 160 + stroke.points.length * 48;
}

function setSyncedStroke(stroke: Stroke): void {
  const prevBytes = syncedStrokeBytes.get(stroke.id) ?? 0;
  const nextBytes = estimateSyncedStrokeBytes(stroke);
  syncedStrokes.delete(stroke.id);
  syncedStrokes.set(stroke.id, stroke);
  syncedStrokeBytes.set(stroke.id, nextBytes);
  totalSyncedBytes += nextBytes - prevBytes;
}

function deleteSyncedStroke(strokeId: string): void {
  syncedStrokes.delete(strokeId);
  const prevBytes = syncedStrokeBytes.get(strokeId);
  if (prevBytes !== undefined) {
    syncedStrokeBytes.delete(strokeId);
    totalSyncedBytes = Math.max(0, totalSyncedBytes - prevBytes);
  }
}

function protectedPendingStrokeIds(): Set<string> {
  const protectedIds = new Set<string>();
  for (const operation of pending.values()) {
    if (typeof operation === 'function') continue;
    for (const stroke of operation.request.strokes) protectedIds.add(stroke.id);
  }
  return protectedIds;
}

function disableWorker(...errors: InkRasterDegradeReason[]): void {
  worker?.terminate();
  worker = null;
  reasons = errors;
  syncedStrokes.clear();
  syncedStrokeBytes.clear();
  totalSyncedBytes = 0;
  // 解开所有待处理瓦片，画布可以立刻使用同步栅格化路径。
  for (const operation of pending.values()) {
    if (typeof operation === 'function') operation(undefined);
    else operation.resolve(undefined);
  }
  pending.clear();
}

function trimSyncedStrokes(maxEntries = maxCachedRasterStrokes): void {
  if (syncedStrokes.size <= maxEntries) return;
  const protectedIds = protectedPendingStrokeIds();
  const limit = Math.max(maxEntries, protectedIds.size);
  if (syncedStrokes.size <= limit) return;
  const beforeSize = syncedStrokes.size;
  trimRasterCache(syncedStrokes, protectedIds, limit);
  if (syncedStrokes.size !== beforeSize) {
    for (const id of syncedStrokeBytes.keys()) {
      if (!syncedStrokes.has(id)) {
        const bytes = syncedStrokeBytes.get(id) ?? 0;
        syncedStrokeBytes.delete(id);
        totalSyncedBytes = Math.max(0, totalSyncedBytes - bytes);
      }
    }
  }
}

canvasMemoryGovernor.register({
  id: 'ink-raster-worker',
  tier: 2,
  getBytes: () => (worker ? totalSyncedBytes : 0),
  evict: (targetReductionBytes, pressure) => {
    if (!worker || syncedStrokes.size === 0 || targetReductionBytes <= 0) return 0;
    const before = totalSyncedBytes;
    const protectedIds = protectedPendingStrokeIds();
    const maxEntries = pressure === 'critical'
      ? protectedIds.size
      : Math.max(
          protectedIds.size,
          Math.floor(syncedStrokes.size * Math.max(0, 1 - targetReductionBytes / Math.max(1, before))),
        );
    const maxGeometry = pressure === 'critical' ? 0 : Math.floor(maxCachedRasterGeometry * 0.25);
    trimSyncedStrokes(maxEntries);
    try {
      worker.postMessage({ kind: 'trim', maxEntries, maxGeometry } satisfies InkRasterMessage);
    } catch {
      disableWorker('worker-post-failed');
    }
    return Math.max(0, before - totalSyncedBytes);
  },
});

function capabilityErrors(): InkRasterDegradeReason[] {
  const errors: InkRasterDegradeReason[] = [];
  if (typeof Worker !== 'function') errors.push('worker-unavailable');
  if (typeof OffscreenCanvas !== 'function') errors.push('offscreen-canvas-unavailable');
  else {
    try {
      if (!new OffscreenCanvas(1, 1).getContext('2d')) errors.push('offscreen-2d-unavailable');
    } catch {
      errors.push('offscreen-2d-unavailable');
    }
  }
  return errors;
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  const errors = capabilityErrors();
  if (errors.length) {
    disableWorker(...errors);
    return null;
  }
  try {
    worker = new Worker(new URL('./inkRaster.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<InkRasterResponse>) => {
      if (data?.kind === 'missing') {
        const operation = pending.get(data.id);
        if (!operation || typeof operation === 'function') return;
        pending.delete(data.id);
        if (operation.request.strokes.some((stroke) => syncedStrokes.get(stroke.id) !== stroke) ||
          operation.attempts >= 2 || !data.strokeIds?.length) {
          operation.resolve(undefined);
          trimSyncedStrokes();
        } else {
          operation.attempts++;
          sendIncremental(operation, new Set(data.strokeIds));
        }
        return;
      }
      if (data?.kind === 'error') {
        disableWorker('rasterization-failed');
        return;
      }
      if (data?.kind !== 'bitmap' || typeof data.bitmap?.close !== 'function') {
        disableWorker('worker-message-error');
        return;
      }
      const operation = pending.get(data.id);
      pending.delete(data.id);
      if (operation) {
        if (typeof operation === 'function') operation(data.bitmap);
        else if (operation.request.strokes.every((stroke) => syncedStrokes.get(stroke.id) === stroke)) {
          operation.resolve(data.bitmap);
        } else {
          data.bitmap.close();
          operation.resolve(undefined);
        }
      }
      else data.bitmap.close();
      trimSyncedStrokes();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      disableWorker('worker-error');
    };
    worker.onmessageerror = () => disableWorker('worker-message-error');
  } catch {
    disableWorker('worker-start-failed');
    return null;
  }
  return worker;
}

export function canRasterizeInWorker(): boolean {
  return getWorker() !== null;
}

export function rasterizeInkTileInWorker(request: InkRasterRequest): Promise<ImageBitmap | undefined> | undefined {
  const background = getWorker();
  if (!background) return undefined;
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    try {
      background.postMessage({ id, request } satisfies InkRasterMessage);
    } catch {
      pending.delete(id);
      resolve(undefined);
      disableWorker('worker-post-failed');
    }
  });
}

export function releaseRasterStrokes(removed: readonly Stroke[]): void {
  if (!worker || !syncedStrokes.size || !removed.length) return;
  const strokeIds: string[] = [];
  for (const stroke of removed) {
    if (syncedStrokes.get(stroke.id) !== stroke) continue;
    deleteSyncedStroke(stroke.id);
    strokeIds.push(stroke.id);
  }
  if (!strokeIds.length) return;
  try {
    worker.postMessage({ kind: 'delete', strokeIds } satisfies InkRasterMessage);
  } catch {
    disableWorker('worker-post-failed');
  }
}

function sendIncremental(operation: PendingIncremental, missing?: ReadonlySet<string>): void {
  if (!worker) return operation.resolve(undefined);
  const id = nextId++;
  pending.set(id, operation);
  const { tile, strokes } = operation.request;
  const changed: Stroke[] = [];
  const strokeIds: string[] = [];
  for (const stroke of strokes) {
    strokeIds.push(stroke.id);
    if (missing?.has(stroke.id) || syncedStrokes.get(stroke.id) !== stroke) changed.push(stroke);
    setSyncedStroke(stroke);
  }
  trimSyncedStrokes();
  try {
    const delta = changed.length ? packRasterStrokes(changed) : undefined;
    worker.postMessage({ kind: 'render', id, tile, strokeIds, delta } satisfies InkRasterMessage,
      delta ? [delta.points.buffer] : []);
  } catch {
    disableWorker('worker-post-failed');
  }
}

export function rasterizeInkTileIncrementally(request: InkRasterTileRequest): Promise<ImageBitmap | undefined> | undefined {
  if (!getWorker()) return undefined;
  return new Promise((resolve) => sendIncremental({ request, resolve, attempts: 0 }));
}

export function getInkRasterWorkerStats(): InkRasterWorkerStats {
  return { thread: worker ? 'worker' : 'main', degraded: reasons.length > 0, reasons: [...reasons] };
}
