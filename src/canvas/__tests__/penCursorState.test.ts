// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';
import { advancePenCursor, computeHoverOpacity, computeWritingTipScale, createPenCursorTracker,
  settlePenCursor, type PenCursorTracker } from '../penCursorState';

function hover(cursor: PenCursorTracker, x: number, y: number, time: number): PenCursorTracker {
  return advancePenCursor(cursor, { x, y, time, buttons: 0, isWriting: false });
}

const shakePath = [0, 24, -8, 24, -8];

function shake(axis: 'x' | 'y', interval = 70, startTime = 0, initial = createPenCursorTracker()): PenCursorTracker {
  return shakePath.reduce((cursor, value, index) => hover(cursor, axis === 'x' ? value : 0,
    axis === 'y' ? value : 0, startTime + index * interval), initial);
}

describe('pen cursor state', () => {
  it('switches immediately between hover and writing for pen contact or pointer buttons', () => {
    const initial = hover(createPenCursorTracker(), 12, 18, 0);
    for (const contact of [{ isWriting: true, buttons: 0 }, { isWriting: false, buttons: 2 }]) {
      const writing = advancePenCursor(initial, { x: 12, y: 18, time: 10, ...contact });
      expect(writing).toMatchObject({ state: 'writing', samples: [], settleAt: null });
      expect(hover(writing, 12, 18, 20).state).toBe('hover');
    }
    expect(initial.samples).toEqual([{ x: 12, y: 18, time: 0 }]);
  });

  it.each(['x', 'y'] as const)('locates after a fast shake along %s and settles using one deadline', (axis) => {
    const located = shake(axis);
    expect(located).toMatchObject({ state: 'locate', settleAt: 700 });
    const moved = hover(located, 20, 20, 325);
    expect(moved.settleAt).toBe(745);
    const jitter = hover(moved, 21, 19, 500);
    expect(jitter.settleAt).toBe(745);
    expect(settlePenCursor(jitter, 744).state).toBe('locate');
    expect(settlePenCursor(jitter, 745)).toMatchObject({ state: 'hover', samples: [], settleAt: null });
    expect(shake(axis, 70, 751, settlePenCursor(jitter, 745)).state).toBe('hover');
    expect(shake(axis, 70, 1250, settlePenCursor(jitter, 745)).state).toBe('locate');
  });

  it('aborts locating immediately on contact and discards the old shake', () => {
    const located = shake('y');
    const writing = advancePenCursor(located, { x: 2, y: 6, time: 300, buttons: 1, isWriting: true });
    expect(writing).toMatchObject({ state: 'writing', samples: [], settleAt: null });
    expect(settlePenCursor(writing, 700)).toBe(writing);
    expect(hover(writing, 2, 6, 310).state).toBe('hover');
  });

  it('requires three reversals, enough travel, and a shake within 350 ms', () => {
    const track = (path: number[]) => path.reduce((cursor, x, index) => hover(cursor, x, 0, index * 30), createPenCursorTracker());
    expect(track([0, 60, 0, 60]).state).toBe('hover');
    expect(track([0, 18, 0, 18, 0]).state).toBe('hover');
    expect(track([0, 20, 0, 20, 0]).state).toBe('locate');
    expect(track(Array.from({ length: 10 }, (_, index) => index % 2 === 0 ? 0 : 11)).state).toBe('hover');
    expect(shake('x', 90).state).toBe('hover');
  });

  it('keeps full opacity and stays in hover during fast straight motion', () => {
    let cursor = createPenCursorTracker();
    for (let index = 0; index < 20; index += 1) {
      cursor = hover(cursor, index * 130, index * 25, index * 3);
      expect(cursor.state).toBe('hover');
      expect(computeHoverOpacity()).toBe(1);
    }
    for (const invalid of [NaN, Infinity, -1, 0, 1.01]) expect(computeHoverOpacity(invalid)).toBe(1);
    expect(computeHoverOpacity(1)).toBeCloseTo(0.55);
  });

  it('clamps the pressure-scaled tip and handles absent pressure', () => {
    expect(computeWritingTipScale(-2)).toBe(0.55);
    expect(computeWritingTipScale(2)).toBe(1.35);
    expect(computeWritingTipScale(0.25)).toBeLessThan(computeWritingTipScale(0.75));
    expect(computeWritingTipScale(NaN)).toBe(computeWritingTipScale(0.5));
  });
});

function penEvent(type: string, x: number, y: number, time: number, buttons = 0): PointerEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons });
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    pointerType: { value: 'pen' },
    isPrimary: { value: true },
    pressure: { value: buttons ? 0.8 : 0 },
    tiltX: { value: 0 },
    tiltY: { value: 0 },
    timeStamp: { value: time },
  });
  return event as PointerEvent;
}

it('updates the live nib DOM for locate, contact, lift, settle and leave', async () => {
  const board = newDocument('board', 'Pen cursor', 'pen-cursor');
  const targetId = `board:${board.id}` as const;
  useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id, hydrated: true }, true);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  try {
    await act(() => root.render(createElement(CanvasInteractionProvider, { onOpenPdf: () => undefined,
      children: createElement(InkCanvas, { targetId, zoom: 1 }) })));
    const canvas = mount.querySelector<HTMLDivElement>('.ink-canvas')!;
    const nib = canvas.querySelector<HTMLDivElement>('.ink-nib')!;
    Object.assign(canvas, {
      setPointerCapture: () => undefined,
      hasPointerCapture: () => true,
      releasePointerCapture: () => undefined,
    });

    const dispatch = async (event: PointerEvent) => { await act(() => { canvas.dispatchEvent(event); }); };
    const hoverShake = async (start: number) => {
      for (const [index, x] of shakePath.entries()) await dispatch(penEvent('pointermove', 80 + x, 60, start + index * 70));
    };
    await dispatch(penEvent('pointermove', 40, 60, 0));
    expect(nib.dataset).toMatchObject({ nibState: 'hover', nibTool: 'pen' });
    await act(() => useInkStore.getState().setActiveTool('highlighter'));
    expect(nib.dataset.nibTool).toBe('highlighter');
    expect(nib.style.getPropertyValue('--nib-ink')).toBe(useInkStore.getState().activeBrushPreset.color);
    await act(() => useInkStore.getState().setActiveTool('gel'));
    await useInkStore.getState().flushPersistence();

    vi.useFakeTimers();
    await hoverShake(1000);
    expect(nib.dataset.nibState).toBe('locate');
    expect(nib.style.getPropertyValue('--nib-hover-opacity') || '1').toBe('1');

    await dispatch(penEvent('pointerdown', 72, 60, 1290, 1));
    expect(nib.dataset.nibState).toBe('writing');
    expect(Number(nib.style.getPropertyValue('--nib-pressure-scale'))).toBeCloseTo(computeWritingTipScale(0.8));
    await dispatch(penEvent('pointerup', 72, 60, 1300));
    expect(nib.dataset.nibState).toBe('hover');

    await hoverShake(2500);
    expect(nib.dataset.nibState).toBe('locate');
    await act(() => { vi.advanceTimersByTime(419); });
    expect(nib.dataset.nibState).toBe('locate');
    await act(() => { vi.advanceTimersByTime(1); });
    expect(nib.dataset.nibState).toBe('hover');

    await hoverShake(4000);
    expect(nib.dataset.nibState).toBe('locate');
    await dispatch(penEvent('pointerout', 200, 60, 4300));
    expect(canvas.dataset.nibVisible).toBeUndefined();
    expect(nib.dataset.nibState).toBe('hover');
  } finally {
    await act(() => root.unmount());
    vi.useRealTimers();
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
