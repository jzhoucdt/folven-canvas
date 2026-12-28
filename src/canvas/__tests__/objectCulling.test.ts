import { describe, expect, it } from 'vitest';
import { cullCanvasObjects } from '../objectCulling';

describe('canvas object viewport culling', () => {
  it('keeps overscanned objects and active offscreen objects mounted', () => {
    const objects = [
      { id: 'visible', x: 50, y: 60, width: 40, height: 30 },
      { id: 'overscan', x: 180, y: 40, width: 20, height: 20 },
      { id: 'selected', x: 900, y: 900, width: 40, height: 40 },
      { id: 'far', x: 4_000, y: 4_000, width: 40, height: 40 },
    ];
    const visible = cullCanvasObjects(objects, { minX: 0, minY: 0, maxX: 200, maxY: 150 }, new Set(['selected']));
    expect(visible.map(({ id }) => id)).toEqual(['visible', 'overscan', 'selected']);
    expect(cullCanvasObjects(objects, { minX: 0, minY: 0, maxX: 1, maxY: 1 }, new Set(), true)).toHaveLength(4);
  });
});
