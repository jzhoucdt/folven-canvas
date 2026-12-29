import { expect, it, vi } from 'vitest';
import { CanvasMemoryGovernor } from '../../runtime/canvasMemoryGovernor';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { canvasBackingDpr, subscribeCanvasBackingDprPressure } from '../canvasBackingDpr';

const MiB = 1024 * 1024;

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
  vi.stubGlobal('navigator', { deviceMemory: 8 });
  let bytes = 150;
  const governor = new CanvasMemoryGovernor({ softBudgetBytes: 100, hardBudgetBytes: 150 });
  governor.register({ id: 'resident', tier: 1, getBytes: () => bytes, evict: () => 0 });
  const onChange = vi.fn();
  const unsubscribe = subscribeCanvasBackingDprPressure(onChange, governor, { allowDesktopReduction: true });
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
    governor.enforceBudget(4000);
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
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each([
  { deviceMemory: undefined, expectedChanges: [], expectedPressure: 'critical' },
  { deviceMemory: 8, expectedChanges: [], expectedPressure: 'critical' },
  { deviceMemory: 4, expectedChanges: [[true]], expectedPressure: 'high' },
])('holds a stable backing DPR under sustained load with deviceMemory $deviceMemory', ({
  deviceMemory, expectedChanges, expectedPressure,
}) => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('navigator', { deviceMemory });
  const governor = new CanvasMemoryGovernor({ softBudgetBytes: 640 * MiB, hardBudgetBytes: 896 * MiB });
  let tileBytes = 260 * MiB;
  governor.register({ id: 'fixed', tier: 1, getBytes: () => 680 * MiB, evict: () => 0 });
  governor.register({ id: 'tiles', tier: 2, getBytes: () => tileBytes, evict: () => 0 });
  const onChange = vi.fn((reduced: boolean) => { tileBytes = (reduced ? 65 : 260) * MiB; });
  const unsubscribe = subscribeCanvasBackingDprPressure(onChange, governor);
  try {
    for (let second = 0; second < 12; second++) {
      governor.enforceBudget();
      vi.advanceTimersByTime(1000);
    }
    expect(governor.getPressure()).toBe(expectedPressure);
    expect(onChange.mock.calls).toEqual(expectedChanges);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    unsubscribe();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('stays reduced through moderate pressure and restores only below half the soft budget in normal pressure', () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('navigator', { deviceMemory: 2 });
  const governor = new CanvasMemoryGovernor({ softBudgetBytes: 640 * MiB, hardBudgetBytes: 896 * MiB });
  let bytes = 940 * MiB;
  governor.register({ id: 'resident', tier: 1, getBytes: () => bytes, evict: () => 0 });
  const onChange = vi.fn();
  const unsubscribe = subscribeCanvasBackingDprPressure(onChange, governor);
  try {
    governor.enforceBudget();
    vi.advanceTimersByTime(1000);
    expect(onChange.mock.calls).toEqual([[true]]);

    bytes = 450 * MiB;
    governor.enforceBudget();
    vi.advanceTimersByTime(1000);
    expect(governor.getPressure()).toBe('moderate');
    expect(onChange.mock.calls).toEqual([[true]]);

    bytes = 350 * MiB;
    governor.enforceBudget();
    vi.advanceTimersByTime(1000);
    expect(governor.getPressure()).toBe('normal');
    expect(onChange.mock.calls).toEqual([[true]]);

    bytes = 320 * MiB;
    governor.enforceBudget();
    vi.advanceTimersByTime(1000);
    expect(governor.getPressure()).toBe('normal');
    expect(onChange.mock.calls).toEqual([[true]]);

    bytes--;
    governor.enforceBudget();
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  } finally {
    unsubscribe();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
