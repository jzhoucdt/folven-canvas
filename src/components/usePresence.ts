import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { prefersReducedMotion } from './workspaceTransitionMotion';

export type PresencePhase = 'entering' | 'entered' | 'exiting';

export interface PresenceState {
  mounted: boolean;
  phase: PresencePhase;
}

function parseCssTimeMs(value: string | undefined): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (trimmed.endsWith('ms')) {
    const parsed = Number.parseFloat(trimmed.slice(0, -2));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (trimmed.endsWith('s')) {
    const parsed = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : 0;
  }
  return 0;
}

function maxTrackDurationMs(durationsRaw: string, delaysRaw: string): number {
  const durations = durationsRaw.split(',');
  const delays = delaysRaw.split(',');
  let maxMs = 0;
  for (let i = 0; i < durations.length; i += 1) {
    const duration = parseCssTimeMs(durations[i]);
    if (duration <= 0) continue;
    const delay = parseCssTimeMs(delays[i % delays.length]);
    maxMs = Math.max(maxMs, duration + delay);
  }
  return maxMs;
}

/**
 * Returns the longest active CSS transition or animation duration (ms) on `element`.
 * Returns 0 when styles disable motion (e.g. `transition: none` or headless jsdom without CSS).
 */
export function getActiveCssMotionMs(element: HTMLElement | null): number {
  if (!element || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return 0;
  const style = window.getComputedStyle(element);
  const transitionMs = maxTrackDurationMs(style.transitionDuration ?? '', style.transitionDelay ?? '');
  const animationMs = maxTrackDurationMs(style.animationDuration ?? '', style.animationDelay ?? '');
  return Math.max(transitionMs, animationMs);
}

/**
 * Lightweight shared enter/exit presence lifecycle for floating drawing HUD surfaces.
 * Keeps exiting elements mounted until their CSS exit transition/animation completes (with a safety timer),
 * and resolves immediately when `prefers-reduced-motion: reduce` is active or no CSS motion is present.
 */
export function usePresence(
  open: boolean,
  elementRef: RefObject<HTMLElement | null>,
  fallbackExitMs = 180,
): PresenceState {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<PresencePhase>(() => (open && prefersReducedMotion() ? 'entered' : 'entering'));
  const phaseRef = useRef<PresencePhase>(phase);
  phaseRef.current = phase;

  // Synchronously mount on the same render pass when `open` flips to true so DOM refs and queries stay immediate.
  if (open && !mounted) {
    setMounted(true);
    const nextPhase = prefersReducedMotion() ? 'entered' : 'entering';
    setPhase(nextPhase);
    phaseRef.current = nextPhase;
  }

  useLayoutEffect(() => {
    if (open) {
      if (prefersReducedMotion()) {
        setPhase('entered');
        return;
      }
      if (phaseRef.current === 'exiting') {
        setPhase('entered');
        return;
      }
      if (phaseRef.current === 'entered') return;
      let frame1 = 0;
      let frame2 = 0;
      frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => setPhase('entered'));
      });
      return () => {
        cancelAnimationFrame(frame1);
        cancelAnimationFrame(frame2);
      };
    }

    if (!mounted) return;
    const element = elementRef.current;
    const motionMs = prefersReducedMotion() ? 0 : getActiveCssMotionMs(element);
    if (!element || motionMs <= 0) {
      setMounted(false);
      return;
    }

    setPhase('exiting');
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      setMounted(false);
    };
    const onEnd = (event: Event) => {
      if (event.target === element) finish();
    };
    element.addEventListener('transitionend', onEnd);
    element.addEventListener('animationend', onEnd);
    const timer = window.setTimeout(finish, Math.max(motionMs, fallbackExitMs) + 40);
    return () => {
      settled = true;
      element.removeEventListener('transitionend', onEnd);
      element.removeEventListener('animationend', onEnd);
      window.clearTimeout(timer);
    };
  }, [open, mounted, elementRef, fallbackExitMs]);

  return { mounted, phase };
}
