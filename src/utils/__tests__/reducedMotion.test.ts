// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prefersReducedMotion, subscribeReducedMotion } from '../reducedMotion';

function createMockMatchMedia(initial: boolean) {
  let matches = initial;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mql = {
    get matches() { return matches; },
    media: '(prefers-reduced-motion: reduce)',
    onchange: null,
    addEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
      if (type === 'change' && typeof cb === 'function') listeners.add(cb as (event: MediaQueryListEvent) => void);
    }),
    removeEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
      if (type === 'change' && typeof cb === 'function') listeners.delete(cb as (event: MediaQueryListEvent) => void);
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  } as unknown as MediaQueryList;

  const setMatches = (next: boolean) => {
    matches = next;
    const event = { matches: next, media: '(prefers-reduced-motion: reduce)' } as MediaQueryListEvent;
    for (const listener of listeners) listener(event);
  };

  return { mql, setMatches };
}

describe('reducedMotion helper', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tracks window.matchMedia and notifies subscribers live on OS change', () => {
    const { mql, setMatches } = createMockMatchMedia(false);
    vi.stubGlobal('matchMedia', vi.fn(() => mql));

    expect(prefersReducedMotion()).toBe(false);
    const seen: boolean[] = [];
    const unsubscribe = subscribeReducedMotion((value) => seen.push(value));

    setMatches(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(seen).toEqual([true]);

    setMatches(false);
    expect(prefersReducedMotion()).toBe(false);
    expect(seen).toEqual([true, false]);

    unsubscribe();
    setMatches(true);
    expect(seen).toEqual([true, false]);
  });
});
