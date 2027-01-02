// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InkSelection, Stroke } from '../../types/ink';
import { SelectionBox } from '../SelectionBox';

const noop = () => {};

function makeStroke(): Stroke {
  return {
    id: 'stroke-1',
    targetId: 'board:doc-1',
    layerId: 'layer-1',
    cluster_id: null,
    dirty: false,
    points: [
      { x: 200, y: 240, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 280, y: 300, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    brush: { id: 'brush-1', name: 'Ballpoint', kind: 'ballpoint', color: '#202124', size: 4, opacity: 1, smoothing: 0.4 },
    bbox: { minX: 200, minY: 240, maxX: 280, maxY: 300 },
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeSelection(stroke: Stroke): InkSelection {
  return { strokes: [stroke], images: [], notes: [], clips: [], docRefs: [], pageFrames: [] };
}

function renderSelection(onBrushPreview: (patch: Partial<Stroke['brush']> | null) => void) {
  const stroke = makeStroke();
  return render(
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
}

afterEach(cleanup);

describe('SelectionBox brush popover outside dismissal', () => {
  it('keeps the brush popover open for inside pointerdown and clears preview when dismissed outside', () => {
    const onBrushPreview = vi.fn();
    renderSelection(onBrushPreview);

    fireEvent.click(document.querySelector('[aria-label="编辑笔迹"]')!);
    const popover = document.querySelector('[aria-label="笔迹设置"]');
    expect(popover).not.toBeNull();

    fireEvent.pointerDown(popover!);
    expect(document.querySelector('[aria-label="笔迹设置"]')).not.toBeNull();
    expect(onBrushPreview).not.toHaveBeenCalled();

    fireEvent.pointerDown(document.body);
    expect(onBrushPreview).toHaveBeenCalledWith(null);
    expect(document.querySelector('[aria-label="笔迹设置"]')).toBeNull();
  });
});
