import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { getChunkStoreEngineForTarget, getChunkTargetRevision, subscribeChunkTarget } from '../boardStore/chunkClientBridge';
import { FCHK_CHUNK_SIZE } from '../boardStore/fchkCodec';
import type { CanvasTargetId, Stroke } from '../types/ink';
import { transformSelectionStroke, type Camera, type Matrix } from './geometry';

const empty: Stroke[] = [];

export function useChunkViewport(targetId: CanvasTargetId, camera: Camera, width: number, height: number, hidden: boolean) {
  const subscribe = useCallback((listener: () => void) => subscribeChunkTarget(targetId, listener), [targetId]);
  const snapshot = useCallback(() => getChunkTargetRevision(targetId), [targetId]);
  const revision = useSyncExternalStore(subscribe, snapshot, snapshot);
  const engine = getChunkStoreEngineForTarget(targetId);
  const [view, setView] = useState<{ engine: typeof engine; rows: Stroke[] }>();
  const previewTransform = useCallback((ids: readonly string[], matrix: Matrix, scaleStrokeWidth = false) => {
    if (!engine || !ids.length) return;
    const selected = new Set(ids);
    const now = Date.now();
    setView((current) => {
      if (current?.engine !== engine) return current;
      // Keep the final preview in the render index while the chunks are written.
      return { engine, rows: current.rows.map((stroke) => selected.has(stroke.id)
        ? transformSelectionStroke(stroke, matrix, { scaleStrokeWidth, now }) : stroke) };
    });
  }, [engine]);
  const cell = FCHK_CHUNK_SIZE;
  const minX = Math.floor((-camera.x - 128) / camera.zoom / cell) * cell;
  const minY = Math.floor((-camera.y - 128) / camera.zoom / cell) * cell;
  const maxX = Math.ceil((-camera.x + width + 128) / camera.zoom / cell) * cell;
  const maxY = Math.ceil((-camera.y + height + 128) / camera.zoom / cell) * cell;
  useEffect(() => {
    if (!engine || !revision || hidden || !width || !height) {
      setView(undefined);
      return;
    }
    let active = true;
    void Promise.resolve(engine.queryRect({ minX, minY, maxX, maxY })).then((rows) => {
      if (active && getChunkTargetRevision(targetId) === revision) setView({ engine, rows });
    }).catch((error: unknown) => console.error('Chunk board viewport query failed', error));
    return () => { active = false; };
  }, [engine, hidden, width, height, minX, minY, maxX, maxY, revision, targetId]);
  return { engine, strokes: view?.engine === engine ? view?.rows ?? empty : empty, previewTransform };
}
