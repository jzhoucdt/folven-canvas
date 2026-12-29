import { useEffect, useRef } from 'react';
import { useOptionalWritingSource } from '../canvas/canvasInteraction';
import { isWritingFrozen, subscribeWritingFreeze } from '../runtime/writingFreeze';
import { evaluateMathNote } from './mathNotes';
import { assignDirtyClusters } from './cluster';
import { collectLeftExpressionStrokes, detectTrailingEquals } from './handwrittenMath';
import { createLocalOcrProvider, getWorkspaceOcrBackend, isGuestMathAvailable } from './localOcr';
import { useCollabStore } from '../store/collabStore';
import { getIncrementalStrokeChanges, useInkStore } from '../store/useInkStore';
import type { BBox, CanvasTargetId, Stroke } from '../types/ink';
import { findReusableClusterTranscription, hashClusterGeometry, hashStrokeIds } from './transcriptionFingerprint';
import {
  resetWorkspaceOcrProgress,
  setWorkspaceOcrProgress,
} from './ocrProgress';

export {
  getWorkspaceOcrProgress,
  resetWorkspaceOcrProgress,
  resetWorkspaceOcrProgressForTest,
  setWorkspaceOcrProgress,
  subscribeWorkspaceOcrProgress,
  useWorkspaceOcrProgress,
} from './ocrProgress';

export const MAX_AUTO_OCR_CLUSTER_STROKES = 1000;

const EMPTY_STROKES: readonly Stroke[] = [];

