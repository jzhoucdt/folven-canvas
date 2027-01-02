import { type CanvasMemoryGovernor, canvasMemoryGovernor, registerChunkGeometryMemory } from '../runtime/canvasMemoryGovernor';
import type { CanvasTargetId } from '../types/ink';
import type { ChunkStoreEngine, ChunkStoreEngineOptions } from './chunkStoreEngine';
import { isChunkedBoardEngineEnabled, subscribeChunkedBoardEngineEnabled } from './featureFlags';

export type ClientChunkStoreEngine = Pick<ChunkStoreEngine<ChunkStoreEngineOptions>,
  'targetId' | 'undoManager' | 'undo' | 'redo' | 'hasStroke' | 'getStroke' | 'editStrokes' | 'deleteStrokes' |
  'mutateStroke' | 'mutateStrokes' | 'chunkTransform' | 'hitTestPoint' | 'hitTestSegment' | 'queryRect' | 'queryLassoPolygon' |
  'selectionStrokeIds' | 'resolveSelection' | 'queryTileDrawList' | 'getTileDependencies' | 'strokeCount' |
  'currentLsn' | 'subscribeTileChanges' | 'pinSelectionChunks' | 'residency' | 'residentChunkBytes' |
  'evictResidentBytes' | 'subscribeChunkResidency' | 'headers' | 'getTotalLiveStrokeCount' | 'getChunkManifest' |
  'pinChunkManifest' | 'iterateChunkBlobs' | 'iterateChunkBatches' | 'subscribeChunkChanges' | 'restoreChunkManifest'>;

interface Registration {
  engine: ClientChunkStoreEngine;
  tail: Promise<void>;
  writeError?: unknown;
  dispose(): void;
}

const registrations = new Map<CanvasTargetId, Registration>();
const listeners = new Map<CanvasTargetId, Set<() => void>>();
const registrationListeners = new Set<(targetId: CanvasTargetId, engine?: ClientChunkStoreEngine) => void>();
const revisions = new WeakMap<Registration, number>();
let revision = 0;

function publish(targetId: CanvasTargetId): void {
  const registered = registrations.get(targetId);
  if (registered) revisions.set(registered, ++revision);
  for (const listener of listeners.get(targetId) ?? []) listener();
}

function publishRegistration(targetId: CanvasTargetId): void {
  const engine = getChunkStoreEngineForTarget(targetId);
  for (const listener of registrationListeners) listener(targetId, engine);
}

/** Attach a loaded engine for the lifetime of its workspace or account. */
export function registerChunkStoreEngine(engine: ClientChunkStoreEngine, governor: CanvasMemoryGovernor = canvasMemoryGovernor): () => void {
  const targetId = engine.targetId;
  registrations.get(targetId)?.dispose();
  let unregisterMemory: (() => void) | undefined;
  const connectMemory = () => {
    unregisterMemory?.();
    unregisterMemory = isChunkedBoardEngineEnabled() ? registerChunkGeometryMemory(governor, engine) : undefined;
  };
  connectMemory();
  const unsubscribeActivation = subscribeChunkedBoardEngineEnabled(() => {
    connectMemory();
    publish(targetId);
    publishRegistration(targetId);
  });
  const unsubscribeChanges = engine.subscribeTileChanges(() => {
    if (isChunkedBoardEngineEnabled()) publish(targetId);
  });
  const registered = {
    engine, tail: Promise.resolve(),
    dispose: () => { unsubscribeActivation(); unsubscribeChanges(); unregisterMemory?.(); },
  };
  registrations.set(targetId, registered);
  publish(targetId);
  publishRegistration(targetId);
  return () => {
    if (registrations.get(targetId) !== registered) return;
    registrations.delete(targetId);
    registered.dispose();
    publish(targetId);
    publishRegistration(targetId);
  };
}

export function clearChunkStoreEngineRegistrations(): void {
  const targets = [...registrations.keys()];
  for (const registered of registrations.values()) registered.dispose();
  registrations.clear();
  for (const target of targets) {
    publish(target);
    publishRegistration(target);
  }
}

function registration(targetId: CanvasTargetId): Registration | undefined {
  return isChunkedBoardEngineEnabled() ? registrations.get(targetId) : undefined;
}

export function getChunkStoreEngineForTarget(targetId: CanvasTargetId): ClientChunkStoreEngine | undefined {
  return registration(targetId)?.engine;
}

export function listChunkStoreEngines(): readonly ClientChunkStoreEngine[] {
  return isChunkedBoardEngineEnabled() ? [...registrations.values()].map(({ engine }) => engine) : [];
}

export function subscribeChunkStoreRegistrations(listener: (targetId: CanvasTargetId, engine?: ClientChunkStoreEngine) => void): () => void {
  registrationListeners.add(listener);
  return () => { registrationListeners.delete(listener); };
}

export function getChunkTargetRevision(targetId: CanvasTargetId): number {
  const registered = registration(targetId);
  return registered ? revisions.get(registered) ?? 0 : 0;
}

export function subscribeChunkTarget(targetId: CanvasTargetId, listener: () => void): () => void {
  let targetListeners = listeners.get(targetId);
  if (!targetListeners) {
    targetListeners = new Set();
    listeners.set(targetId, targetListeners);
  }
  targetListeners.add(listener);
  return () => {
    targetListeners.delete(listener);
    if (!targetListeners.size) listeners.delete(targetId);
  };
}

export function waitForChunkTarget(targetId: CanvasTargetId): Promise<void> {
  return registration(targetId)?.tail ?? Promise.resolve();
}

export function flushChunkTargetOperations(): Promise<void> | undefined {
  if (!registrations.size || !isChunkedBoardEngineEnabled()) return undefined;
  return Promise.all([...registrations.values()].map(async (registered) => {
    let tail: Promise<void>;
    do {
      tail = registered.tail;
      await tail;
    } while (tail !== registered.tail);
    if (registered.writeError !== undefined) throw registered.writeError;
  })).then(() => undefined);
}

/** Serialize gestures and history replay in the same order as the legacy synchronous store. */
export function enqueueChunkTargetOperation<T>(targetId: CanvasTargetId,
  operation: (engine: ClientChunkStoreEngine) => T | Promise<T>, changed = true): Promise<T | undefined> {
  const registered = registration(targetId);
  if (!registered) return Promise.resolve(undefined);
  const result = registered.tail.then(async () => {
    if (registration(targetId) !== registered) return undefined;
    const previousLsn = registered.engine.currentLsn;
    const value = await operation(registered.engine);
    if (changed && registration(targetId) === registered) {
      registered.writeError = undefined;
      if (registered.engine.currentLsn === previousLsn) publish(targetId);
    }
    return value;
  });
  registered.tail = result.then(() => undefined, (error: unknown) => {
    if (changed) {
      registered.writeError = error;
      if (registration(targetId) === registered) publish(targetId);
    }
  });
  return result;
}
