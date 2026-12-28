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

  it('accounts for rotated and skewed bounding boxes so tilted cards do not clip early', () => {
    const bounds = { minX: 0, minY: 0, maxX: 200, maxY: 200 };
    const objects = [
      // Unrotated [210..310, 50..90] is outside maxX=200, but rotated 90deg clockwise
      // around (x=210, y=50) swings the height corner to x = 210 - 40 = 170 (inside bounds).
      { id: 'rotated-in', x: 210, y: 50, width: 100, height: 40, rotation: Math.PI / 2 },
      // Unrotated [-60..-10, 50..150] is left of minX=0, but positive skewX swings bottom-right past x=0.
      { id: 'skewed-in', x: -60, y: 50, width: 50, height: 100, skew: Math.PI / 4 },
      { id: 'rotated-far', x: 900, y: 900, width: 100, height: 40, rotation: Math.PI / 3 },
    ];
    const visible = cullCanvasObjects(objects, bounds, new Set());
    expect(visible.map(({ id }) => id)).toEqual(['rotated-in', 'skewed-in']);
  });

  it('keeps offscreen objects intersecting pinnedBounds (search focus) mounted', () => {
    const objects = [
      { id: 'visible', x: 20, y: 20, width: 40, height: 40 },
      { id: 'focused', x: 1_500, y: 1_500, width: 80, height: 60 },
      { id: 'far', x: 3_000, y: 3_000, width: 80, height: 60 },
    ];
    const visible = cullCanvasObjects(
      objects,
      { minX: 0, minY: 0, maxX: 200, maxY: 200 },
      new Set(),
      false,
      { minX: 1_510, minY: 1_510, maxX: 1_560, maxY: 1_550 },
    );
    expect(visible.map(({ id }) => id)).toEqual(['visible', 'focused']);
  });
});
