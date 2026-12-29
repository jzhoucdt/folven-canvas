import type { InkTranscription, Stroke } from '../types/ink';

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
  if (!strokes.length) return hashBytes('[]');
  const boxes = strokes.map((stroke) => {
    if (!stroke.points.length) return stroke.bbox;
    return stroke.points.reduce((box, point) => ({ minX: Math.min(box.minX, point.x), minY: Math.min(box.minY, point.y),
      maxX: Math.max(box.maxX, point.x), maxY: Math.max(box.maxY, point.y) }),
    { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  });
  const minX = Math.min(...boxes.map((box) => box.minX));
  const minY = Math.min(...boxes.map((box) => box.minY));
  const maxX = Math.max(...boxes.map((box) => box.maxX));
  const maxY = Math.max(...boxes.map((box) => box.maxY));
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const span = Math.max(Math.hypot(maxX - minX, maxY - minY), 1e-3);
  const coordinate = (value: number, origin: number) => Math.round((value - origin) / span * 64);
  const encoded = strokes.map((stroke, index) => ({ stroke, box: boxes[index] }))
    .sort((a, b) => a.stroke.id < b.stroke.id ? -1 : a.stroke.id > b.stroke.id ? 1 : 0)
    .map(({ stroke, box }) => {
    const points = stroke.points;
    const sampleCount = Math.min(5, points.length);
    const sampled = Array.from({ length: sampleCount }, (_, sample) => points[Math.round(sample * (points.length - 1) / Math.max(1, sampleCount - 1))]);
    return [stroke.id, coordinate(box.minX, cx), coordinate(box.minY, cy), coordinate(box.maxX, cx), coordinate(box.maxY, cy),
      sampled.flatMap((point) => [coordinate(point.x, cx), coordinate(point.y, cy)])];
  });
  return hashBytes(JSON.stringify(encoded));
}

function hashBytes(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let first = 0x811c9dc5;
  let second = 0x9e3779b1;
  for (const byte of bytes) {
    first = Math.imul(first ^ byte, 0x01000193);
    second = Math.imul(second ^ byte, 0x01000193);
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
