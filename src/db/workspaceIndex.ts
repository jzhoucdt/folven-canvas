import { useEffect } from 'react';
import { deferDuringWritingFreeze, isWritingFrozen } from '../runtime/writingFreeze';
import { type FtsEntry, handwritingFtsEntries, markdownFtsEntry, replaceTargetFts } from './ftsIndex';
import { inkDb } from './inkDb';
import { streamTargetStrokes } from './strokeChunkStore';
import { getStrokeChunkManager } from '../store/strokeChunkManager';
import { getIncrementalStrokeChanges, useInkStore } from '../store/useInkStore';
import type { CanvasTargetId, Stroke } from '../types/ink';

export const FTS_INDEX_DEBOUNCE_MS = 2500;
export const FTS_INDEX_MAX_WAIT_MS = 3000;

type FtsSource = 'markdown' | 'handwriting';

interface PendingIndex {
  key: string;
  targetId: CanvasTargetId;
  source: FtsSource;
  debounceTimer?: ReturnType<typeof setTimeout>;
  maxWaitTimer?: ReturnType<typeof setTimeout>;
  cancelDeferred?: () => void;
  running: boolean;
  pendingRerun: boolean;
}

export function useWorkspaceIndex(ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const pending = new Map<string, PendingIndex>();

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
      void (async () => {
        const current = useInkStore.getState();
        let entries: FtsEntry[];
        if (state.source === 'markdown') {
          const notes = current.notesByTarget[state.targetId] ?? await inkDb.notes.where('targetId').equals(state.targetId).toArray();
          entries = notes.map(markdownFtsEntry);
        } else {
          let strokes = getStrokeChunkManager(inkDb).isTargetChunked(state.targetId)
            ? undefined
            : current.strokesByTarget[state.targetId];
          if (!strokes) {
            const streamed: Stroke[] = [];
            await streamTargetStrokes(inkDb, state.targetId, (stroke) => {
              streamed.push(stroke);
            });
            // Overlay any in-memory resident strokes (including unflushed edits).
            const resident = current.strokesByTarget[state.targetId];
            if (resident?.length) {
              const byId = new Map(streamed.map((s) => [s.id, s]));
              for (const s of resident) byId.set(s.id, s);
              strokes = [...byId.values()];
            } else {
              strokes = streamed;
            }
          }
          entries = handwritingFtsEntries(state.targetId, strokes);
        }
        if (!disposed) await replaceTargetFts(state.targetId, state.source, entries);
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
    return () => {
      disposed = true;
      unsubscribe();
      for (const state of pending.values()) {
        if (state.debounceTimer) clearTimeout(state.debounceTimer);
        if (state.maxWaitTimer) clearTimeout(state.maxWaitTimer);
        state.cancelDeferred?.();
      }
      pending.clear();
    };
  }, [ready]);
}
