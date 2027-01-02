import { useEffect } from 'react';
import {
  type ClientChunkStoreEngine, getChunkStoreEngineForTarget, listChunkStoreEngines, subscribeChunkStoreRegistrations,
} from '../boardStore/chunkClientBridge';
import { synchronizeChunkFts } from '../boardStore/chunkFtsIndex';
import { deferDuringWritingFreeze, isWritingFrozen } from '../runtime/writingFreeze';
import { type FtsEntry, handwritingFtsEntries, markdownFtsEntry, replaceTargetFts } from './ftsIndex';
import { inkDb } from './inkDb';
import { getIncrementalStrokeChanges, useInkStore } from '../store/useInkStore';
import type { CanvasTargetId } from '../types/ink';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { enqueueLegacyStrokeIdsForCleanup } from './legacyStrokeCleanup';

export const FTS_INDEX_DEBOUNCE_MS = 2500;
export const FTS_INDEX_MAX_WAIT_MS = 15_000;

type FtsSource = 'markdown' | 'handwriting' | 'chunk-handwriting';

interface PendingIndex {
  key: string;
  targetId: CanvasTargetId;
  source: FtsSource;
  debounceTimer?: ReturnType<typeof setTimeout>;
  maxWaitTimer?: ReturnType<typeof setTimeout>;
  cancelDeferred?: () => void;
  running: boolean;
  pendingRerun: boolean;
  initializeChunks?: boolean;
  chunkKeys?: Set<string>;
}

