import { describe, expect, it } from 'vitest';
import {
  clampCropActionBarTop,
  placeSelectionPanel,
  placeSelectionToolbar,
  SELECTION_TOOLBAR_BOTTOM_INSET,
  SELECTION_TOOLBAR_TOP_INSET,
} from '../selectionToolbarPlacement';

const size = { width: 300, height: 44 };
const margin = 6;

describe('selection toolbar viewport placement', () => {
  it('keeps the measured toolbar away from the left edge', () => {
    const placed = placeSelectionToolbar({ x: 2, aboveBottom: 180, belowBottom: 260 }, size, { width: 640, height: 480 });
    expect(placed.left - size.width / 2).toBe(margin);
  });

  it('keeps the measured toolbar away from the right edge', () => {
    const placed = placeSelectionToolbar({ x: 638, aboveBottom: 180, belowBottom: 260 }, size, { width: 640, height: 480 });
    expect(placed.left + size.width / 2).toBe(640 - margin);
  });

  it('places the toolbar below a selection near the top edge when below clears the safe top inset', () => {
    const placed = placeSelectionToolbar({ x: 320, aboveBottom: 48, belowBottom: 160 }, size, { width: 640, height: 480 });
    expect(placed.top).toBeGreaterThanOrEqual(SELECTION_TOOLBAR_TOP_INSET);
    expect(placed.top).toBe(160 - size.height);
  });

  it('clamps fallback top to default minTop (100) and custom minTop (146) when neither above nor below fits', () => {
    const defaultClamped = placeSelectionToolbar({ x: 320, aboveBottom: 48, belowBottom: 94 }, size, { width: 640, height: 480 });
    expect(defaultClamped.top).toBe(SELECTION_TOOLBAR_TOP_INSET);
    expect(defaultClamped.bottom).toBe(SELECTION_TOOLBAR_TOP_INSET + size.height);

    const workspaceClamped = placeSelectionToolbar({ x: 320, aboveBottom: 90, belowBottom: 170 }, size, { width: 640, height: 480 }, 146);
    expect(workspaceClamped.top).toBe(146);
    expect(workspaceClamped.bottom).toBe(146 + size.height);
  });

  it('places the toolbar above a selection near the bottom edge and clamps to viewport.height - 84', () => {
    const placed = placeSelectionToolbar({ x: 320, aboveBottom: 360, belowBottom: 470 }, size, { width: 640, height: 480 });
    expect(placed.top).toBe(360 - size.height);
    expect(placed.bottom).toBeLessThanOrEqual(480 - SELECTION_TOOLBAR_BOTTOM_INSET);

    const clamped = placeSelectionToolbar({ x: 320, aboveBottom: 450, belowBottom: 475 }, size, { width: 640, height: 480 });
    expect(clamped.bottom).toBe(480 - SELECTION_TOOLBAR_BOTTOM_INSET);
    expect(clamped.top).toBe(480 - SELECTION_TOOLBAR_BOTTOM_INSET - size.height);
  });

  it('clamps safely on short viewports where maxTop < minTop without inverted bounds', () => {
    const shortViewport = { width: 640, height: 160 };
    const placed = placeSelectionToolbar({ x: 320, aboveBottom: 20, belowBottom: 150 }, size, shortViewport, 146);
    expect(placed.top).toBeGreaterThanOrEqual(margin);
    expect(placed.bottom).toBe(shortViewport.height - SELECTION_TOOLBAR_BOTTOM_INSET);
    expect(placed.top).toBe(placed.bottom - size.height);
  });

  it.each([
    { viewport: { width: 280, height: 160 }, size: { width: 420, height: 220 } },
    { viewport: { width: 160, height: 90 }, size: { width: 420, height: 220 } },
    { viewport: { width: 7, height: 5 }, size: { width: 420, height: 220 } },
  ])('constrains toolbar dimensions in a narrow or short split-pane viewport %#', ({ viewport, size: measured }) => {
    const placed = placeSelectionToolbar({ x: viewport.width / 2, aboveBottom: 2, belowBottom: viewport.height - 2 }, measured, viewport);
    expect(placed.maxWidth).toBe(Math.max(0, viewport.width - Math.min(margin, viewport.width / 2) * 2));
    expect(placed.maxHeight).toBe(Math.max(0, viewport.height - Math.min(margin, viewport.height / 2) * 2));
    expect(placed.left - Math.min(measured.width, placed.maxWidth) / 2).toBeGreaterThanOrEqual(0);
    expect(placed.left + Math.min(measured.width, placed.maxWidth) / 2).toBeLessThanOrEqual(viewport.width);
    expect(placed.top).toBeGreaterThanOrEqual(0);
    expect(placed.bottom).toBeLessThanOrEqual(viewport.height);
  });

  it.each([
    { viewport: { width: 320, height: 180 }, toolbar: { left: 0, top: 80, bottom: 110 } },
    { viewport: { width: 320, height: 180 }, toolbar: { left: 320, top: 80, bottom: 170 } },
    { viewport: { width: 150, height: 96 }, toolbar: { left: 75, top: 32, bottom: 64 } },
  ])('keeps sub-popover horizontal and vertical bounds valid in split panes %#', ({ viewport, toolbar }) => {
    const placement = placeSelectionPanel({ ...toolbar, maxWidth: viewport.width, maxHeight: viewport.height }, 246, viewport);
    const panelLeft = toolbar.left + placement.offset - placement.width / 2;
    expect(panelLeft).toBeGreaterThanOrEqual(0);
    expect(panelLeft + placement.width).toBeLessThanOrEqual(viewport.width);
    expect(placement.maxHeight).toBeGreaterThanOrEqual(0);
    expect(placement.maxHeight).toBeLessThanOrEqual(viewport.height);
  });
});

describe('crop action bar vertical clamping', () => {
  it('clamps between safe top inset (100) and bottom inset (viewport.height - 84)', () => {
    expect(clampCropActionBarTop(10, 900)).toBe(SELECTION_TOOLBAR_TOP_INSET);
    expect(clampCropActionBarTop(48, 900)).toBe(SELECTION_TOOLBAR_TOP_INSET);
    expect(clampCropActionBarTop(320, 900)).toBe(320);
    expect(clampCropActionBarTop(860, 900)).toBe(900 - SELECTION_TOOLBAR_BOTTOM_INSET);
  });

  it('guards very short viewports where maxBottom < minTop', () => {
    expect(clampCropActionBarTop(10, 150)).toBe(150 - SELECTION_TOOLBAR_BOTTOM_INSET);
    expect(clampCropActionBarTop(200, 150)).toBe(150 - SELECTION_TOOLBAR_BOTTOM_INSET);
    expect(clampCropActionBarTop(50, 40)).toBe(0);
  });
});
