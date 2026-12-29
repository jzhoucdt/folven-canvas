import { useEffect, useState, type RefObject } from 'react';

export type PresencePhase = 'entering' | 'entered' | 'exiting';

function motionDuration(element: HTMLElement): number {
  const style = window.getComputedStyle(element);
  const durations = style.transitionDuration.split(',').map((value) => parseTime(value.trim()));
  const delays = style.transitionDelay.split(',').map((value) => parseTime(value.trim()));
  const count = Math.max(durations.length, delays.length);
  let maximum = 0;
  for (let index = 0; index < count; index += 1) {
    maximum = Math.max(maximum, (durations[index % durations.length] ?? 0) + (delays[index % delays.length] ?? 0));
  }
  return maximum;
}

function parseTime(value: string): number {
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 0;
  return value.endsWith('ms') ? amount : amount * 1000;
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function usePresence(open: boolean, ref: RefObject<HTMLElement | null>) {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<PresencePhase>('entered');

  useEffect(() => {
    if (open) {
      if (!mounted) {
        setPhase(prefersReducedMotion() ? 'entered' : 'entering');
        setMounted(true);
        return;
      }
      if (prefersReducedMotion()) {
        setPhase('entered');
        return;
      }
      setPhase('entering');
      let firstFrame = 0;
      let secondFrame = 0;
      firstFrame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => setPhase('entered'));
      });
      return () => {
        cancelAnimationFrame(firstFrame);
        cancelAnimationFrame(secondFrame);
      };
    }

    if (!mounted) return;
    const element = ref.current;
    if (prefersReducedMotion() || !element) {
      setMounted(false);
      setPhase('entered');
      return;
    }
    setPhase('exiting');
    const duration = motionDuration(element);
    if (duration <= 0) {
      setMounted(false);
      setPhase('entered');
      return;
    }
    let timer = 0;
    const style = window.getComputedStyle(element);
    const properties = style.transitionProperty.split(',').map((value) => value.trim());
    const durations = style.transitionDuration.split(',').map((value) => parseTime(value.trim()));
    const delays = style.transitionDelay.split(',').map((value) => parseTime(value.trim()));
    const pending = new Set<string>();
    const count = Math.max(properties.length, durations.length, delays.length);
    for (let index = 0; index < count; index += 1) {
      const property = properties[index % properties.length];
      if (property && property !== 'none' && (durations[index % durations.length] ?? 0) + (delays[index % delays.length] ?? 0) > 0) {
        pending.add(property);
      }
    }
    const finish = (event?: TransitionEvent) => {
      if (event && (event.target !== element || !pending.has(event.propertyName))) return;
      if (event) pending.delete(event.propertyName);
      if (pending.size > 0) return;
      setMounted(false);
      setPhase('entered');
      window.clearTimeout(timer);
      element.removeEventListener('transitionend', finish);
      element.removeEventListener('transitioncancel', finish);
    };
    element.addEventListener('transitionend', finish);
    element.addEventListener('transitioncancel', finish);
    timer = window.setTimeout(() => finish(), duration + 40);
    return () => {
      window.clearTimeout(timer);
      element.removeEventListener('transitionend', finish);
      element.removeEventListener('transitioncancel', finish);
    };
  }, [open, mounted, ref]);

  return { mounted, phase };
}
