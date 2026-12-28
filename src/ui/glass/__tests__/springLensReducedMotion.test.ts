// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountSpringLens } from '../glassEngine';

function createMatchMediaStub(initial: boolean) {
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
  return {
    mql,
    setMatches(next: boolean) {
      matches = next;
      const event = { matches: next, media: '(prefers-reduced-motion: reduce)' } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
  };
}

function setupSegmentedDom() {
  const container = document.createElement('div');
  const lens = document.createElement('span');
  lens.className = 'lg-segmented-lens';
  const btnA = document.createElement('button');
  btnA.setAttribute('aria-pressed', 'true');
  const btnB = document.createElement('button');
  btnB.setAttribute('aria-pressed', 'false');
  container.append(lens, btnA, btnB);
  document.body.append(container);

  Object.defineProperties(btnA, {
    offsetLeft: { configurable: true, value: 4 },
    offsetTop: { configurable: true, value: 4 },
    offsetWidth: { configurable: true, value: 80 },
    offsetHeight: { configurable: true, value: 32 },
    offsetParent: { configurable: true, value: container },
  });
  Object.defineProperties(btnB, {
    offsetLeft: { configurable: true, value: 92 },
    offsetTop: { configurable: true, value: 4 },
    offsetWidth: { configurable: true, value: 120 },
    offsetHeight: { configurable: true, value: 32 },
    offsetParent: { configurable: true, value: container },
  });

  return { container, lens, btnA, btnB };
}

describe('mountSpringLens reduced-motion and compositing', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  let rafMock: ReturnType<typeof vi.fn>;
  let cancelRafMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    rafQueue = [];
    nextRafId = 1;
    rafMock = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    cancelRafMock = vi.fn((id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
    vi.stubGlobal('requestAnimationFrame', rafMock);
    vi.stubGlobal('cancelAnimationFrame', cancelRafMock);
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips requestAnimationFrame loops and snaps immediately when prefers-reduced-motion: reduce matches', () => {
    const { mql } = createMatchMediaStub(true);
    vi.stubGlobal('matchMedia', vi.fn(() => mql));
    const { container, lens, btnA, btnB } = setupSegmentedDom();
    const mounted = mountSpringLens(container, { lensSelector: ':scope > .lg-segmented-lens' });
    expect(mounted).not.toBeNull();
    expect(rafMock).not.toHaveBeenCalled();
    expect(lens.style.transform).toBe('translate3d(4px, 4px, 0) scale3d(1, 1, 1)');

    btnA.setAttribute('aria-pressed', 'false');
    btnB.setAttribute('aria-pressed', 'true');
    mounted!.sync(true);

    expect(rafMock).not.toHaveBeenCalled();
    expect(lens.style.transform).toBe('translate3d(92px, 4px, 0) scale3d(1, 1, 1)');
    expect(lens.classList.contains('is-liquid-open')).toBe(false);
    mounted!.destroy();
  });

  it('never writes lens.style.width or lens.style.height inside paint and scales via transform', () => {
    const { mql, setMatches } = createMatchMediaStub(false);
    vi.stubGlobal('matchMedia', vi.fn(() => mql));
    const { container, lens, btnA, btnB } = setupSegmentedDom();
    const mounted = mountSpringLens(container, { lensSelector: ':scope > .lg-segmented-lens' });
    expect(lens.style.width).toBe('80px');
    expect(lens.style.height).toBe('32px');
    expect(lens.style.transformOrigin).toBe('0 0');

    const widthSetter = vi.spyOn(lens.style, 'width', 'set');
    const heightSetter = vi.spyOn(lens.style, 'height', 'set');

    btnA.setAttribute('aria-pressed', 'false');
    btnB.setAttribute('aria-pressed', 'true');
    mounted!.sync(true);

    expect(rafMock).toHaveBeenCalledTimes(1);
    const firstFrame = rafQueue.shift()!;
    firstFrame.cb(16);

    expect(widthSetter).not.toHaveBeenCalled();
    expect(heightSetter).not.toHaveBeenCalled();
    expect(lens.style.transform).toMatch(/^translate3d\([^)]+\) scale3d\([^)]+\)$/);

    // Enabling reduced motion mid-flight cancels rAF and snaps immediately
    setMatches(true);
    expect(cancelRafMock).toHaveBeenCalled();
    expect(lens.style.transform).toBe('translate3d(92px, 4px, 0) scale3d(1, 1, 1)');
    mounted!.destroy();
  });
});
