import { useCallback, useEffect, useRef, useState } from 'react';

export type PresenceState = 'open' | 'closing';

type PresencePhase = 'unmounted' | PresenceState;

/** Default bounded fallback timeout (ms) slightly above `--overlay-exit-dur` (160ms). */
export const OVERLAY_EXIT_MS = 180;

export interface PresenceTransitionOptions {
  /** Fallback timeout (ms) if `transitionend` does not fire. Defaults to `OVERLAY_EXIT_MS`. */
  exitMs?: number;
  /** Called once after the overlay transitions from mounted to unmounted. */
  onExited?: () => void;
}

export interface PresenceTransitionResult {
  /** True while the overlay should remain mounted (`open` or `closing`). */
  mounted: boolean;
  /** Attribute value for `data-state` (`"open"` or `"closing"`). */
  state: PresenceState;
  /** Attach to the transitioning element's `onTransitionEnd`. */
  onTransitionEnd: (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => void;
}

/**
 * Returns true when reduced motion is active or when running without a browser
 * `matchMedia` implementation (SSR / jsdom without a motion stub).
 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches);
}

/**
 * Shared overlay presence lifecycle hook.
 * Keeps a node mounted during its `closing` phase until `transitionend` fires
 * on the element itself or a bounded fallback timer elapses. Reopening mid-exit
 * cancels any pending exit timer immediately, and `prefers-reduced-motion: reduce`
 * unmounts synchronously with zero delay.
 */
export function usePresenceTransition(
  open: boolean,
  options: PresenceTransitionOptions = {},
): PresenceTransitionResult {
  const { exitMs = OVERLAY_EXIT_MS, onExited } = options;
  const [phase, setPhase] = useState<PresencePhase>(open ? 'open' : 'unmounted');
  const [prevOpen, setPrevOpen] = useState(open);

  const phaseRef = useRef<PresencePhase>(phase);
  const timerRef = useRef<number | null>(null);
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setPhase('open');
    } else if (phase !== 'unmounted') {
      setPhase(prefersReducedMotion() ? 'unmounted' : 'closing');
    }
  }

  phaseRef.current = phase;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (phase !== 'closing') {
      clearTimer();
      return;
    }
    if (prefersReducedMotion()) {
      clearTimer();
      setPhase('unmounted');
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      phaseRef.current = 'unmounted';
      setPhase('unmounted');
    }, Math.max(0, exitMs));
    return clearTimer;
  }, [phase, exitMs, clearTimer]);

  const wasMountedRef = useRef(phase !== 'unmounted');
  useEffect(() => {
    const isMounted = phase !== 'unmounted';
    if (wasMountedRef.current && !isMounted) {
      onExitedRef.current?.();
    }
    wasMountedRef.current = isMounted;
  }, [phase]);

  const onTransitionEnd = useCallback(
    (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
      if (event.target !== event.currentTarget) return;
      if (phaseRef.current !== 'closing') return;
      clearTimer();
      phaseRef.current = 'unmounted';
      setPhase('unmounted');
    },
    [clearTimer],
  );

  return {
    mounted: phase !== 'unmounted',
    state: phase === 'closing' ? 'closing' : 'open',
    onTransitionEnd,
  };
}

/**
 * Companion to `usePresenceTransition` for data-driven overlays (toasts, banners):
 * retains the last present value while `state === 'closing'` so content never
 * blanks out during its exit transition.
 */
export function usePresenceValue<T>(
  value: T | null | undefined | false,
  options?: PresenceTransitionOptions,
): PresenceTransitionResult & { value: T | null } {
  const present = value !== null && value !== undefined && value !== false && value !== '';
  const presence = usePresenceTransition(present, options);
  const lastRef = useRef<T | null>(present ? (value as T) : null);
  if (present) lastRef.current = value as T;
  return {
    ...presence,
    value: presence.mounted ? lastRef.current : null,
  };
}
