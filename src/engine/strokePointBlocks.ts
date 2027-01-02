import type { BBox, Stroke } from '../types/ink';
import { getCompactPointsBacking } from './compactStrokeStore';

export interface StrokePointBlock extends BBox {
  readonly start: number;
  readonly end: number;
}

const blockSize = 32;
const blocksByPoints = new WeakMap<Stroke['points'], StrokePointBlock[]>();

/** Committed freehand points keep their array identity until their geometry changes. */
export function getStrokePointBlocks(points: Stroke['points']): readonly StrokePointBlock[] | undefined {
  const count = points.length;
  if (count <= blockSize) return undefined;
  const cached = blocksByPoints.get(points);
  if (cached) return cached;

  const backing = getCompactPointsBacking(points);
  const blocks: StrokePointBlock[] = [];
  const x = backing ? (index: number) => backing.data[index * backing.stride] : (index: number) => points[index].x;
  const y = backing ? (index: number) => backing.data[index * backing.stride + 1] : (index: number) => points[index].y;
  for (let offset = 0; offset < count; offset += blockSize) {
    // Include the incoming segment so a crossing at the block seam still hits.
    const start = Math.max(0, offset - 1);
    const end = Math.min(count, offset + blockSize);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = start; i < end; i++) {
      const px = x(i), py = y(i);
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
    blocks.push({ start, end, minX, minY, maxX, maxY });
  }
  blocksByPoints.set(points, blocks);
  return blocks;
}
