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

  it('uses transformed object bounds for rotated and skewed cards', () => {
    const objects = [
      { id: 'rotated', x: 100, y: 0, width: 100, height: 20, rotation: Math.PI / 4 },
      { id: 'skewed', x: 300, y: 0, width: 100, height: 20, skew: Math.PI / 4 },
    ];
    expect(cullCanvasObjects(objects, { minX: 120, minY: 70, maxX: 130, maxY: 80 }, new Set()).map(({ id }) => id))
      .toEqual(['rotated']);
    expect(cullCanvasObjects(objects, { minX: 400, minY: 10, maxX: 410, maxY: 15 }, new Set()).map(({ id }) => id))
      .toEqual(['skewed']);
  });

  it('keeps offscreen objects intersecting pinnedBounds (search focus) mounted', () => {
    const objects = [
      { id: 'visible', x: 20, y: 20, width: 40, height: 40 },
      { id: 'focused', x: 1_500, y: 1_500, width: 80, height: 60 },
      { id: 'far', x: 3_000, y: 3_000, width: 80, height: 60 },
    ];
    const visible = cullCanvasObjects(objects, { minX: 0, minY: 0, maxX: 200, maxY: 200 }, new Set(), false,
      { minX: 1_510, minY: 1_510, maxX: 1_560, maxY: 1_550 });
    expect(visible.map(({ id }) => id)).toEqual(['visible', 'focused']);
  });
});
