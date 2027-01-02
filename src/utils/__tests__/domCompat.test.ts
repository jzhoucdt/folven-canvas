// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { createElement, Fragment, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyInert,
  formatRelativeTime,
  matchesMedia,
  observeResize,
  safeMatchMedia,
  scrollToInstant,
  subscribeMediaQuery,
  supportsNativeInert,
  traceRoundedRect,
} from '../domCompat';
import { useInert, useInertRef } from '../useInert';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function RefFixture({ inert }: { inert: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useInert(ref, inert);
  return createElement(
    'div',
    { ref, 'data-testid': 'ref-box' },
    createElement('button', { type: 'button' }, 'Action'),
  );
}

function CallbackFixture({ inert }: { inert: boolean }) {
  const ref = useInertRef(inert);
  return createElement(
    'div',
    { ref, 'data-testid': 'cb-box', 'aria-hidden': inert },
    createElement('button', { type: 'button' }, 'CallbackAction'),
  );
}

describe('scrollToInstant', () => {
  it('updates scrollLeft and scrollTop directly without calling scrollTo', () => {
    const element = document.createElement('div');
    element.style.scrollBehavior = 'smooth';
    const scrollToSpy = vi.fn(() => {
      throw new TypeError("Failed to execute 'scrollTo': behavior 'instant' is not supported");
    });
    element.scrollTo = scrollToSpy;

    expect(() => scrollToInstant(element, 120, 340)).not.toThrow();
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(element.scrollLeft).toBe(120);
    expect(element.scrollTop).toBe(340);
    expect(element.style.scrollBehavior).toBe('smooth');
    expect(element.hasAttribute('data-ink-scroll-instant')).toBe(false);
  });

  it('preserves scrollBehavior when already auto', () => {
    const element = document.createElement('div');
    element.style.scrollBehavior = 'auto';

    scrollToInstant(element, 50, 75);
    expect(element.scrollLeft).toBe(50);
    expect(element.scrollTop).toBe(75);
    expect(element.style.scrollBehavior).toBe('auto');
  });
});

describe('traceRoundedRect', () => {
  it('delegates to native context.roundRect when available', () => {
    const roundRect = vi.fn();
    const moveTo = vi.fn();
    const lineTo = vi.fn();
    const arcTo = vi.fn();
    const closePath = vi.fn();

    traceRoundedRect({ roundRect, moveTo, lineTo, arcTo, closePath }, 10, 20, 100, 60, 8);

    expect(roundRect).toHaveBeenCalledWith(10, 20, 100, 60, 8);
    expect(moveTo).not.toHaveBeenCalled();
    expect(arcTo).not.toHaveBeenCalled();
  });

  it('falls back to clamped moveTo and arcTo commands when roundRect is undefined', () => {
    const moveTo = vi.fn();
    const lineTo = vi.fn();
    const arcTo = vi.fn();
    const closePath = vi.fn();

    traceRoundedRect({ moveTo, lineTo, arcTo, closePath }, 10, 20, 40, 20, 50);

    // Radius is clamped to min(50, 40/2, 20/2) = 10
    expect(moveTo).toHaveBeenCalledWith(20, 20);
    expect(arcTo).toHaveBeenNthCalledWith(1, 50, 20, 50, 40, 10);
    expect(arcTo).toHaveBeenNthCalledWith(2, 50, 40, 10, 40, 10);
    expect(arcTo).toHaveBeenNthCalledWith(3, 10, 40, 10, 20, 10);
    expect(arcTo).toHaveBeenNthCalledWith(4, 10, 20, 50, 20, 10);
    expect(closePath).toHaveBeenCalledOnce();
    expect(lineTo).not.toHaveBeenCalled();
  });

  it('draws a sharp rectangle when radius is zero or non-positive', () => {
    const moveTo = vi.fn();
    const lineTo = vi.fn();
    const arcTo = vi.fn();
    const closePath = vi.fn();

    traceRoundedRect({ moveTo, lineTo, arcTo, closePath }, 0, 0, 80, 40, 0);

    expect(moveTo).toHaveBeenCalledWith(0, 0);
    expect(lineTo).toHaveBeenCalledTimes(3);
    expect(arcTo).not.toHaveBeenCalled();
    expect(closePath).toHaveBeenCalledOnce();
  });
});

describe('formatRelativeTime', () => {
  it('formats Chinese relative time when Intl.RelativeTimeFormat is available', () => {
    expect(formatRelativeTime(-1, 'day')).toBe('昨天');
    expect(formatRelativeTime(-5, 'minute')).toContain('分钟前');
  });

  it('falls back to readable Chinese labels when Intl.RelativeTimeFormat is missing', () => {
    const originalRtf = Intl.RelativeTimeFormat;
    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(formatRelativeTime(0, 'second')).toBe('现在');
      expect(formatRelativeTime(-5, 'minute')).toBe('5分钟前');
      expect(formatRelativeTime(-3, 'hour')).toBe('3小时前');
      expect(formatRelativeTime(-1, 'day')).toBe('昨天');
      expect(formatRelativeTime(-2, 'day')).toBe('前天');
      expect(formatRelativeTime(-4, 'day')).toBe('4天前');
      expect(formatRelativeTime(-1, 'week')).toBe('上周');
      expect(formatRelativeTime(-1, 'month')).toBe('上个月');
      expect(formatRelativeTime(-1, 'year')).toBe('去年');
      expect(formatRelativeTime(2, 'day')).toBe('后天');
      expect(formatRelativeTime(3, 'hour')).toBe('3小时后');
      expect(formatRelativeTime(-1, 'day', 'en-US')).toBe('yesterday');
      expect(formatRelativeTime(-5, 'minute', 'en-US')).toBe('5 minutes ago');
      expect(formatRelativeTime(1, 'hour', 'en-US')).toBe('in 1 hour');
    } finally {
      Object.defineProperty(Intl, 'RelativeTimeFormat', {
        value: originalRtf,
        configurable: true,
        writable: true,
      });
    }
  });

  it('allows importing LibraryView and calling formatRelative when Intl.RelativeTimeFormat is missing', async () => {
    const originalRtf = Intl.RelativeTimeFormat;
    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      vi.resetModules();
      const mod = await import('../../components/LibraryView');
      const now = 1_700_000_000_000;
      expect(mod.formatRelative(now - 20_000, now)).toBe('刚刚');
      expect(mod.formatRelative(now - 5 * 60_000, now)).toBe('5分钟前');
      expect(mod.formatRelative(now - 24 * 3600_000, now)).toBe('昨天');
    } finally {
      Object.defineProperty(Intl, 'RelativeTimeFormat', {
        value: originalRtf,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe('safeMatchMedia, matchesMedia, and subscribeMediaQuery', () => {
  it('returns null and fallback boolean when window.matchMedia is unavailable', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(safeMatchMedia('(max-width: 39.999rem)')).toBeNull();
    expect(matchesMedia('(max-width: 39.999rem)')).toBe(false);
    expect(matchesMedia('(max-width: 39.999rem)', true)).toBe(true);
  });

  it('subscribes and unsubscribes via addEventListener when supported', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const mql = {
      matches: true,
      media: '(max-width: 39.999rem)',
      addEventListener,
      removeEventListener,
    } as unknown as MediaQueryList;
    vi.stubGlobal('matchMedia', vi.fn(() => mql));

    expect(matchesMedia('(max-width: 39.999rem)')).toBe(true);
    const listener = vi.fn();
    const unsubscribe = subscribeMediaQuery(mql, listener);
    expect(addEventListener).toHaveBeenCalledWith('change', listener);

    unsubscribe();
    expect(removeEventListener).toHaveBeenCalledWith('change', listener);
  });

  it('falls back to legacy addListener and removeListener on older browsers', () => {
    const addListener = vi.fn();
    const removeListener = vi.fn();
    const mql = {
      matches: false,
      media: '(prefers-color-scheme: dark)',
      addListener,
      removeListener,
    } as unknown as MediaQueryList;

    const listener = vi.fn();
    const unsubscribe = subscribeMediaQuery(mql, listener);
    expect(addListener).toHaveBeenCalledWith(listener);

    unsubscribe();
    expect(removeListener).toHaveBeenCalledWith(listener);
  });
});

describe('observeResize', () => {
  it('uses ResizeObserver when available and disconnects on cleanup', () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    let capturedCallback: ResizeObserverCallback | undefined;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        capturedCallback = cb;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const element = document.createElement('div');
    const onResize = vi.fn();
    const stop = observeResize(element, onResize);

    expect(observe).toHaveBeenCalledWith(element);
    capturedCallback?.([], {} as ResizeObserver);
    expect(onResize).toHaveBeenCalledOnce();

    stop();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('falls back to window resize event when ResizeObserver is undefined', () => {
    vi.stubGlobal('ResizeObserver', undefined);

    const element = document.createElement('div');
    const onResize = vi.fn();
    const stop = observeResize(element, onResize);

    window.dispatchEvent(new Event('resize'));
    expect(onResize).toHaveBeenCalledOnce();

    stop();
    window.dispatchEvent(new Event('resize'));
    expect(onResize).toHaveBeenCalledOnce();
  });
});

describe('applyInert, useInert, and useInertRef', () => {
  function withSimulatedLegacyInert(run: () => void) {
    const hadOwn = Object.hasOwn(HTMLElement.prototype, 'inert');
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert');
    if (hadOwn) {
      delete (HTMLElement.prototype as { inert?: boolean }).inert;
    }
    try {
      run();
    } finally {
      if (hadOwn && descriptor) {
        Object.defineProperty(HTMLElement.prototype, 'inert', descriptor);
      }
    }
  }

  it('uses native inert property when supported', () => {
    const hadOwn = Object.hasOwn(HTMLElement.prototype, 'inert');
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert');
    if (!('inert' in HTMLElement.prototype)) {
      Object.defineProperty(HTMLElement.prototype, 'inert', {
        value: false,
        configurable: true,
        writable: true,
      });
    }
    try {
      expect(supportsNativeInert()).toBe(true);
      const container = document.createElement('div');
      const button = document.createElement('button');
      container.appendChild(button);

      const cleanupInert = applyInert(container, true);
      expect(container.inert).toBe(true);
      expect(container.hasAttribute('data-ink-inert')).toBe(false);
      expect(button.getAttribute('tabindex')).toBeNull();

      cleanupInert();
      expect(container.inert).toBe(false);
    } finally {
      if (!hadOwn) {
        delete (HTMLElement.prototype as { inert?: boolean }).inert;
      } else if (descriptor) {
        Object.defineProperty(HTMLElement.prototype, 'inert', descriptor);
      }
    }
  });

  it('blocks pointer and focus access when native inert is absent, then restores cleanly', () => {
    withSimulatedLegacyInert(() => {
      expect(supportsNativeInert()).toBe(false);
      const container = document.createElement('div');
      const button = document.createElement('button');
      const customTab = document.createElement('div');
      customTab.setAttribute('tabindex', '0');
      const alreadyNegative = document.createElement('input');
      alreadyNegative.setAttribute('tabindex', '-1');
      container.append(button, customTab, alreadyNegative);
      document.body.appendChild(container);

      button.focus();
      expect(document.activeElement).toBe(button);

      const restore = applyInert(container, true);

      expect(container.hasAttribute('data-ink-inert')).toBe(true);
      expect(container.hasAttribute('style')).toBe(false);
      expect(container.getAttribute('aria-hidden')).toBe('true');
      expect(document.activeElement).not.toBe(button);
      expect(button.getAttribute('tabindex')).toBe('-1');
      expect(customTab.getAttribute('tabindex')).toBe('-1');
      expect(alreadyNegative.getAttribute('tabindex')).toBe('-1');

      button.focus();
      expect(document.activeElement).not.toBe(button);

      restore();

      expect(container.hasAttribute('data-ink-inert')).toBe(false);
      expect(container.getAttribute('aria-hidden')).toBeNull();
      expect(button.getAttribute('tabindex')).toBeNull();
      expect(customTab.getAttribute('tabindex')).toBe('0');
      expect(alreadyNegative.getAttribute('tabindex')).toBe('-1');

      container.remove();
    });
  });

  it('restores a nested focus target only after both inert containers are cleared', () => {
    withSimulatedLegacyInert(() => {
      const outer = document.createElement('div');
      const inner = document.createElement('div');
      const button = document.createElement('button');
      outer.appendChild(inner);
      inner.appendChild(button);

      const restoreInner = applyInert(inner, true);
      const restoreOuter = applyInert(outer, true);
      restoreInner();
      expect(button.getAttribute('tabindex')).toBe('-1');
      restoreOuter();
      expect(button.getAttribute('tabindex')).toBeNull();
    });
  });

  it('wires useInert and useInertRef cleanly across toggles and unmount in legacy mode', () => {
    withSimulatedLegacyInert(() => {
      const { getByTestId, rerender, unmount } = render(
        createElement(
          Fragment,
          null,
          createElement(RefFixture, { inert: true }),
          createElement(CallbackFixture, { inert: true }),
        ),
      );

      const refBox = getByTestId('ref-box');
      const refBtn = refBox.querySelector('button')!;
      expect(refBox.hasAttribute('data-ink-inert')).toBe(true);
      expect(refBox.getAttribute('aria-hidden')).toBe('true');
      expect(refBtn.getAttribute('tabindex')).toBe('-1');

      const cbBox = getByTestId('cb-box');
      const cbBtn = cbBox.querySelector('button')!;
      expect(cbBox.hasAttribute('data-ink-inert')).toBe(true);
      expect(cbBox.getAttribute('aria-hidden')).toBe('true');
      expect(cbBtn.getAttribute('tabindex')).toBe('-1');

      rerender(
        createElement(
          Fragment,
          null,
          createElement(RefFixture, { inert: false }),
          createElement(CallbackFixture, { inert: false }),
        ),
      );

      expect(refBox.hasAttribute('data-ink-inert')).toBe(false);
      expect(refBox.getAttribute('aria-hidden')).toBeNull();
      expect(refBtn.getAttribute('tabindex')).toBeNull();

      expect(cbBox.hasAttribute('data-ink-inert')).toBe(false);
      // React's aria-hidden={false} must not be overwritten back to "true"
      expect(cbBox.getAttribute('aria-hidden')).toBe('false');
      expect(cbBtn.getAttribute('tabindex')).toBeNull();

      unmount();
    });
  });
});
