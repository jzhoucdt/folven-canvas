import { estimateRasterStrokeBytes, packLegacyRasterRequest, packRasterStrokes } from './inkRaster';
import type { InkRasterMessage, InkRasterRequest, InkRasterResponse, InkRasterTileRequest, RasterCacheBytes } from './inkRaster';
import { strokeGeometryCache } from '../canvas/strokeGeometryCache';
import { canvasMemoryGovernor } from '../runtime/canvasMemoryGovernor';
import { getHostMemoryBudgets, getHostMemoryTier, subscribeHostMemoryTier } from '../runtime/hostMemoryTier';
import { isStrokeMetadataOnlyUpdate } from '../sync/strokeMetadataPatch';
import { isWritingFrozen } from '../runtime/writingFreeze';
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
interface SyncedStrokeRecord {
  reference?: WeakRef<Stroke>;
  visual?: {
    points: WeakRef<Stroke['points']>;
    brush: WeakRef<Stroke['brush']>;
    bbox: WeakRef<Stroke['bbox']>;
    snappedShape?: WeakRef<NonNullable<Stroke['snappedShape']>>;
    rulerSnap?: WeakRef<NonNullable<Stroke['rulerSnap']>>;
    shape?: WeakRef<NonNullable<Stroke['shape']>>;
    engineVersion: Stroke['engineVersion'];
    pointerType: Stroke['pointerType'];
    pressureGamma: Stroke['pressureGamma'];
  };
  bytes: number;
}

const syncedStrokes = new Map<string, SyncedStrokeRecord>();
let syncedRecordBytes = 0;
let workerBytes: RasterCacheBytes = { strokeBytes: 0, geometryBytes: 0 };
let workerBytesReported = false;
let worker: Worker | null | undefined;
let reasons: InkRasterDegradeReason[] = [];
let nextId = 0;

const CLIENT_SYNCED_RECORD_BYTES = 256;

function totalRasterMemoryBytes(): number {
  const clientBytes = syncedStrokes.size * CLIENT_SYNCED_RECORD_BYTES;
  const strokeBytes = workerBytesReported ? workerBytes.strokeBytes : syncedRecordBytes;
  return clientBytes + strokeBytes + workerBytes.geometryBytes;
}

function setSyncedStroke(stroke: Stroke): void {
  const prev = syncedStrokes.get(stroke.id);
  const nextBytes = estimateRasterStrokeBytes(stroke);
  if (prev) {
    syncedRecordBytes = Math.max(0, syncedRecordBytes - prev.bytes);
    syncedStrokes.delete(stroke.id);
  }
  syncedRecordBytes += nextBytes;
  syncedStrokes.set(stroke.id, {
    ...(typeof WeakRef === 'function' ? {
      reference: new WeakRef(stroke),
      visual: { points: new WeakRef(stroke.points), brush: new WeakRef(stroke.brush), bbox: new WeakRef(stroke.bbox),
        engineVersion: stroke.engineVersion, pointerType: stroke.pointerType, pressureGamma: stroke.pressureGamma,
        ...(stroke.snappedShape ? { snappedShape: new WeakRef(stroke.snappedShape) } : {}),
        ...(stroke.rulerSnap ? { rulerSnap: new WeakRef(stroke.rulerSnap) } : {}),
        ...(stroke.shape ? { shape: new WeakRef(stroke.shape) } : {}) },
    } : {}),
    bytes: nextBytes,
  });
}

function touchSyncedStroke(strokeId: string): void {
  const existing = syncedStrokes.get(strokeId);
  if (!existing) return;
  syncedStrokes.delete(strokeId);
  syncedStrokes.set(strokeId, existing);
}

function deleteSyncedStroke(strokeId: string): void {
  const bytes = syncedStrokes.get(strokeId)?.bytes ?? 0;
  if (!syncedStrokes.delete(strokeId)) return;
  syncedRecordBytes = Math.max(0, syncedRecordBytes - bytes);
  workerBytes = { strokeBytes: Math.max(0, workerBytes.strokeBytes - bytes),
    geometryBytes: workerBytes.geometryBytes };
}