const trailingEquals = /[=\uff1d]\s*(?:\$\$?|\\[\])])?$/;
const symbolicCommand = /^(?:solve|diff|integrate)\s*\(/i;

function clusterBox(strokes: Stroke[]): BBox {
  return strokes.reduce((box, { bbox }) => ({ minX: Math.min(box.minX, bbox.minX), minY: Math.min(box.minY, bbox.minY),
    maxX: Math.max(box.maxX, bbox.maxX), maxY: Math.max(box.maxY, bbox.maxY) }), strokes[0].bbox);
}

function endsWithHandwrittenEquals(group: Stroke[], bbox: BBox): boolean {
  const last = group[group.length - 1];
  const equals = detectTrailingEquals(group, last.id);
  return Boolean(equals && equals.maxX >= bbox.maxX - last.brush.size
    && collectLeftExpressionStrokes(group.filter(({ layerId }) => layerId === last.layerId), equals).length);
}

function sameStrokeGeometry(left: Stroke, right: Stroke): boolean {
  return left.id === right.id && left.targetId === right.targetId && left.layerId === right.layerId
    && left.createdAt === right.createdAt && left.dirty === right.dirty
    && left.pointerType === right.pointerType && left.pressureGamma === right.pressureGamma
    && left.points === right.points && left.bbox === right.bbox && left.brush === right.brush
    && left.shape === right.shape && left.rulerSnap === right.rulerSnap;
}

function isTranscriptionWriteback(
  removed: readonly Stroke[], inserted: readonly Stroke[],
): boolean {
  if (removed.length !== inserted.length || removed.length === 0) return false;
  const insertedById = new Map(inserted.map((stroke) => [stroke.id, stroke]));
  return removed.every((stroke) => {
    const replacement = insertedById.get(stroke.id);
    return replacement !== undefined && sameStrokeGeometry(stroke, replacement);
  });
}

export function useWorkspaceOcr(targetId: CanvasTargetId, writing: boolean, ready: boolean): void {
  const writingSource = useOptionalWritingSource();
  // Subscribe to geometry/content generations only. OCR write-back replaces the
  // stroke array and transcription fields, but must not cancel the remaining
  // clusters from the same generation.
  const settings = useInkStore((state) => state.workspaceSettings);
  const guest = useCollabStore((state) => state.mode === 'guest');
  const guestCanRecognize = useCollabStore((state) => state.permission === 'edit' && state.allowMathOcr && state.connectionStatus !== 'closed');
  const { mathAutoEval } = settings;
  const engine = guest && !guestCanRecognize ? 'disabled' : settings.ocrProvider;
  // Array identity is the store's cheap monotonic content token. It changes
  // when strokes change, while transcription write-back keeps the active OCR
  // run alive because the work itself is never cancelled by this selector.
  const strokes = useInkStore((state) => engine === 'disabled'
    ? EMPTY_STROKES
    : (state.strokesByTarget[targetId] ?? EMPTY_STROKES));
  const latestStrokes = useRef<readonly Stroke[]>(strokes);
  latestStrokes.current = strokes;
  const strokesRevision = useRef<{ strokes: readonly Stroke[] | undefined; value: number }>({ strokes: undefined, value: 0 });
  if (engine !== 'disabled' && strokesRevision.current.strokes !== strokes) {
    const delta = getIncrementalStrokeChanges(strokesRevision.current.strokes, strokes);
    if (delta.changed && !isTranscriptionWriteback(delta.removed, delta.inserted)) strokesRevision.current.value += 1;
    strokesRevision.current.strokes = strokes;
  }
  const strokesGeneration = strokesRevision.current.value;
  const { backendUrl, authToken, trustedServerUrl, shareHeaders } = getWorkspaceOcrBackend(settings);
  const shareToken = shareHeaders?.['X-InkOS-Share-Token'];
  const shareSession = shareHeaders?.['X-InkOS-Share-Session'];
  const runToken = useRef(0);
  useEffect(() => {
    const effectToken = ++runToken.current;
    const clearProgress = (token = effectToken) => {
      if (runToken.current === token) resetWorkspaceOcrProgress();
    };
    if (!ready || writing || engine === 'disabled') {
      clearProgress();
      return () => {
        if (runToken.current === effectToken) {
          runToken.current += 1;
          resetWorkspaceOcrProgress();
        }
      };
    }
    const blocked = () => writingSource?.isWriting() || isWritingFrozen();
    let cancelRun: (() => void) | undefined;
    const schedule = () => {
      cancelRun?.();
      cancelRun = undefined;
      runToken.current += 1;
      const token = runToken.current;
      resetWorkspaceOcrProgress();
      if (blocked() || !latestStrokes.current.length) return;
      const controller = new AbortController();
      const run = async () => {
        if (controller.signal.aborted || blocked() || runToken.current !== token) return;
        const currentStrokes = latestStrokes.current;
        const roomHeaders = shareToken ? { 'X-InkOS-Share-Token': shareToken, 'X-InkOS-Share-Session': shareSession } : undefined;
        const provider = createLocalOcrProvider({ engine, backendUrl, authToken, trustedServerUrl, shareHeaders: roomHeaders,
          ...(guest ? { mode: 'formula' } : {}) });
        const eligible = currentStrokes.filter(({ layerId, brush }) => layerId !== 'ai-notes' && !['highlighter', 'eraser'].includes(brush.kind));
        const groups = new Map<string, Stroke[]>();
        assignDirtyClusters(eligible).forEach(({ cluster_id }, index) => {
          if (!cluster_id) return;
          const group = groups.get(cluster_id);
          if (group) group.push(eligible[index]);
          else groups.set(cluster_id, [eligible[index]]);
        });
        const store = useInkStore.getState();
        const worklist: Array<{ group: Stroke[]; clusterId: string; ids: string[]; strokeHash: string; geometryHash: string; bbox: BBox }> = [];
        for (const group of groups.values()) {
          if (controller.signal.aborted || blocked() || runToken.current !== token
            || (guest && (!roomHeaders || !isGuestMathAvailable(roomHeaders)))) {
            clearProgress(token);
            return;
          }
          if (group.length > MAX_AUTO_OCR_CLUSTER_STROKES) continue;
          const ids = group.map(({ id }) => id).sort();
          const strokeHash = hashStrokeIds(ids);
          const geometryHash = hashClusterGeometry(group);
          const savedIds = new Set(group.flatMap(({ cluster_id }) => cluster_id ? [cluster_id] : []));
          const needsAttention = group.some(({ dirty, transcription, updatedAt }) =>
            (dirty && (!transcription || updatedAt > transcription.updatedAt))
            || Boolean(transcription && (transcription.strokeCount !== ids.length || transcription.strokeHash !== strokeHash
              || (transcription.geometryHash !== undefined && transcription.geometryHash !== geometryHash))));
          if (!needsAttention) continue;
          const clusterId = savedIds.size === 1 ? [...savedIds][0] : `ocr:${ids[0]}`;
          const reusable = findReusableClusterTranscription(group, strokeHash, geometryHash);
          const bbox = clusterBox(group);
          if (reusable) {
            store.saveLocalTranscription(group, { ...reusable, clusterId: reusable.clusterId, bbox, updatedAt: Date.now(),
              strokeCount: ids.length, strokeHash, geometryHash });
            continue;
          }
          if (group.some(({ transcription }) => transcription?.source === 'cloud-vlm')
            && group.every(({ transcription }) => transcription
              && transcription.strokeCount === ids.length && transcription.strokeHash === strokeHash
              && (transcription.geometryHash === undefined || transcription.geometryHash === geometryHash))) continue;
          worklist.push({ group, clusterId, ids, strokeHash, geometryHash, bbox });
        }
        if (worklist.length === 0) {
          clearProgress(token);
          return;
        }
        setWorkspaceOcrProgress({ active: true, completed: 0, total: worklist.length, targetId });
        let completed = 0;
        for (const { group, clusterId, ids, strokeHash, geometryHash, bbox } of worklist) {
          if (controller.signal.aborted || blocked() || runToken.current !== token
            || (guest && (!roomHeaders || !isGuestMathAvailable(roomHeaders)))) {
            clearProgress(token);
            return;
          }
          try {
            const result = await provider.recognize({ clusterId, strokes: group }, controller.signal);
            if (controller.signal.aborted || blocked() || runToken.current !== token) {
              clearProgress(token);
              return;
            }
            if (guest && result.provider === 'heuristic') {
              completed += 1;
              setWorkspaceOcrProgress({ active: true, completed, total: worklist.length, targetId });
              continue;
            }
            const text = result.text.trim(), latex = result.latex?.trim();
            if (!text && !latex) {
              completed += 1;
              setWorkspaceOcrProgress({ active: true, completed, total: worklist.length, targetId });
              continue;
            }
            const updatedAt = Date.now();
            const state = useInkStore.getState();
            if (state.saveLocalTranscription(group, { clusterId, text, latex, bbox, updatedAt,
              strokeCount: ids.length, strokeHash, geometryHash, source: 'local-ocr' })) {
              const recognized = text || latex || '';
              const content = symbolicCommand.test(recognized) && !trailingEquals.test(recognized) ? `= ${recognized}` : recognized;
              const math = mathAutoEval ? evaluateMathNote(content) : null;
              if (math && (math.plotPoints || (![text, latex ?? ''].some((value) => trailingEquals.test(value))
                && !endsWithHandwrittenEquals(group, bbox)))) {
                const id = `math:${targetId}:${clusterId}`;
                if (state.notesByTarget[targetId]?.some((note) => note.id === id)) state.updateNote(targetId, id, { content });
                else state.addNote({ id, targetId, layerId: 'ai-notes', content, x: bbox.minX, y: bbox.maxY + 8,
                  width: 240, height: math.plotPoints ? 170 : 112, collapsed: false, createdAt: updatedAt, updatedAt });
              }
            }
          } catch (error) {
            if (controller.signal.aborted || runToken.current !== token) {
              clearProgress(token);
              return;
            }
            console.error(error);
          }
          completed += 1;
          if (runToken.current === token && !controller.signal.aborted && !blocked()) {
            setWorkspaceOcrProgress({ active: true, completed, total: worklist.length, targetId });
          } else {
            clearProgress(token);
            return;
          }
        }
        clearProgress(token);
      };
      const timer = setTimeout(() => {
        void run().catch((error: unknown) => {
          if (!controller.signal.aborted) console.error(error);
          clearProgress(token);
        });
      }, 950);
      cancelRun = () => { clearTimeout(timer); controller.abort(); };
    };
    const unsubscribeWriting = writingSource?.subscribeWriting(schedule);
    const unsubscribeFreeze = subscribeWritingFreeze(schedule);
    schedule();
    return () => {
      unsubscribeWriting?.();
      unsubscribeFreeze();
      cancelRun?.();
      runToken.current += 1;
      resetWorkspaceOcrProgress();
    };
  }, [authToken, backendUrl, engine, guest, mathAutoEval, ready, shareToken, shareSession, strokesGeneration, targetId, trustedServerUrl, writing, writingSource]);
}

export function WorkspaceOcrSubscription({ targetId, writing = false, ready }: {
  targetId: CanvasTargetId | null | undefined;
  writing?: boolean;
  ready: boolean;
}) {
  useWorkspaceOcr(targetId ?? ('' as CanvasTargetId), writing, ready && Boolean(targetId));
  return null;
}
