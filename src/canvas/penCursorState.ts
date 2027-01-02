import { measureNibShake } from './nibLocate';

export type PenCursorState = 'writing' | 'hover' | 'locate';
export type PenCursorTool = 'pen' | 'highlighter' | 'eraser';

interface HoverSample {
  x: number;
  y: number;
  time: number;
}

interface PenCursorInput extends HoverSample {
  buttons: number;
  isWriting: boolean;
}

export interface PenCursorTracker {
  state: PenCursorState;
  samples: readonly HoverSample[];
  lastLocateAt: number;
  settleAt: number | null;
}

const shakeWindowMs = 350;
const locateCooldownMs = 900;
const settleMs = 420;
const motionWindowMs = 120;
const motionDistancePx = 12;

export function createPenCursorTracker(): PenCursorTracker {
  return { state: 'hover', samples: [], lastLocateAt: -Infinity, settleAt: null };
}

export function settlePenCursor(cursor: PenCursorTracker, time: number): PenCursorTracker {
  if (cursor.settleAt === null || time < cursor.settleAt) return cursor;
  return { ...cursor, state: 'hover', samples: [], settleAt: null };
}

export function advancePenCursor(cursor: PenCursorTracker, input: PenCursorInput): PenCursorTracker {
  if (input.isWriting || input.buttons !== 0) {
    if (cursor.state === 'writing') return cursor;
    return { ...cursor, state: 'writing', samples: [], settleAt: null };
  }

  const { x, y, time } = input;
  const sample = { x, y, time };
  const current = settlePenCursor(cursor, time);
  if (current.state === 'locate') {
    const anchor = current.samples[0];
    if (time - anchor.time > motionWindowMs) return { ...current, samples: [sample] };
    if (Math.max(Math.abs(x - anchor.x), Math.abs(y - anchor.y)) < motionDistancePx) return current;
    return { ...current, samples: [sample], settleAt: time + settleMs };
  }
  if (current.state === 'writing') return { ...current, state: 'hover', samples: [sample] };
  if (time - current.lastLocateAt < locateCooldownMs) return current;

  const previous = current.samples.at(-1);
  const elapsed = previous ? time - previous.time : Infinity;
  if (previous && elapsed >= 0 && elapsed <= shakeWindowMs && x === previous.x && y === previous.y) return current;
  const recent = elapsed < 0 ? [] : current.samples.filter((point) => time - point.time <= shakeWindowMs);
  const samples = [...recent, sample];
  if (samples.length >= 5) {
    const horizontal = measureNibShake(samples, 'x');
    const vertical = measureNibShake(samples, 'y');
    if ([horizontal, vertical].some(({ reversals, travel }) => reversals >= 3 && travel >= 80 &&
      travel >= Math.max(horizontal.travel, vertical.travel))) {
      return { state: 'locate', samples: [sample], lastLocateAt: time, settleAt: time + settleMs };
    }
  }
  return { ...current, samples };
}

export function computeWritingTipScale(pressure: number): number {
  const value = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0.5;
  return 0.55 + (1.35 - 0.55) * value * value * (3 - 2 * value);
}

export function computeHoverOpacity(hoverDistance?: number): number {
  return hoverDistance !== undefined && hoverDistance > 0 && hoverDistance <= 1 ? 1 - 0.45 * hoverDistance : 1;
}
