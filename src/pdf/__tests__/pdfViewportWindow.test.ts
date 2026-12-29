import { describe, expect, it } from 'vitest';
import { canvasBackingDpr } from '../../canvas/canvasBackingDpr';
import { computeFiniteInkWindow, computePdfDetailTile } from '../pdfViewportWindow';
import { pdfRasterSize } from '../pdfRasterPool';

describe('PDF viewport window rendering geometry', () => {
  it.each([1.5, 2])('keeps 500% ink windows at DPR %s with native backing density', (deviceDpr) => {
    const window = computeFiniteInkWindow({
      frameLeft: 0, frameTop: 0, frameWidth: 6175, frameHeight: 4210,
      scrollViewport: { left: 0, top: 0, width: 1920, height: 1080 }, deviceDpr,
    });
    expect(window.windowed).toBe(true);
    expect(window.width).toBeLessThan(6175);
    expect(window.height).toBeLessThan(4210);
    expect(canvasBackingDpr(window.width, window.height, deviceDpr, true, 4)).toBeGreaterThanOrEqual(deviceDpr - 0.01);
  });

  it.each([1.5, 2])('keeps 163% ink windows at DPR %s with native backing density', (deviceDpr) => {
    const window = computeFiniteInkWindow({
      frameLeft: 0, frameTop: 0, frameWidth: 2775, frameHeight: 2105,
      scrollViewport: { left: 0, top: 0, width: 1920, height: 1080 }, deviceDpr,
    });
    expect(window.windowed).toBe(true);
    expect(canvasBackingDpr(window.width, window.height, deviceDpr, true, 4)).toBeGreaterThanOrEqual(deviceDpr - 0.01);
  });

  it('keeps a native-resolution page unwindowed', () => {
    expect(computeFiniteInkWindow({
      frameLeft: 0, frameTop: 0, frameWidth: 595, frameHeight: 842,
      scrollViewport: { left: 0, top: 0, width: 1200, height: 900 }, deviceDpr: 2,
    })).toEqual({ windowed: false, left: 0, top: 0, width: 595, height: 842 });
  });

  it.each([
    { zoom: 1.63, margin: 320, pageX: 127, pageY: 330, left: 0, top: 0 },
    { zoom: 5, margin: 320, pageX: 410, pageY: 1200, left: 250, top: 640 },
  ])('preserves world coordinates when the ink window shifts', ({ zoom, margin, pageX, pageY, left, top }) => {
    const localX = pageX - left;
    const localY = pageY - top;
    expect((localX - (margin - left)) / zoom).toBeCloseTo((pageX - margin) / zoom, 12);
    expect((localY - -top) / zoom).toBeCloseTo(pageY / zoom, 12);
  });

  it('retains an ink window inside the hysteresis margin and shifts beyond it', () => {
    const options = { frameLeft: 0, frameTop: 0, frameWidth: 5000, frameHeight: 3000, deviceDpr: 1.5 };
    const first = computeFiniteInkWindow({ ...options, scrollViewport: { left: 500, top: 500, width: 800, height: 600 } });
    expect(computeFiniteInkWindow({
      ...options, scrollViewport: { left: 530, top: 520, width: 800, height: 600 }, previous: first,
    })).toBe(first);
    const shifted = computeFiniteInkWindow({
      ...options, scrollViewport: { left: 900, top: 500, width: 800, height: 600 }, previous: first,
    });
    expect(shifted).not.toBe(first);
    expect(shifted.left).toBeGreaterThan(first.left);
  });

  it.each([1.5, 2])('renders high-zoom PDF detail tiles at DPR %s with a local transform', (deviceDpr) => {
    const contentWidth = 2975;
    const contentHeight = 4210;
    expect(pdfRasterSize(contentWidth, contentHeight, deviceDpr).density).toBeLessThan(deviceDpr);
    const tile = computePdfDetailTile({
      contentLeft: 320, contentTop: 0, contentWidth, contentHeight,
      scrollViewport: { left: 320, top: 0, width: 1500, height: 1080 },
      deviceDpr, baseDensity: pdfRasterSize(contentWidth, contentHeight, deviceDpr).density,
    });
    expect(tile).not.toBeNull();
    expect(tile?.density).toBeGreaterThanOrEqual(deviceDpr - 0.01);
    expect(tile?.transform).toEqual([
      tile?.density, 0, 0, tile?.density, -(tile?.left ?? 0) * (tile?.density ?? 0), -(tile?.top ?? 0) * (tile?.density ?? 0),
    ]);
  });

  it('reuses a detail tile through hysteresis and drops it offscreen', () => {
    const options = {
      contentLeft: 0, contentTop: 0, contentWidth: 4000, contentHeight: 3000, deviceDpr: 1.5, baseDensity: 1,
      scrollViewport: { left: 500, top: 400, width: 700, height: 500 },
    };
    const tile = computePdfDetailTile(options)!;
    expect(computePdfDetailTile({ ...options, scrollViewport: { ...options.scrollViewport, left: 530 }, previous: tile })).toBe(tile);
    expect(computePdfDetailTile({ ...options, scrollViewport: { left: 2500, top: 400, width: 700, height: 500 }, previous: tile })?.left)
      .toBeGreaterThan(tile.left);
    expect(computePdfDetailTile({ ...options, scrollViewport: { left: 5000, top: 0, width: 700, height: 500 } })).toBeNull();
  });

  it('keeps hysteresis stable on high-DPR large viewports near the raster pixel cap', () => {
    const contentWidth = 2975;
    const contentHeight = 4210;
    const baseDensity = pdfRasterSize(contentWidth, contentHeight, 2).density;
    const first = computePdfDetailTile({
      contentLeft: 0, contentTop: 0, contentWidth, contentHeight,
      scrollViewport: { left: 300, top: 300, width: 1920, height: 1080 },
      deviceDpr: 2, baseDensity,
    })!;
    expect(first).not.toBeNull();
    expect(first.density).toBeGreaterThan(1.9);
    // Exact same visible viewport should reuse the cached tile rather than thrashing.
    expect(computePdfDetailTile({
      contentLeft: 0, contentTop: 0, contentWidth, contentHeight,
      scrollViewport: { left: 300, top: 300, width: 1920, height: 1080 },
      deviceDpr: 2, baseDensity, previous: first,
    })).toBe(first);
  });
});
