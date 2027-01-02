import { useEffect, useRef } from 'react';
import RBush from 'rbush';
import { useOptionalWritingSource } from '../canvas/canvasInteraction';
import { isWritingFrozen, subscribeWritingFreeze } from '../runtime/writingFreeze';
import { measureBoundaryOpening } from './cluster';
import { createLocalOcrProvider, getWorkspaceOcrBackend, isGuestMathAvailable, type OcrTranscription } from './localOcr';
import { useCollabStore } from '../store/collabStore';
import { getIncrementalStrokeChanges, useInkStore, type LocalTranscriptionUpdate } from '../store/useInkStore';
import { isStrokeMetadataOnlyUpdate } from '../sync/strokeMetadataPatch';
import type { BBox, CanvasTargetId, Stroke } from '../types/ink';
import { OCR_CLUSTER_METRICS_PER_STROKE, type OcrClusterGeometry } from '../workers/inkGeometry';
import { assignDirtyClustersInWorker } from '../workers/inkGeometryClient';
import { findReusableClusterTranscription, hashClusterGeometrySteps, hashStrokeIds } from './transcriptionFingerprint';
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
const OCR_SLICE_MS = 4;
const MAX_STEPS_PER_SLICE = 1024;
const INITIAL_RETRY_DELAY_MS = 60_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;
const ocrCooldowns = new Map<string, { delay: number; retryAt: number }>();

export function resetWorkspaceOcrCooldownsForTest(): void {
  ocrCooldowns.clear();
}

function pruneOcrCooldowns(now: number): void {
  // Keep expired deadlines briefly so a failed retry can still double its previous delay.
  for (const [key, { retryAt }] of ocrCooldowns) {
    if (now >= retryAt + MAX_RETRY_DELAY_MS) ocrCooldowns.delete(key);
  }
}

function clusterBox(strokes: Stroke[]): BBox {
  return strokes.reduce((box, { bbox }) => ({ minX: Math.min(box.minX, bbox.minX), minY: Math.min(box.minY, bbox.minY),
    maxX: Math.max(box.maxX, bbox.maxX), maxY: Math.max(box.maxY, bbox.maxY) }), strokes[0].bbox);
}

function needsRecognition({ dirty, transcription, updatedAt }: Stroke): boolean {
  return dirty && (!transcription || updatedAt > transcription.updatedAt);
}

function isTranscriptionWriteback(
  removed: readonly Stroke[], inserted: readonly Stroke[],
): boolean {
  if (removed.length !== inserted.length || removed.length === 0) return false;
  const insertedById = new Map(inserted.map((stroke) => [stroke.id, stroke]));
  return removed.every((stroke) => {
    const replacement = insertedById.get(stroke.id);
    return replacement !== undefined && isStrokeMetadataOnlyUpdate(stroke, replacement) &&
      (!needsRecognition(replacement) || needsRecognition(stroke));
  });
}

function createOcrSlicer(stopped: () => boolean, signal: AbortSignal) {
  let deadline = performance.now() + OCR_SLICE_MS;
  let remaining = MAX_STEPS_PER_SLICE;
  return async <T,>(steps: Generator<void, T>): Promise<T | undefined> => {
    while (!stopped()) {
      const step = steps.next();
      if (step.done) return step.value;
      if (--remaining > 0 && performance.now() < deadline) continue;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, 0);
        signal.addEventListener('abort', finish, { once: true });
      });
      deadline = performance.now() + OCR_SLICE_MS;
      remaining = MAX_STEPS_PER_SLICE;
    }
    return undefined;
  };
}

const savedClusterId = (stroke: Stroke) => stroke.transcription?.clusterId ?? stroke.cluster_id;

type SavedMembership = { ids: ReadonlySet<string>; hash: string };

