import { expect, it, vi } from 'vitest';
import { CanvasMemoryGovernor } from '../../runtime/canvasMemoryGovernor';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { canvasBackingDpr, subscribeCanvasBackingDprPressure } from '../canvasBackingDpr';

it('keeps a zoomed PDF page at native 150% density with paper, two ink bands and a scratch buffer', () => {
  expect(canvasBackingDpr(1600, 2200, 1.5, true, 4)).toBe(1.5);
});

it('keeps infinite canvases at native density through a 4K backing surface', () => {
  expect(canvasBackingDpr(1707, 960, 1.5, false, 5)).toBe(1.5);
  expect(canvasBackingDpr(2560, 1440, 1.5, false, 5)).toBe(1.5);
  expect(canvasBackingDpr(1920, 1080, 2, false, 5)).toBe(2);
});

it('uses native canvas backing density through moderate and high pressure', () => {
  for (const pressure of ['normal', 'moderate', 'high'] as const) {
    expect(canvasBackingDpr(1400, 900, 2, false, 1, pressure)).toBe(2);
  }
  expect(canvasBackingDpr(1400, 900, 2, false, 1, 'critical')).toBe(1);
});

it('waits for sustained critical pressure and applies backing size changes only when writing is idle', () => {
  vi.useFakeTimers();
  let bytes = 150;
  const governor = new CanvasMemoryGovernor({ softBudgetBytes: 100, hardBudgetBytes: 150 });
  governor.register({ id: 'resident', tier: 1, getBytes: () => bytes, evict: () => 0 });
  const onChange = vi.fn();
  const unsubscribe = subscribeCanvasBackingDprPressure(onChange, governor);
  try {
    governor.enforceBudget(0);
    vi.advanceTimersByTime(500);
    enterWritingFreeze();
    vi.advanceTimersByTime(2000);
    expect(onChange).not.toHaveBeenCalled();

    exitWritingFreeze(0);
    bytes = 149;
    vi.advanceTimersByTime(1000);
    expect(onChange).not.toHaveBeenCalled();
    bytes = 150;
    vi.advanceTimersByTime(999);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange.mock.calls).toEqual([[true]]);

    enterWritingFreeze();
    bytes = 0;
    governor.enforceBudget(5000);
    governor.enforceBudget(6000);
    expect(governor.getPressure()).toBe('normal');
    expect(onChange.mock.calls).toEqual([[true]]);
    exitWritingFreeze(0);
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  } finally {
    unsubscribe();
    resetWritingFreezeForTest();
    vi.useRealTimers();
  }
});
