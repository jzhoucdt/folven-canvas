// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InkSelection, Stroke } from '../../types/ink';
import { SelectionBox } from '../SelectionBox';
import { SELECTION_TOOLBAR_BOTTOM_INSET, SELECTION_TOOLBAR_TOP_INSET } from '../selectionToolbarPlacement';

const noop = () => {};

function makeStroke(minY: number, maxY: number): Stroke {
  return {
    id: 'stroke-1',
    targetId: 'board:doc-1',
    layerId: 'layer-1',
    cluster_id: null,
    dirty: false,
    points: [
      { x: 200, y: minY, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 280, y: maxY, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    brush: { id: 'brush-1', name: 'Ballpoint', kind: 'ballpoint', color: '#202124', size: 4, opacity: 1, smoothing: 0.4 },
    bbox: { minX: 200, minY, maxX: 280, maxY },
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeSelection(stroke: Stroke): InkSelection {
  return { strokes: [stroke], images: [], notes: [], clips: [], docRefs: [], pageFrames: [] };
}

afterEach(cleanup);

describe('SelectionBox brush popover dismissal and safe inset clamping', () => {
  it('dismisses the brush popover and clears brush preview on outside pointerdown', () => {
    const stroke = makeStroke(240, 300);
    const onBrushPreview = vi.fn();
    render(
      <SelectionBox
        box={stroke.bbox}
        targetId="board:doc-1"
        camera={{ x: 0, y: 0, zoom: 1 }}
        preview={{ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }}
        selection={makeSelection(stroke)}
        rotationDegrees={null}
        scalePercent={null}
        isTransforming={false}
        lockStrokeWidth={false}
        onToggleLockStrokeWidth={noop}
        onFlipHorizontal={noop}
        onFlipVertical={noop}
        viewport={{ width: 1200, height: 900 }}
        onStart={noop}
        brushDraft={{ size: 8 }}
        onBrushPreview={onBrushPreview}
        onBrushChange={noop}
        onCrop={noop}
        onKeepForeground={noop}
        onDuplicate={noop}
        onCopy={noop}
        onDelete={noop}
        onTransfer={() => false}
      />,
    );

    const toggle = document.querySelector('[aria-label="编辑笔迹"]') as HTMLButtonElement;
    fireEvent.click(toggle);
    expect(document.querySelector('[aria-label="笔迹设置"]')).not.toBeNull();

    // Clicking inside the brush popover keeps it open.
    fireEvent.pointerDown(document.querySelector('[aria-label="笔迹设置"]')!);
    expect(document.querySelector('[aria-label="笔迹设置"]')).not.toBeNull();
    expect(onBrushPreview).not.toHaveBeenCalled();

    // Clicking inside the portaled brush-kind LiquidSelect menu keeps it open.
    fireEvent.click(document.querySelector('[aria-label="笔型"]')!);
    const option = document.querySelector('[role="option"]');
    expect(option).not.toBeNull();
    fireEvent.pointerDown(option!);
    expect(document.querySelector('[aria-label="笔迹设置"]')).not.toBeNull();

    // Clicking outside the toolbar dismisses the brush popover and clears preview.
    fireEvent.pointerDown(document.body);
    expect(onBrushPreview).toHaveBeenCalledWith(null);
    expect(document.querySelector('[aria-label="笔迹设置"]')).toBeNull();
  });

  it('clamps SelectionBox toolbar top and bottom to safe viewport insets', () => {
    const topStroke = makeStroke(10, 40);
    const { rerender } = render(
      <SelectionBox
        box={topStroke.bbox}
        targetId="board:doc-1"
        camera={{ x: 0, y: 0, zoom: 1 }}
        preview={{ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }}
        selection={makeSelection(topStroke)}
        rotationDegrees={null}
        scalePercent={null}
        isTransforming={false}
        lockStrokeWidth={false}
        onToggleLockStrokeWidth={noop}
        onFlipHorizontal={noop}
        onFlipVertical={noop}
        viewport={{ width: 1200, height: 900 }}
        onStart={noop}
        brushDraft={null}
        onBrushPreview={noop}
        onBrushChange={noop}
        onCrop={noop}
        onKeepForeground={noop}
        onDuplicate={noop}
        onCopy={noop}
        onDelete={noop}
        onTransfer={() => false}
      />,
    );

    const toolbar = document.querySelector('.ink-selection-actions') as HTMLElement;
    expect(parseFloat(toolbar.style.top)).toBeGreaterThanOrEqual(SELECTION_TOOLBAR_TOP_INSET + 42);

    const bottomStroke = makeStroke(860, 890);
    rerender(
      <SelectionBox
        box={bottomStroke.bbox}
        targetId="board:doc-1"
        camera={{ x: 0, y: 0, zoom: 1 }}
        preview={{ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }}
        selection={makeSelection(bottomStroke)}
        rotationDegrees={null}
        scalePercent={null}
        isTransforming={false}
        lockStrokeWidth={false}
        onToggleLockStrokeWidth={noop}
        onFlipHorizontal={noop}
        onFlipVertical={noop}
        viewport={{ width: 1200, height: 900 }}
        onStart={noop}
        brushDraft={null}
        onBrushPreview={noop}
        onBrushChange={noop}
        onCrop={noop}
        onKeepForeground={noop}
        onDuplicate={noop}
        onCopy={noop}
        onDelete={noop}
        onTransfer={() => false}
      />,
    );

    expect(parseFloat(toolbar.style.top)).toBeLessThanOrEqual(900 - SELECTION_TOOLBAR_BOTTOM_INSET);
  });
});
