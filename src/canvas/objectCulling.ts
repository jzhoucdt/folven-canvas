import type { BBox } from '../types/ink';

export interface PositionedCanvasObject {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function cullCanvasObjects<T extends PositionedCanvasObject>(objects: readonly T[], bounds: BBox,
  alwaysInclude: ReadonlySet<string>, includeAll = false): T[] {
  if (includeAll) return [...objects];
  return objects.filter((object) => alwaysInclude.has(object.id) ||
    (object.x <= bounds.maxX && object.x + object.width >= bounds.minX &&
      object.y <= bounds.maxY && object.y + object.height >= bounds.minY));
}
