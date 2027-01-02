import type { StrokePoint } from '../types/ink';
import { getCompactPointsBacking, readCompactPoint } from './compactStrokeStore';

export type GeometryVariant = 'capsules' | 'compactCapsules';

export function resolveGeometryVariant(zoom: number): GeometryVariant {
  return zoom < .5 ? 'compactCapsules' : 'capsules';
}

function squaredSegmentDistance(x: number, y: number, dx: number, dy: number, lengthSquared: number): number {
  if (!lengthSquared) return x ** 2 + y ** 2;
  const projection = (x * dx + y * dy) / lengthSquared;
  const position = Math.min(1, Math.max(0, projection));
  return (x - position * dx) ** 2 + (y - position * dy) ** 2;
}

/** Simplify the rendered path to within half a screen pixel of the original samples. */
export function decimatePointsForZoom(points: StrokePoint[], zoom: number): StrokePoint[] {
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom >= .75) return points;
  const backing = getCompactPointsBacking(points);
  const data = backing?.data;
  const stride = backing?.stride ?? 0;
  const count = data ? data.length / stride : points.length;
  if (count < 3) return points;

  const toleranceSquared = (.5 / zoom) ** 2;
  const last = count - 1;
  const keep = new Uint8Array(count);
  keep[0] = keep[last] = 1;
  let kept = 2;
  const segments = [0, last];

  while (segments.length) {
    const end = segments.pop()!;
    const start = segments.pop()!;
    const startX = data ? data[start * stride] : points[start].x;
    const startY = data ? data[start * stride + 1] : points[start].y;
    const dx = (data ? data[end * stride] : points[end].x) - startX;
    const dy = (data ? data[end * stride + 1] : points[end].y) - startY;
    const lengthSquared = dx * dx + dy * dy;
    let farthest = -1;
    let maxDistance = toleranceSquared;
    for (let index = start + 1; index < end; index++) {
      const x = (data ? data[index * stride] : points[index].x) - startX;
      const y = (data ? data[index * stride + 1] : points[index].y) - startY;
      const distance = squaredSegmentDistance(x, y, dx, dy, lengthSquared);
      if (distance > maxDistance) {
        farthest = index;
        maxDistance = distance;
      }
    }
    if (farthest === -1) continue;
    keep[farthest] = 1;
    kept++;
    if (farthest - start > 1) segments.push(start, farthest);
    if (end - farthest > 1) segments.push(farthest, end);
  }

  if (kept === count) return points;
  if (!backing) return points.filter((_, index) => keep[index]);
  const samples = new Array<StrokePoint>(kept);
  let next = 0;
  for (let index = 0; index < count; index++) {
    if (keep[index]) samples[next++] = readCompactPoint(backing, index);
  }
  return samples;
}
