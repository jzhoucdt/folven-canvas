import { expect, it } from 'vitest';
import { canvasBackingDpr } from '../canvasBackingDpr';

it('keeps a zoomed PDF page at native 150% density with paper, two ink bands and a scratch buffer', () => {
  expect(canvasBackingDpr(1600, 2200, 1.5, true, 4)).toBe(1.5);
});

it('keeps infinite canvases at native density through a 4K backing surface', () => {
  expect(canvasBackingDpr(1707, 960, 1.5, false, 5)).toBe(1.5);
  expect(canvasBackingDpr(2560, 1440, 1.5, false, 5)).toBe(1.5);
  expect(canvasBackingDpr(1920, 1080, 2, false, 5)).toBe(2);
});