function isSyncedStroke(stroke: Stroke): boolean {
  const record = syncedStrokes.get(stroke.id);
  if (!record) return false;
  const synced = record.reference?.deref();
  if (synced) return isStrokeMetadataOnlyUpdate(synced, stroke);
  const visual = record.visual;
  if (!visual) return false;
  return Object.is(visual.points.deref(), stroke.points) && Object.is(visual.brush.deref(), stroke.brush) &&
    Object.is(visual.bbox.deref(), stroke.bbox) && Object.is(visual.engineVersion, stroke.engineVersion) &&
    Object.is(visual.pointerType, stroke.pointerType) && Object.is(visual.pressureGamma, stroke.pressureGamma) &&
    Object.is(visual.snappedShape?.deref(), stroke.snappedShape) && Object.is(visual.rulerSnap?.deref(), stroke.rulerSnap) &&
    Object.is(visual.shape?.deref(), stroke.shape);
}

function deleteWorkerStrokes(strokeIds: string[]): void {
  if (!worker || !strokeIds.length) return;
  try {
    worker.postMessage({ kind: 'delete', id: nextId++, strokeIds } satisfies InkRasterMessage);
  } catch {
    disableWorker('worker-post-failed');
  }
}

function updateWorkerBytes(bytes?: RasterCacheBytes): void {
  if (bytes) {
    workerBytes = bytes;
    workerBytesReported = true;
    if (totalRasterMemoryBytes() > 48 * 1024 * 1024) canvasMemoryGovernor.scheduleIdleTrim();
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

export function getInkRasterWorkerMemoryBytes(): RasterCacheBytes {
  if (syncedStrokes.size === 0 && workerBytes.strokeBytes === 0 && workerBytes.geometryBytes === 0) {
    return { strokeBytes: 0, geometryBytes: 0 };
  }
  return {
    strokeBytes: syncedStrokes.size * CLIENT_SYNCED_RECORD_BYTES + (workerBytesReported ? workerBytes.strokeBytes : syncedRecordBytes),
    geometryBytes: workerBytes.geometryBytes,
  };
}

export function trimRasterWorkerIdle(targetBytes: number, deadlineMs: number): number {
  if (!worker || isWritingFrozen()) return 0;
  const before = totalRasterMemoryBytes();
  const target = Math.max(0, targetBytes);
  if (before <= target) return 0;
  const protectedIds = protectedPendingStrokeIds();
  const ids: string[] = [];
  let remaining = before;
  let checked = 0;
  for (const [id, record] of syncedStrokes) {
    if (remaining <= target || ((checked++ & 63) === 0 && performance.now() >= deadlineMs)) break;
    if (protectedIds.has(id) || strokeGeometryCache.isStrokePinned(id)) continue;
    remaining -= record.bytes + CLIENT_SYNCED_RECORD_BYTES;
    ids.push(id);
    deleteSyncedStroke(id);
  }
  deleteWorkerStrokes(ids);
  return Math.max(0, before - remaining);
}

function disableWorker(...errors: InkRasterDegradeReason[]): void {
  worker?.terminate();
  worker = null;
  reasons = errors;
  syncedStrokes.clear();
  syncedRecordBytes = 0;
  workerBytes = { strokeBytes: 0, geometryBytes: 0 };
  workerBytesReported = false;
  // 解开所有待处理瓦片，画布可以立刻使用同步栅格化路径。
  for (const operation of pending.values()) {
    if (typeof operation === 'function') operation(undefined);
    else operation.resolve(undefined);
  }
  pending.clear();
}

function trimSyncedStrokes(maxEntries = getHostMemoryBudgets().workerStrokes): void {
  if (syncedStrokes.size <= maxEntries) return;
  const protectedIds = protectedPendingStrokeIds();
  const limit = Math.max(maxEntries, protectedIds.size);
  if (syncedStrokes.size <= limit) return;
  const removed: string[] = [];
  for (const id of syncedStrokes.keys()) {
    if (syncedStrokes.size <= limit) break;
    if (protectedIds.has(id)) continue;
    deleteSyncedStroke(id);
    removed.push(id);
  }
  deleteWorkerStrokes(removed);
}

function sendWorkerBudgets(background: Worker): void {
  const { workerStrokes, workerGeometry } = getHostMemoryBudgets();
  background.postMessage({ kind: 'budgets', id: nextId++, tier: getHostMemoryTier(), strokeEntries: workerStrokes,
    geometryEntries: workerGeometry } satisfies InkRasterMessage);
}

subscribeHostMemoryTier(() => {
  if (!worker) return;
  trimSyncedStrokes();
  if (!worker) return;
  try {
    sendWorkerBudgets(worker);
  } catch {
    disableWorker('worker-post-failed');
  }
});

canvasMemoryGovernor.register({
  id: 'ink-raster-worker',
  tier: 2,
  getBytes: () => (worker ? totalRasterMemoryBytes() : 0),
  idleTrim: { targetBytes: 48 * 1024 * 1024, evictToBytes: (targetBytes, deadlineMs) => trimRasterWorkerIdle(targetBytes, deadlineMs) },
  evict: (targetReductionBytes, _pressure, deadlineMs) => {
    if (!worker || syncedStrokes.size === 0 || targetReductionBytes <= 0) return 0;
    const before = totalRasterMemoryBytes();
    const protectedIds = protectedPendingStrokeIds();
    const strokeIds: string[] = [];
    let bytes = before;
    let checked = 0;
    for (const id of syncedStrokes.keys()) {
      if (before - bytes >= targetReductionBytes || ((checked++ & 63) === 0 && performance.now() >= deadlineMs)) break;
      if (protectedIds.has(id) || strokeGeometryCache.isStrokePinned(id)) continue;
      bytes -= (syncedStrokes.get(id)?.bytes ?? 0) + CLIENT_SYNCED_RECORD_BYTES;
      deleteSyncedStroke(id);
      strokeIds.push(id);
    }
    deleteWorkerStrokes(strokeIds);
    return Math.max(0, before - bytes);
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
    worker = new Worker(new URL('./inkRaster.worker.ts', import.meta.url));
    worker.onmessage = ({ data }: MessageEvent<InkRasterResponse>) => {
      updateWorkerBytes(data?.cacheBytes);
      if (data?.kind === 'cache') return;
      if (data?.kind === 'missing') {
        const operation = pending.get(data.id);
        if (!operation || typeof operation === 'function') return;
        pending.delete(data.id);
        if (operation.request.strokes.some((stroke) => !isSyncedStroke(stroke)) ||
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
        else if (operation.request.strokes.every(isSyncedStroke)) {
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
    if (getHostMemoryTier() === 'compact') sendWorkerBudgets(worker);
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
      background.postMessage({ id, request: packLegacyRasterRequest(request) } satisfies InkRasterMessage);
    } catch {
      pending.delete(id);
      resolve(undefined);
      disableWorker('worker-post-failed');
    }
  });
}

export function releaseRasterStrokes(removed: readonly Stroke[], protectViewports = false): void {
  if (!worker || !syncedStrokes.size || !removed.length) return;
  const strokeIds: string[] = [];
  for (const stroke of removed) {
    if ((protectViewports && strokeGeometryCache.isStrokePinned(stroke.id)) || !syncedStrokes.has(stroke.id)) continue;
    deleteSyncedStroke(stroke.id);
    strokeIds.push(stroke.id);
  }
  deleteWorkerStrokes(strokeIds);
}

function sendIncremental(operation: PendingIncremental, missing?: ReadonlySet<string>): void {
  if (!worker) {
    operation.resolve(undefined);
    return;
  }
  const id = nextId++;
  pending.set(id, operation);
  const { tile, strokes } = operation.request;
  const changed: Stroke[] = [];
  const strokeIds: string[] = [];
  for (const stroke of strokes) {
    strokeIds.push(stroke.id);
    if (missing?.has(stroke.id) || !isSyncedStroke(stroke)) {
      changed.push(stroke);
      setSyncedStroke(stroke);
    } else {
      touchSyncedStroke(stroke.id);
    }
  }
  if (totalRasterMemoryBytes() > 48 * 1024 * 1024) canvasMemoryGovernor.scheduleIdleTrim();
  trimSyncedStrokes();
  try {
    const delta = changed.length ? packRasterStrokes(changed) : undefined;
    const transfer: Transferable[] = [];
    if (delta) {
      if (delta.points.byteLength) transfer.push(delta.points.buffer);
      if (delta.compactPoints?.byteLength) transfer.push(delta.compactPoints.buffer);
      if (delta.compactPoints64?.byteLength) transfer.push(delta.compactPoints64.buffer);
    }
    worker.postMessage({ kind: 'render', id, tile, strokeIds, delta } satisfies InkRasterMessage, transfer);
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
