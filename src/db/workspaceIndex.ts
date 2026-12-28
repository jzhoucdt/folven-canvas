import { useEffect } from 'react';
import { deferDuringWritingFreeze } from '../runtime/writingFreeze';
import { handwritingFtsEntries, markdownFtsEntry, replaceTargetFts } from './ftsIndex';
import { inkDb } from './inkDb';
import { streamTargetStrokes } from './strokeChunkStore';
import { getStrokeChunkManager } from '../store/strokeChunkManager';
import { getIncrementalStrokeChanges, useInkStore } from '../store/useInkStore';
import type { CanvasTargetId, Stroke } from '../types/ink';

export function useWorkspaceIndex(ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    const pending = new Map<string, () => void>();
    const schedule = (targetId: CanvasTargetId, source: 'markdown' | 'handwriting') => {
      const key = `${source}:${targetId}`;
      pending.get(key)?.();
      const rebuild = () => {
        void (async () => {
          const current = useInkStore.getState();
          let entries;
          if (source === 'markdown') {
            const notes = current.notesByTarget[targetId] ?? await inkDb.notes.where('targetId').equals(targetId).toArray();
            entries = notes.map(markdownFtsEntry);
          } else {
            let strokes = getStrokeChunkManager(inkDb).isTargetChunked(targetId)
              ? undefined
              : current.strokesByTarget[targetId];
            if (!strokes) {
              const streamed: Stroke[] = [];
              await streamTargetStrokes(inkDb, targetId, (stroke) => {
                streamed.push(stroke);
              });
              // Overlay any in-memory resident strokes (including unflushed edits).
              const resident = current.strokesByTarget[targetId];
              if (resident?.length) {
                const byId = new Map(streamed.map((s) => [s.id, s]));
                for (const s of resident) byId.set(s.id, s);
                strokes = [...byId.values()];
              } else {
                strokes = streamed;
              }
            }
            entries = handwritingFtsEntries(targetId, strokes);
          }
          if (pending.get(key) === cancel) await replaceTargetFts(targetId, source, entries);
        })().catch(console.error).finally(() => {
          if (pending.get(key) === cancel) pending.delete(key);
        });
      };
      let cancelDeferred: (() => void) | undefined;
      const timer = setTimeout(() => {
        cancelDeferred = deferDuringWritingFreeze(`fts:${key}`, rebuild);
      }, 2500);
      const cancel = () => {
        clearTimeout(timer);
        cancelDeferred?.();
      };
      pending.set(key, cancel);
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
      unsubscribe();
      for (const cancel of pending.values()) cancel();
      pending.clear();
    };
  }, [ready]);
}
