import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BBox } from '../../types/ink';
import type { PreparedStrokeGeometry } from '../../workers/inkGeometry';
import { fillLongCapsuleStroke, retainCommittedCapsulePixels } from '../capsuleRaster';

class RecordedPath {
  rings: { minX: number; minY: number }[] = [];

  moveTo(x: number, y: number) {
    this.rings.push({ minX: x, minY: y });
  }

  lineTo() {}
  closePath() {}
}

afterEach(() => vi.unstubAllGlobals());

describe('long capsule raster', () => {
  it('reuses lift pixels at the same device-pixel phase and returns to vectors after handoff', () => {
    vi.stubGlobal('Path2D', RecordedPath);
    const ring = new Float64Array([2, 2, 14, 2, 14, 8, 2, 8]);
    const geometry: PreparedStrokeGeometry = { outlineMode: 'polyline', outlineSubpathsFlat: Array(8_000).fill(ring) };
    const canvas = { width: 40, height: 40 } as OffscreenCanvas;
    const bounds = { minX: 2, minY: 2, maxX: 14, maxY: 8 };
    const release = retainCommittedCapsulePixels(geometry, { canvas, bounds, scale: 1, offsetX: 0, offsetY: 0,
      color: '#222', alpha: .6 });
    const transform = { a: 1, b: 0, c: 0, d: 1, e: 4, f: 5 };
    const stack: number[] = [];
    const ctx = {
      canvas: { width: 40, height: 40 },
      getTransform: () => transform,
      globalAlpha: .6,
      globalCompositeOperation: 'source-over',
      save() { stack.push(this.globalAlpha); },
      restore() { this.globalAlpha = stack.pop()!; },
      resetTransform() {}, setTransform() {}, beginPath() {}, rect() {}, clip() {},
      fill: vi.fn(),
      drawImage: vi.fn(function (this: { globalAlpha: number }) { expect(this.globalAlpha).toBe(1); }),
    };
    const target = ctx as unknown as CanvasRenderingContext2D;
    expect(fillLongCapsuleStroke(target, geometry, undefined, '#222')).toBe(true);
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.fill).not.toHaveBeenCalled();

    transform.e += .5;
    expect(fillLongCapsuleStroke(target, geometry, undefined, '#222')).toBe(true);
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.fill).toHaveBeenCalledOnce();

    release();
    transform.e -= .5;
    expect(fillLongCapsuleStroke(target, geometry, undefined, '#222')).toBe(true);
    expect(canvas.width).toBe(0);
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.fill).toHaveBeenCalledTimes(2);
  });

  it.each([1, 5])('draws only contributing capsules in disjoint device pixels at %sx', (zoom) => {
    vi.stubGlobal('Path2D', RecordedPath);
    const transform = { a: zoom, b: 0, c: 0, d: zoom, e: .25, f: .5 };
    const rings = Array.from({ length: 8_000 }, (_, i) => {
      const x = i * 2;
      return new Float64Array([x, 30, x + 3, 30, x + 3, 32, x, 32]);
    });
    const geometry: PreparedStrokeGeometry = { outlineMode: 'polyline', outlineSubpathsFlat: rings };
    const blocks: (BBox & { path?: RecordedPath })[] = [];
    const clip = { minX: 19, minY: 28 * zoom, maxX: 241, maxY: 35 * zoom };
    const ctx = {
      canvas: { width: 800, height: 600 },
      getTransform: () => transform,
      save() {}, restore() {}, resetTransform() {}, setTransform() {}, beginPath() {}, clip() {},
      rect(x: number, y: number, width: number, height: number) {
        blocks.push({ minX: x, minY: y, maxX: x + width, maxY: y + height });
      },
      fill(path: RecordedPath, rule: CanvasFillRule) {
        expect(rule).toBe('nonzero');
        blocks.at(-1)!.path = path;
      },
    };

    expect(fillLongCapsuleStroke(ctx as unknown as CanvasRenderingContext2D, geometry, clip)).toBe(true);
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.reduce((sum, block) => sum + block.path!.rings.length, 0)).toBeLessThan(160);
    for (let i = 0; i < blocks.length; i++) {
      const box = blocks[i];
      expect(box.minX).toBeGreaterThanOrEqual(clip.minX);
      expect(box.maxX).toBeLessThanOrEqual(clip.maxX);
      expect(box.minY).toBeGreaterThanOrEqual(clip.minY);
      expect(box.maxY).toBeLessThanOrEqual(clip.maxY);
      expect(blocks.slice(0, i).some((other) => box.minX < other.maxX && box.maxX > other.minX &&
        box.minY < other.maxY && box.maxY > other.minY)).toBe(false);
      const expected = rings.filter(([x, y]) => (x + 3) * zoom + .25 >= box.minX - 1 &&
        x * zoom + .25 <= box.maxX + 1 && (y + 2) * zoom + .5 >= box.minY - 1 && y * zoom + .5 <= box.maxY + 1);
      expect(box.path?.rings).toEqual(expected.map(([x, y]) => ({ minX: x, minY: y })));
    }
  });
});