function* findOcrCandidates(strokes: readonly Stroke[], geometryChanges: ReadonlySet<string>,
  previousMembership: ReadonlyMap<string, SavedMembership>) {
  const eligible: Stroke[] = [];
  const saved = new Map<string, Stroke[]>();
  const dirty = new Set<Stroke>();
  for (const stroke of strokes) {
    yield;
    const { layerId, brush } = stroke;
    if (layerId === 'ai-notes' || brush.kind === 'highlighter' || brush.kind === 'eraser') continue;
    eligible.push(stroke);
    if (needsRecognition(stroke) || geometryChanges.has(stroke.id)) dirty.add(stroke);
    const id = savedClusterId(stroke);
    if (!id) continue;
    const members = saved.get(id);
    if (members) members.push(stroke);
    else saved.set(id, [stroke]);
  }
  const membership = new Map<string, SavedMembership>();
  // Validate persisted membership once, then use the cached IDs to avoid rehashing clean groups.
  for (const [id, group] of saved) {
    let cached = previousMembership.get(id);
    if (cached?.ids.size === group.length) {
      for (const stroke of group) {
        if (!cached.ids.has(stroke.id)) {
          cached = undefined;
          break;
        }
        yield;
      }
    } else {
      cached = undefined;
    }
    if (!cached && group.length <= MAX_AUTO_OCR_CLUSTER_STROKES) {
      const ids = group.map(({ id }) => id);
      cached = { ids: new Set(ids), hash: hashStrokeIds(ids) };
    }
    if (cached) membership.set(id, cached);
    for (const stroke of group) {
      if (stroke.transcription && (stroke.cluster_id !== id || stroke.transcription.strokeCount !== group.length ||
        (cached && stroke.transcription.strokeHash !== cached.hash))) dirty.add(stroke);
      yield;
    }
  }
  if (!dirty.size) return { candidates: [], dirty, membership };
  if (dirty.size === eligible.length) return { candidates: eligible, dirty, membership };

  const index = new RBush<BBox & { stroke: Stroke }>();
  for (const stroke of eligible) {
    index.insert({ ...stroke.bbox, stroke });
    yield;
  }
  const idSet = new Set<string>();
  const selected = new Set<Stroke>();
  const include = function* (stroke: Stroke) {
    selected.add(stroke);
    const id = savedClusterId(stroke);
    if (!id || idSet.has(id)) return;
    idSet.add(id);
    for (const member of saved.get(id) ?? []) {
      selected.add(member);
      yield;
    }
  };
  for (const stroke of dirty) {
    if (selected.size >= eligible.length / 2) return { candidates: eligible, dirty, membership };
    yield* include(stroke);
    const { minX, minY, maxX, maxY } = stroke.bbox;
    const height = maxY - minY;
    const horizontal = Math.max(128, 8 * height), vertical = Math.max(48, 2 * height);
    for (const { stroke: nearby } of index.search({ minX: minX - horizontal, minY: minY - vertical,
      maxX: maxX + horizontal, maxY: maxY + vertical })) {
      yield* include(nearby);
      yield;
    }
    yield;
  }
  const candidates: Stroke[] = [];
  for (const stroke of eligible) {
    if (selected.has(stroke)) candidates.push(stroke);
    yield;
  }
  return { candidates, dirty, membership };
}

function* prepareClusterGeometry(targetId: CanvasTargetId, strokes: readonly Stroke[]): Generator<void, OcrClusterGeometry> {
  const metrics = new Float64Array(strokes.length * OCR_CLUSTER_METRICS_PER_STROKE);
  const colorIndexes = new Uint32Array(strokes.length);
  const palette: string[] = [];
  const colors = new Map<string, number>();
  for (let index = 0; index < strokes.length; index++) {
    const { bbox, brush, points, createdAt } = strokes[index];
    // Clustering only examines samples to tell which way a tall boundary stroke opens.
    const boundaryOpening = bbox.maxY - bbox.minY >= bbox.maxX - bbox.minX
      ? yield* measureBoundaryOpening(points, bbox) : null;
    let colorIndex = colors.get(brush.color);
    if (colorIndex === undefined) {
      colorIndex = palette.length;
      colors.set(brush.color, colorIndex);
      palette.push(brush.color);
    }
    colorIndexes[index] = colorIndex;
    metrics.set([bbox.minX, bbox.minY, bbox.maxX, bbox.maxY, createdAt, boundaryOpening ?? NaN],
      index * OCR_CLUSTER_METRICS_PER_STROKE);
    yield;
  }
  return { targetId, metrics, colorIndexes, palette };
}

interface OcrWorkItem {
  group: Stroke[];
  clusterId: string;
  strokeCount: number;
  strokeHash: string;
  geometryHash: string;
  bbox: BBox;
}

