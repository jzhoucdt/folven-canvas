import { describe, expect, it } from 'vitest';
import { hasSelectionLiftCoordinates, isTrustedSelectionLiftPointer, isWithinStationarySlop, selectionLiftTiming } from '../selectionLift';

describe('selection lift pointer validation', () => {
  it('requires a browser-trusted primary mouse, pen, or touch pointer', () => {
    const event = { isTrusted: true, isPrimary: true, pointerId: 1, pointerType: 'pen' } as PointerEvent;
    expect(isTrustedSelectionLiftPointer(event)).toBe(true);
    expect(isTrustedSelectionLiftPointer({ ...event, isTrusted: false })).toBe(false);
    expect(isTrustedSelectionLiftPointer({ ...event, isPrimary: false })).toBe(false);
    expect(isTrustedSelectionLiftPointer({ ...event, pointerId: 0 })).toBe(false);
    expect(isTrustedSelectionLiftPointer({ ...event, pointerType: '' })).toBe(false);
  });

  it('rejects the origin and non-finite points while preserving screen edges', () => {
    expect(hasSelectionLiftCoordinates(0, 0)).toBe(false);
    expect(hasSelectionLiftCoordinates(Number.NaN, 5)).toBe(false);
    expect(hasSelectionLiftCoordinates(5, Number.POSITIVE_INFINITY)).toBe(false);
    expect(hasSelectionLiftCoordinates(0, 12)).toBe(true);
    expect(hasSelectionLiftCoordinates(-12, 0)).toBe(true);
  });
});

describe('selection lift thresholds', () => {
  it('uses mouse move and hold thresholds', () => {
    expect(selectionLiftTiming('mouse')).toEqual({
      moveThreshold: 3,
      stationarySlop: 5,
      stageAfterMs: 220,
      liftAfterMs: 380,
    });
  });

  it('tolerates eight pixels of pen jitter within the hold window', () => {
    const timing = selectionLiftTiming('pen');
    expect(timing).toEqual({ moveThreshold: 9, stationarySlop: 9, stageAfterMs: 200, liftAfterMs: 360 });
    expect(isWithinStationarySlop({ x: 10, y: 20 }, { x: 18, y: 20 }, timing.stationarySlop)).toBe(true);
    expect(isWithinStationarySlop({ x: 10, y: 20 }, { x: 20, y: 20 }, timing.stationarySlop)).toBe(false);
  });
});
