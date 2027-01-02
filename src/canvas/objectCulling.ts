import { computePointsBBox } from '../engine/spatialIndex';
import type { BBox } from '../types/ink';
import { objectCorners } from './geometry';

export interface PositionedCanvasObject {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  skew?: number;
}

export function boxesOverlap(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export function canvasObjectBounds(object: PositionedCanvasObject): BBox {
  if (!object.rotation && !object.skew) {
    return { minX: object.x, minY: object.y, maxX: object.x + object.width, maxY: object.y + object.height };
  }
  return computePointsBBox(objectCorners(object));
}

export function cullCanvasObjects<T extends PositionedCanvasObject>(objects: readonly T[], bounds: BBox,
  alwaysInclude: ReadonlySet<string>, includeAll = false, pinnedBounds?: BBox,
  hysteresis?: { keepIds?: ReadonlySet<string>; keepBounds?: BBox }): T[] {
  if (includeAll) return [...objects];
  return objects.filter((object) => {
    if (alwaysInclude.has(object.id)) return true;
    const objectBounds = canvasObjectBounds(object);
    return boxesOverlap(objectBounds, bounds) ||
      (pinnedBounds !== undefined && boxesOverlap(objectBounds, pinnedBounds)) ||
      (hysteresis?.keepBounds !== undefined && hysteresis.keepIds?.has(object.id) === true &&
        boxesOverlap(objectBounds, hysteresis.keepBounds));
  });
}
