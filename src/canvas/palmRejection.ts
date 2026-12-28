import type { StylusSettings } from '../types/ink';
import type { Point } from './geometry';
import { isPenContact } from './stylusButtons';

type PenEvent = Pick<PointerEvent, 'pointerType' | 'pointerId' | 'type' | 'buttons' | 'button' | 'pressure'>;
type TouchEventPoint = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;
type TouchSettings = Pick<StylusSettings, 'palmRejection' | 'allowMouseAndTouchDraw'>;

export const STYLUS_SEEN_SESSION_KEY = 'folven.stylus-seen';
export const PALM_REJECTION_HINT_COOLDOWN_MS = 60_000;

let fallbackStylusSeen = false;

export function readStylusSeenSession(): boolean {
  try {
    if (typeof globalThis.sessionStorage !== 'undefined') {
      return globalThis.sessionStorage.getItem(STYLUS_SEEN_SESSION_KEY) === '1';
    }
  } catch {
    // Fall back to in-memory session state when sessionStorage is unavailable.
  }
  return fallbackStylusSeen;
}

export function writeStylusSeenSession(seen: boolean): void {
  fallbackStylusSeen = seen;
  try {
    if (typeof globalThis.sessionStorage === 'undefined') return;
    if (seen) globalThis.sessionStorage.setItem(STYLUS_SEEN_SESSION_KEY, '1');
    else globalThis.sessionStorage.removeItem(STYLUS_SEEN_SESSION_KEY);
  } catch {
    // Ignore storage access errors in restricted environments.
  }
}

export function isPalmRejectionActive(
  settings: Pick<StylusSettings, 'palmRejection'>,
  stylusSeen: boolean,
): boolean {
  return settings.palmRejection && stylusSeen;
}

export function isTouchBlockedBySettings(settings: TouchSettings, stylusSeen: boolean): boolean {
  return isPalmRejectionActive(settings, stylusSeen) || !settings.allowMouseAndTouchDraw;
}

/** Shared by sibling canvas surfaces so a palm on the next page cannot draw there. */
export class PalmRejectionController {
  private readonly pens = new Set<number>();
  private readonly touchCancellations = new Set<() => void>();
  private readonly stylusSeenListeners = new Set<() => void>();
  private cooldownUntil = -Infinity;
  private _stylusSeen: boolean;

  constructor(private readonly cooldownMs = 350, initialStylusSeen = false) {
    this._stylusSeen = initialStylusSeen;
  }

  onPenContact(cancelTouch: () => void): () => void {
    this.touchCancellations.add(cancelTouch);
    return () => { this.touchCancellations.delete(cancelTouch); };
  }

  onStylusSeen(listener: () => void): () => void {
    this.stylusSeenListeners.add(listener);
    return () => { this.stylusSeenListeners.delete(listener); };
  }

  observe(event: PenEvent, now = performance.now()): void {
    if (event.pointerType !== 'pen') return;
    if (!this._stylusSeen) {
      this._stylusSeen = true;
      for (const listener of this.stylusSeenListeners) listener();
    }
    const active = this.pens.has(event.pointerId);
    if (isPenContact(event, active)) {
      if (active) return;
      this.pens.add(event.pointerId);
      for (const cancel of this.touchCancellations) cancel();
    } else if (this.pens.delete(event.pointerId)) {
      this.cooldownUntil = now + this.cooldownMs;
    }
  }

  reset(): void {
    this.pens.clear();
    this.cooldownUntil = -Infinity;
  }

  get penActive(): boolean { return this.pens.size > 0; }
  get stylusSeen(): boolean { return this._stylusSeen; }

  route(event: Pick<PointerEvent, 'pointerType'>, settings: TouchSettings, now = performance.now()) {
    if (event.pointerType !== 'touch') return 'tool';
    // Freeze the camera under a writing nib. After lift, navigation can resume immediately.
    if (this.penActive) return 'ignore';
    if (now < this.cooldownUntil || isTouchBlockedBySettings(settings, this._stylusSeen)) return 'navigate';
    return 'tool';
  }
}

/** Throttles and remembers dismissal of the palm-rejection recovery pill for the session. */
export class PalmRejectionHintController {
  private dismissed = false;
  private lastShownAt = -Infinity;

  constructor(private readonly cooldownMs = PALM_REJECTION_HINT_COOLDOWN_MS) {}

  tryShow(now = Date.now()): boolean {
    if (this.dismissed || now - this.lastShownAt < this.cooldownMs) return false;
    this.lastShownAt = now;
    return true;
  }

  dismiss(): void {
    this.dismissed = true;
  }

  reset(): void {
    this.dismissed = false;
    this.lastShownAt = -Infinity;
  }
}

/** One gesture per viewport, in CSS pixels. The surviving finger continues without a jump. */
export class TouchNavigation {
  private readonly fingers = new Map<number, Point>();

  get size(): number { return this.fingers.size; }
  has(id: number): boolean { return this.fingers.has(id); }
  end(id: number): boolean { return this.fingers.delete(id); }
  clear(): void { this.fingers.clear(); }

  start({ pointerId, clientX, clientY }: TouchEventPoint): boolean {
    if (this.size >= 2) return false;
    this.fingers.set(pointerId, { x: clientX, y: clientY });
    return true;
  }

  move({ pointerId, clientX, clientY }: TouchEventPoint) {
    const previous = this.fingers.get(pointerId);
    if (!previous) return null;
    const dx = clientX - previous.x;
    const dy = clientY - previous.y;
    this.fingers.set(pointerId, { x: clientX, y: clientY });
    if (this.size === 1) return { kind: 'pan' as const, dx, dy };

    const [first, second] = this.fingers.keys();
    const other = this.fingers.get(first === pointerId ? second : first)!;
    const before = Math.hypot(previous.x - other.x, previous.y - other.y);
    const after = Math.hypot(clientX - other.x, clientY - other.y);
    return {
      kind: 'pinch' as const,
      anchor: { clientX: (previous.x + other.x) / 2, clientY: (previous.y + other.y) / 2 },
      scale: before < 1 || after < 1 ? 1 : after / before,
      dx: dx / 2, dy: dy / 2,
    };
  }
}