function* prepareOcrWork(candidates: readonly Stroke[], clusters: readonly Stroke['cluster_id'][], dirty: ReadonlySet<Stroke>) {
  const groups = new Map<string, Stroke[]>();
  const assigned = new Map<string, string>();
  const splitIds = new Set<string>();
  for (let index = 0; index < clusters.length; index++) {
    const id = clusters[index];
    if (id) {
      const stroke = candidates[index];
      const group = groups.get(id);
      if (group) group.push(stroke);
      else groups.set(id, [stroke]);
      if (stroke.cluster_id) {
        const earlier = assigned.get(stroke.cluster_id);
        if (earlier && earlier !== id) splitIds.add(stroke.cluster_id);
        else assigned.set(stroke.cluster_id, id);
      }
    }
    yield;
  }
  const reusable: LocalTranscriptionUpdate[] = [];
  const worklist: OcrWorkItem[] = [];
  for (const group of groups.values()) {
    yield;
    if (group.length > MAX_AUTO_OCR_CLUSTER_STROKES) continue;
    const savedId = savedClusterId(group[0]);
    if (!group.some((stroke) => dirty.has(stroke) || (!!stroke.transcription &&
      (savedClusterId(stroke) !== savedId || stroke.transcription.strokeCount !== group.length)))) continue;
    const ids = group.map(({ id }) => id).sort();
    const strokeHash = hashStrokeIds(ids);
    const geometryHash = yield* hashClusterGeometrySteps(group);
    const savedIds = new Set(group.flatMap(({ cluster_id }) => cluster_id ? [cluster_id] : []));
    const needsAttention = group.some((stroke) => dirty.has(stroke) || Boolean(stroke.transcription &&
      (stroke.transcription.strokeCount !== ids.length || stroke.transcription.strokeHash !== strokeHash ||
        (stroke.transcription.geometryHash !== undefined && stroke.transcription.geometryHash !== geometryHash))));
    if (!needsAttention) continue;
    const previousId = savedIds.size === 1 ? [...savedIds][0] : undefined;
    const clusterId = previousId && !splitIds.has(previousId) ? previousId : `ocr:${ids[0]}`;
    const stored = findReusableClusterTranscription(group, strokeHash, geometryHash);
    if (stored) {
      if (group.every(({ cluster_id, dirty, transcription }) => cluster_id === clusterId && dirty === false &&
        transcription?.clusterId === clusterId && transcription.strokeCount === ids.length &&
        transcription.strokeHash === strokeHash && transcription.geometryHash === geometryHash &&
        transcription.text === stored.text && transcription.latex === stored.latex && transcription.source === stored.source)) continue;
      reusable.push({ strokes: group, transcription: { ...stored, clusterId, bbox: clusterBox(group), updatedAt: Date.now(),
        strokeCount: ids.length, strokeHash, geometryHash } });
      continue;
    }
    if (group.some(({ transcription }) => transcription?.source === 'cloud-vlm')
      && group.every(({ transcription }) => transcription
        && transcription.strokeCount === ids.length && transcription.strokeHash === strokeHash
        && (transcription.geometryHash === undefined || transcription.geometryHash === geometryHash))) continue;
    worklist.push({ group, clusterId, strokeCount: ids.length, strokeHash, geometryHash, bbox: clusterBox(group) });
  }
  return { reusable, worklist };
}

