import type { InkTranscription, Stroke } from '../types/ink';
import { createStrokeInterner, isCompactStrokePoints, materializeStrokePoints } from './compactStrokeStore';

export function createTranscriptionInterner(maxTranscriptions = 4096): (transcription: InkTranscription) => InkTranscription {
  return createStrokeInterner(maxTranscriptions).transcription;
}

/** Shares canonical immutable transcription references within the caller's bounded scope. */
export function deduplicateStrokeTranscriptions(strokes: readonly Stroke[]): Stroke[] {
  const intern = createTranscriptionInterner();
  return strokes.map((stroke) => {
    if (!stroke.transcription) return stroke;
    const transcription = intern(stroke.transcription);
    return transcription === stroke.transcription ? stroke : { ...stroke, transcription };
  });
}

/** Return a compact, order-independent fingerprint for a cluster's stroke IDs. */
export function hashStrokeIds(ids: readonly string[]): string {
  const sorted = [...new Set(ids)].sort();
  const bytes = new TextEncoder().encode(sorted.join('\0'));
  let first = 0x811c9dc5;
  let second = 0x9e3779b1;
  for (const byte of bytes) {
    first = Math.imul(first ^ byte, 0x01000193);
    second = Math.imul(second ^ byte, 0x01000193);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

/** Fingerprints normalized cluster geometry while ignoring translation and uniform scale. */
export function hashClusterGeometry(strokes: readonly Stroke[]): string {
  const steps = hashClusterGeometrySteps(strokes);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function* hashClusterGeometrySteps(strokes: readonly Stroke[]): Generator<void, string> {
  if (!strokes.length) return hashBytes('[]');
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const boxes: Array<{ stroke: Stroke; box: Stroke['bbox']; points: Stroke['points'] }> = [];
  for (const stroke of strokes) {
    const points = isCompactStrokePoints(stroke.points) ? materializeStrokePoints(stroke.points) : stroke.points;
    const box = points.length ? { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity } : stroke.bbox;
    for (let index = 0; index < points.length; index++) {
      const { x, y } = points[index];
      box.minX = Math.min(box.minX, x);
      box.minY = Math.min(box.minY, y);
      box.maxX = Math.max(box.maxX, x);
      box.maxY = Math.max(box.maxY, y);
      if ((index & 255) === 255) yield;
    }
    minX = Math.min(minX, box.minX);
    minY = Math.min(minY, box.minY);
    maxX = Math.max(maxX, box.maxX);
    maxY = Math.max(maxY, box.maxY);
    boxes.push({ stroke, box, points });
    yield;
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const span = Math.max(Math.hypot(maxX - minX, maxY - minY), 1e-3);
  const coordinate = (value: number, origin: number) => Math.round((value - origin) / span * 64);
  boxes.sort((a, b) => a.stroke.id < b.stroke.id ? -1 : a.stroke.id > b.stroke.id ? 1 : 0);
  const encoded = [];
  for (const { stroke, box, points } of boxes) {
    const sampleCount = Math.min(5, points.length);
    const sampled = Array.from({ length: sampleCount }, (_, sample) => points[Math.round(sample * (points.length - 1) / Math.max(1, sampleCount - 1))]);
    encoded.push([stroke.id, coordinate(box.minX, cx), coordinate(box.minY, cy), coordinate(box.maxX, cx), coordinate(box.maxY, cy),
      sampled.flatMap((point) => [coordinate(point.x, cx), coordinate(point.y, cy)])]);
    yield;
  }
  return yield* hashBytesSteps(JSON.stringify(encoded));
}

function hashBytes(value: string): string {
  const steps = hashBytesSteps(value);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function* hashBytesSteps(value: string): Generator<void, string> {
  const bytes = new TextEncoder().encode(value);
  let first = 0x811c9dc5;
  let second = 0x9e3779b1;
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index];
    first = Math.imul(first ^ byte, 0x01000193);
    second = Math.imul(second ^ byte, 0x01000193);
    if ((index & 1023) === 1023) yield;
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

export function findReusableClusterTranscription(group: readonly Stroke[], strokeHash: string,
  geometryHash: string): InkTranscription | null {
  const transcription = group[0]?.transcription;
  if (!transcription || !(transcription.text?.trim() || transcription.latex?.trim()) || !transcription.clusterId
    || transcription.strokeCount !== group.length || transcription.strokeHash !== strokeHash
    || transcription.geometryHash !== geometryHash) return null;
  return group.every((stroke) => stroke.transcription?.clusterId === transcription.clusterId
    && (stroke.transcription.text?.trim() || stroke.transcription.latex?.trim())
    && stroke.transcription.strokeCount === group.length && stroke.transcription.strokeHash === strokeHash
    && stroke.transcription.geometryHash === geometryHash) ? transcription : null;
}

export function sanitizeInkTranscription(transcription: InkTranscription): InkTranscription {
  if (!('strokeIds' in transcription)) return transcription;
  const sanitized = { ...transcription };
  delete sanitized.strokeIds;
  const { strokeIds, strokeCount, strokeHash } = transcription;
  if (Array.isArray(strokeIds) && (typeof strokeCount !== 'number' || typeof strokeHash !== 'string')) {
    const ids = new Set(strokeIds);
    sanitized.strokeCount ??= ids.size;
    sanitized.strokeHash ??= hashStrokeIds([...ids]);
  }
  return sanitized;
}

export function hasLegacyTranscriptionStrokeIds(stroke: Pick<Stroke, 'transcription'>): boolean {
  return !!stroke.transcription && typeof stroke.transcription === 'object' && 'strokeIds' in stroke.transcription;
}

export function stripLegacyTranscriptionStrokeIds<T extends Stroke>(stroke: T): T {
  if (!stroke.transcription || !hasLegacyTranscriptionStrokeIds(stroke)) return stroke;
  return { ...stroke, transcription: sanitizeInkTranscription(stroke.transcription) };
}
