import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { type ClientChunkStoreEngine, getChunkStoreEngineForTarget, getChunkTargetRevision, subscribeChunkTarget } from '../boardStore/chunkClientBridge';
import { FCHK_CHUNK_SIZE } from '../boardStore/fchkCodec';
import type { CanvasTargetId, Stroke } from '../types/ink';
import { transformSelectionStroke, type Camera, type Matrix } from './geometry';

const empty: Stroke[] = [];

interface SelectionPreview {
  readonly engine: ClientChunkStoreEngine;
  readonly replacements: ReadonlyMap<string, Stroke>;
  readonly lsn?: number;
}

export function useChunkViewport(targetId: CanvasTargetId, camera: Camera, width: number, height: number, hidden: boolean) {
  const subscribe = useCallback((listener: () => void) => subscribeChunkTarget(targetId, listener), [targetId]);
  const snapshot = useCallback(() => getChunkTargetRevision(targetId), [targetId]);
  const revision = useSyncExternalStore(subscribe, snapshot, snapshot);
  const engine = getChunkStoreEngineForTarget(targetId);
  const [view, setView] = useState<{ engine: ClientChunkStoreEngine; rows: Stroke[]; lsn: number }>();
  const [previews, setPreviews] = useState<ReadonlyMap<symbol, SelectionPreview>>(() => new Map());
  const strokes = useMemo(() => {
    if (!view || view.engine !== engine) return empty;
    let rows = view.rows;
    for (const preview of previews.values()) {
      if (preview.engine !== engine || (preview.lsn !== undefined && preview.lsn <= view.lsn)) continue;
      rows = rows.map((stroke) => preview.replacements.get(stroke.id) ?? stroke);
    }
    return rows;
  }, [engine, previews, view]);
  const previewTransform = useCallback((ids: readonly string[], matrix: Matrix, scaleStrokeWidth = false) => {
    if (!engine || !ids.length) return;
    const selected = new Set(ids);
    const now = Date.now();
    const replacements = new Map<string, Stroke>();
    for (const stroke of strokes) {
      if (selected.has(stroke.id)) replacements.set(stroke.id, transformSelectionStroke(stroke, matrix, { scaleStrokeWidth, now }));
    }
    if (!replacements.size) return;
    const key = Symbol();
    setPreviews((current) => new Map(current).set(key, { engine, replacements }));
    // Keep this projection through precommit reads. Apply it once, even when the
    // engine publishes committed rows before the gesture callback receives its LSN.
    return (lsn?: number) => setPreviews((current) => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      if (lsn === undefined) next.delete(key);
      else next.set(key, { engine, replacements, lsn });
      return next;
    });
  }, [engine, strokes]);
  const cell = FCHK_CHUNK_SIZE;
  const minX = Math.floor((-camera.x - 128) / camera.zoom / cell) * cell;
  const minY = Math.floor((-camera.y - 128) / camera.zoom / cell) * cell;
  const maxX = Math.ceil((-camera.x + width + 128) / camera.zoom / cell) * cell;
  const maxY = Math.ceil((-camera.y + height + 128) / camera.zoom / cell) * cell;
  const canQuery = !hidden && width > 0 && height > 0 && camera.zoom > 0;
  useEffect(() => {
    if (!engine || !revision || !canQuery) {
      setView(undefined);
      return;
    }
    let active = true;
    const lsn = engine.currentLsn;
    const current = () => active && getChunkTargetRevision(targetId) === revision;
    void Promise.resolve().then(async () => {
      if (!current()) return;
      const rows = await engine.queryRect({ minX, minY, maxX, maxY });
      if (current()) setView({ engine, rows, lsn });
    }).catch((error: unknown) => console.error('Chunk board viewport query failed', error));
    return () => { active = false; };
  }, [canQuery, engine, minX, minY, maxX, maxY, revision, targetId]);
  useEffect(() => {
    if (!previews.size) return;
    setPreviews((current) => {
      let next: Map<symbol, SelectionPreview> | undefined;
      for (const [key, preview] of current) {
        if (preview.engine !== engine || (view && view.engine === engine && preview.lsn !== undefined && preview.lsn <= view.lsn)) {
          next ??= new Map(current);
          next.delete(key);
        }
      }
      return next ?? current;
    });
  }, [engine, view, previews]);
  return { engine, strokes, previewTransform };
}