export function useWorkspaceOcr(targetId: CanvasTargetId, writing: boolean, ready: boolean): void {
  const writingSource = useOptionalWritingSource();
  // Subscribe to geometry/content generations only. OCR write-back replaces the
  // stroke array and transcription fields, but must not cancel the remaining
  // clusters from the same generation.
  const settings = useInkStore((state) => state.workspaceSettings);
  const guest = useCollabStore((state) => state.mode === 'guest');
  const guestCanRecognize = useCollabStore((state) => state.permission === 'edit' && state.allowMathOcr && state.connectionStatus !== 'closed');
  const engine = guest && !guestCanRecognize ? 'disabled' : settings.ocrProvider;
  // Array identity is the store's cheap monotonic content token. It changes
  // when strokes change, while transcription write-back keeps the active OCR
  // run alive because the work itself is never cancelled by this selector.
  const strokes = useInkStore((state) => engine === 'disabled'
    ? EMPTY_STROKES
    : (state.strokesByTarget[targetId] ?? EMPTY_STROKES));
  const latestStrokes = useRef<readonly Stroke[]>(strokes);
  latestStrokes.current = strokes;
  const targetScan = useRef({ targetId, membership: new Map<string, SavedMembership>(), geometryChanges: new Set<string>() });
  if (targetScan.current.targetId !== targetId) {
    targetScan.current = { targetId, membership: new Map(), geometryChanges: new Set() };
  }
  const strokesRevision = useRef<{ strokes: readonly Stroke[] | undefined; value: number }>({ strokes: undefined, value: 0 });
  if (engine !== 'disabled' && strokesRevision.current.strokes !== strokes) {
    const previous = strokesRevision.current.strokes;
    const delta = previous && getIncrementalStrokeChanges(previous, strokes);
    if (!delta || (delta.changed && !isTranscriptionWriteback(delta.removed, delta.inserted))) {
      strokesRevision.current.value += 1;
      const changes = targetScan.current.geometryChanges;
      if (delta && (changes.size || delta.removed.length)) {
        const previousById = new Map(delta.removed.map((stroke) => [stroke.id, stroke]));
        for (const stroke of delta.removed) changes.delete(stroke.id);
        for (const stroke of delta.inserted) {
          const old = previousById.get(stroke.id);
          // Local geometry edits mark ink dirty. Also cover replacements from older sync data that may omit that flag.
          if (old && stroke.transcription && !needsRecognition(stroke) && !isStrokeMetadataOnlyUpdate(old, stroke)) {
            changes.add(stroke.id);
          }
        }
      }
    }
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
    const scan = targetScan.current;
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
        const stopped = () => controller.signal.aborted || Boolean(blocked()) || runToken.current !== token;
        if (stopped()) return;
        pruneOcrCooldowns(Date.now());
        const currentStrokes = latestStrokes.current;
        const roomHeaders = shareToken ? { 'X-InkOS-Share-Token': shareToken, 'X-InkOS-Share-Session': shareSession } : undefined;
        const guestUnavailable = () => guest && (!roomHeaders || !isGuestMathAvailable(roomHeaders));
        if (guestUnavailable()) return;
        const slice = createOcrSlicer(stopped, controller.signal);
        const plan = await slice(findOcrCandidates(currentStrokes, scan.geometryChanges, scan.membership));
        if (!plan || stopped()) return;
        scan.membership = plan.membership;
        if (!plan.candidates.length) return;
        const geometry = await slice(prepareClusterGeometry(targetId, plan.candidates));
        if (!geometry || stopped()) return;
        const clusters = await assignDirtyClustersInWorker(geometry, controller.signal);
        if (!clusters || stopped()) return;
        const work = await slice(prepareOcrWork(plan.candidates, clusters, plan.dirty));
        if (!work || stopped() || guestUnavailable()) return;
        const { reusable } = work;
        if (reusable.length && useInkStore.getState().saveLocalTranscriptionsBatch(targetId, reusable)) {
          for (const { strokes } of reusable) for (const { id } of strokes) scan.geometryChanges.delete(id);
        }
        const now = Date.now();
        const cooldownKey = (strokeHash: string) => `${targetId}:${strokeHash}`;
        const worklist = work.worklist.filter(({ strokeHash }) => now >= (ocrCooldowns.get(cooldownKey(strokeHash))?.retryAt ?? 0));
        if (!worklist.length || stopped()) return;
        const provider = createLocalOcrProvider({ engine, backendUrl, authToken, trustedServerUrl, shareHeaders: roomHeaders,
          rejectUpstreamFailures: true, ...(guest ? { mode: 'formula' } : {}) });
        setWorkspaceOcrProgress({ active: true, completed: 0, total: worklist.length, targetId });
        let completed = 0;
        for (const { group, clusterId, strokeCount, strokeHash, geometryHash, bbox } of worklist) {
          if (stopped() || guestUnavailable()) {
            clearProgress(token);
            return;
          }
          const key = cooldownKey(strokeHash);
          let result: OcrTranscription | undefined;
          try {
            result = await provider.recognize({ clusterId, strokes: group }, controller.signal);
            ocrCooldowns.delete(key);
          } catch (error) {
            if (!stopped() && !(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')) {
              const previous = ocrCooldowns.get(key);
              const delay = previous ? Math.min(previous.delay * 2, MAX_RETRY_DELAY_MS) : INITIAL_RETRY_DELAY_MS;
              ocrCooldowns.set(key, { delay, retryAt: Date.now() + delay });
              console.error(error);
            }
          }
          if (stopped()) {
            clearProgress(token);
            return;
          }
          if (result && !(guest && result.provider === 'heuristic')) {
            const text = result.text.trim(), latex = result.latex?.trim();
            if ((text || latex) && useInkStore.getState().saveLocalTranscription(group, { clusterId, text, latex, bbox, updatedAt: Date.now(),
              strokeCount, strokeHash, geometryHash, source: 'local-ocr' })) {
              for (const { id } of group) scan.geometryChanges.delete(id);
            }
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
  }, [authToken, backendUrl, engine, guest, ready, shareToken, shareSession, strokesGeneration, targetId, trustedServerUrl, writing, writingSource]);
}

export function WorkspaceOcrSubscription({ targetId, writing = false, ready }: {
  targetId: CanvasTargetId | null | undefined;
  writing?: boolean;
  ready: boolean;
}) {
  useWorkspaceOcr(targetId ?? ('' as CanvasTargetId), writing, ready && Boolean(targetId));
  return null;
}