export function useWorkspaceIndex(ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const pending = new Map<string, PendingIndex>();
    const chunkSubscriptions = new Map<CanvasTargetId, () => void>();

    const maybeDelete = (state: PendingIndex) => {
      if (state.running || state.pendingRerun || state.debounceTimer || state.maxWaitTimer || state.cancelDeferred) return;
      if (pending.get(state.key) === state) pending.delete(state.key);
    };

    const clearWaitTimers = (state: PendingIndex) => {
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      if (state.maxWaitTimer) clearTimeout(state.maxWaitTimer);
      state.debounceTimer = undefined;
      state.maxWaitTimer = undefined;
    };

    const runRebuild = (state: PendingIndex) => {
      if (disposed || state.running) return;
      state.running = true;
      const interrupted = () => {
        if (isWritingFrozen()) state.pendingRerun = true;
        return disposed || state.pendingRerun;
      };
      void (async () => {
        if (state.source === 'chunk-handwriting') {
          const engine = getChunkStoreEngineForTarget(state.targetId);
          if (!engine) return;
          const { initializeChunks, chunkKeys } = state;
          state.initializeChunks = false;
          state.chunkKeys = undefined;
          let committed = false;
          try {
            committed = await synchronizeChunkFts(engine, {
              keys: initializeChunks ? undefined : chunkKeys,
              shouldContinue: () => !interrupted() && getChunkStoreEngineForTarget(state.targetId) === engine,
            });
            if (!committed && getChunkStoreEngineForTarget(state.targetId) === engine) state.pendingRerun = true;
          } finally {
            if (!committed) {
              state.initializeChunks ||= initializeChunks;
              if (chunkKeys) {
                state.chunkKeys ??= new Set();
                for (const key of chunkKeys) state.chunkKeys.add(key);
              }
            }
          }
          return;
        }
        const shouldContinue = () => !interrupted() &&
          (state.source !== 'handwriting' || !getChunkStoreEngineForTarget(state.targetId));
        if (!shouldContinue()) return;
        const current = useInkStore.getState();
        let entries: FtsEntry[];
        if (state.source === 'markdown') {
          const notes = current.notesByTarget[state.targetId] ?? await inkDb.notes.where('targetId').equals(state.targetId).toArray();
          if (!shouldContinue()) return;
          entries = notes.map(markdownFtsEntry);
        } else {
          let strokes = current.strokesByTarget[state.targetId];
          if (!strokes) {
            const streamed: typeof current.strokesByTarget[typeof state.targetId] = [];
            const legacyIds: string[] = [];
            await inkDb.strokes.where('targetId').equals(state.targetId).each((stroke) => {
              if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
              streamed.push(stripLegacyTranscriptionStrokeIds(stroke));
            });
            if (!shouldContinue()) return;
            if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(inkDb, legacyIds);
            strokes = streamed;
          }
          entries = handwritingFtsEntries(state.targetId, strokes);
        }
        if (shouldContinue()) await replaceTargetFts(state.targetId, state.source, entries, inkDb, shouldContinue);
      })().catch(console.error).finally(() => {
        state.running = false;
        if (disposed) return;
        if (state.pendingRerun) {
          clearWaitTimers(state);
          state.pendingRerun = false;
          requestRun(state);
        }
        maybeDelete(state);
      });
    };

    const requestRun = (state: PendingIndex) => {
      if (disposed) return;
      const frozen = isWritingFrozen();
      const task = () => {
        state.cancelDeferred = undefined;
        if (disposed) return;
        if (state.running) {
          state.pendingRerun = true;
          return;
        }
        runRebuild(state);
      };
      const cancel = deferDuringWritingFreeze(`fts:${state.key}`, task);
      state.cancelDeferred = frozen ? cancel : undefined;
      if (!frozen) maybeDelete(state);
    };

    const trigger = (state: PendingIndex) => {
      clearWaitTimers(state);
      if (state.cancelDeferred) {
        state.cancelDeferred();
        state.cancelDeferred = undefined;
      }
      requestRun(state);
    };

    const startWaitCycle = (state: PendingIndex) => {
      const debounceTimer = setTimeout(() => {
        if (state.debounceTimer === debounceTimer) trigger(state);
      }, FTS_INDEX_DEBOUNCE_MS);
      const maxWaitTimer = setTimeout(() => {
        if (state.maxWaitTimer === maxWaitTimer) trigger(state);
      }, FTS_INDEX_MAX_WAIT_MS);
      state.debounceTimer = debounceTimer;
      state.maxWaitTimer = maxWaitTimer;
    };

    const schedule = (targetId: CanvasTargetId, source: FtsSource) => {
      if (disposed) return;
      const key = `${source}:${targetId}`;
      let state = pending.get(key);
      if (!state) {
        state = { key, targetId, source, running: false, pendingRerun: false };
        pending.set(key, state);
      }
      if (state.cancelDeferred) {
        state.cancelDeferred();
        state.cancelDeferred = undefined;
      }
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      state.debounceTimer = undefined;
      if (!state.maxWaitTimer) {
        startWaitCycle(state);
      } else {
        const debounceTimer = setTimeout(() => {
          if (state.debounceTimer === debounceTimer) trigger(state);
        }, FTS_INDEX_DEBOUNCE_MS);
        state.debounceTimer = debounceTimer;
      }
      return state;
    };

    const watchChunkEngine = (targetId: CanvasTargetId, engine?: ClientChunkStoreEngine) => {
      chunkSubscriptions.get(targetId)?.();
      chunkSubscriptions.delete(targetId);
      if (!engine) return;
      const initial = schedule(targetId, 'chunk-handwriting');
      if (initial) initial.initializeChunks = true;
      chunkSubscriptions.set(targetId, engine.subscribeChunkChanges((keys) => {
        const state = schedule(targetId, 'chunk-handwriting');
        if (!state) return;
        state.chunkKeys ??= new Set();
        for (const key of keys) state.chunkKeys.add(key);
      }));
    };

    const update: Parameters<typeof useInkStore.subscribe>[0] = (state, previous) => {
      if (!previous.hydrated && state.hydrated) return;
      const evicted = previous.hydratedWorkspaceIds.some((id) => !state.hydratedWorkspaceIds.includes(id));
      const refresh = (targets: string[]) => new Set(targets as CanvasTargetId[]);
      if (state.notesByTarget !== previous.notesByTarget) {
        for (const id of refresh([...Object.keys(state.notesByTarget), ...Object.keys(previous.notesByTarget)])) {
          if (state.notesByTarget[id] === previous.notesByTarget[id]) continue;
          if (evicted && !state.notesByTarget[id]) continue;
          schedule(id, 'markdown');
        }
      }
      if (state.strokesByTarget !== previous.strokesByTarget) {
        for (const id of refresh([...Object.keys(state.strokesByTarget), ...Object.keys(previous.strokesByTarget)])) {
          if (getChunkStoreEngineForTarget(id)) continue;
          if (state.strokesByTarget[id] === previous.strokesByTarget[id]) continue;
          if (evicted && !state.strokesByTarget[id]) continue;
          const before = previous.strokesByTarget[id] ?? [];
          const after = state.strokesByTarget[id] ?? [];
          const delta = getIncrementalStrokeChanges(previous.strokesByTarget[id], after);
          if (!delta.changed) continue;
          if (delta.recorded && delta.removed.length === 0 && delta.inserted.length > 0
            && delta.inserted.every((stroke) => !stroke.transcription)) continue;
          if (before.every((stroke) => !stroke.transcription) && after.every((stroke) => !stroke.transcription)) continue;
          schedule(id, 'handwriting');
        }
      }
    };
    const unsubscribe = useInkStore.subscribe(update);
    const unsubscribeChunks = subscribeChunkStoreRegistrations(watchChunkEngine);
    for (const engine of listChunkStoreEngines()) watchChunkEngine(engine.targetId, engine);
    return () => {
      disposed = true;
      unsubscribe();
      unsubscribeChunks();
      for (const disconnect of chunkSubscriptions.values()) disconnect();
      chunkSubscriptions.clear();
      for (const state of pending.values()) {
        if (state.debounceTimer) clearTimeout(state.debounceTimer);
        if (state.maxWaitTimer) clearTimeout(state.maxWaitTimer);
        state.cancelDeferred?.();
      }
      pending.clear();
    };
  }, [ready]);
}
