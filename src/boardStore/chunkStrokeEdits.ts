import { strokeBounds, transformSelectionStroke } from '../canvas/geometry';
import { materializeStrokePoints } from '../engine/compactStrokeStore';
import type { Stroke } from '../types/ink';
import type { ChunkStrokeDelta, ChunkTransform, ChunkTransformCorrection } from './chunkUndoManager';

export function copyStroke(stroke: Stroke): Stroke {
  return structuredClone({ ...stroke, points: materializeStrokePoints(stroke.points) });
}

export function withChunkStrokeBounds(stroke: Stroke): Stroke {
  const bbox = strokeBounds(stroke);
  const point = stroke.points[0];
  if (![bbox.minX, bbox.minY, bbox.maxX, bbox.maxY, point?.x ?? 0, point?.y ?? 0].every(Number.isFinite)) {
    throw new RangeError('Stroke coordinates must be finite');
  }
  return { ...stroke, bbox };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) if (!sameValue(left[key], right[key])) return false;
  return true;
}

export function strokeDelta(before: Stroke, after: Stroke): ChunkStrokeDelta {
  const delta: ChunkStrokeDelta = { id: before.id, before: {}, after: {} };
  const keys = new Set([...Object.keys(before), ...Object.keys(after)] as Array<keyof Stroke>);
  for (const key of keys) {
    if (sameValue(before[key], after[key])) continue;
    Object.assign(delta.before, { [key]: before[key] });
    Object.assign(delta.after, { [key]: after[key] });
  }
  return delta;
}

export function transformChunkStroke(stroke: Stroke, transform: ChunkTransform): Stroke {
  if ('matrix' in transform) {
    return withChunkStrokeBounds(transformSelectionStroke(stroke, transform.matrix, {
      scaleStrokeWidth: transform.scaleStrokeWidth, now: transform.updatedAt ?? 0,
    }));
  }
  const { origin: [x, y], delta: [dx, dy], scale, updatedAt } = transform;
  if (stroke.shape || stroke.rulerSnap || stroke.snappedShape) {
    const matrix = { a: scale, b: 0, c: 0, d: scale, e: x * (1 - scale) + dx, f: y * (1 - scale) + dy };
    const transformed = transformSelectionStroke(stroke, matrix, { scaleStrokeWidth: true, now: updatedAt ?? 0 });
    return withChunkStrokeBounds({ ...transformed, updatedAt: updatedAt ?? stroke.updatedAt });
  }
  const points = stroke.points.map((p) => ({ ...p, x: x + (p.x - x) * scale + dx, y: y + (p.y - y) * scale + dy }));
  return withChunkStrokeBounds({ ...stroke, points, brush: { ...stroke.brush, size: stroke.brush.size * scale }, updatedAt: updatedAt ?? stroke.updatedAt });
}

const transformedFields = ['shape', 'snappedShape', 'rulerSnap', 'dirty', 'cluster_id', 'transcription', 'transcriptionFingerprint'] as const;

/** Affine inversion can lose low bits or discard shape metadata. Record only the values that it cannot recover. */
export function transformCorrection(before: Stroke, reversed: Stroke): ChunkTransformCorrection | undefined {
  const correction: ChunkTransformCorrection = { id: before.id };
  const points: Array<[number, number, number]> = [];
  if (before.points.length === reversed.points.length) {
    for (const [i, point] of before.points.entries()) {
      const restored = reversed.points[i];
      if (point.timestamp !== restored.timestamp || point.pressure !== restored.pressure
        || point.tiltX !== restored.tiltX || point.tiltY !== restored.tiltY) {
        correction.samples = before.points;
        break;
      }
      if (!Object.is(point.x, restored.x) || !Object.is(point.y, restored.y)) points.push([i, point.x, point.y]);
    }
  } else correction.samples = before.points;
  if (!correction.samples && points.length) correction.points = points;
  if (!Object.is(before.brush.size, reversed.brush.size)) correction.size = before.brush.size;
  if (before.updatedAt !== reversed.updatedAt) correction.updatedAt = before.updatedAt;
  for (const key of transformedFields) {
    if (sameValue(before[key], reversed[key])) continue;
    correction.fields ??= {};
    Object.assign(correction.fields, { [key]: before[key] });
  }
  if (!sameValue(before.bbox, correctInversion(reversed, correction).bbox)) correction.bbox = before.bbox;
  return Object.keys(correction).length > 1 ? correction : undefined;
}

export function correctInversion(stroke: Stroke, correction: ChunkTransformCorrection): Stroke {
  const points = correction.samples ?? stroke.points;
  for (const [index, x, y] of correction.points ?? []) points[index] = { ...points[index], x, y };
  const brush = correction.size === undefined ? stroke.brush : { ...stroke.brush, size: correction.size };
  const restored = withChunkStrokeBounds({ ...stroke, ...correction.fields, points, brush, updatedAt: correction.updatedAt ?? stroke.updatedAt });
  return correction.bbox ? { ...restored, bbox: correction.bbox } : restored;
}
