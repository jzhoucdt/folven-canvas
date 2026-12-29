// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePresence } from '../usePresence';

function PresenceProbe({ open }: { open: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { mounted, phase } = usePresence(open, ref);
  return mounted ? <div ref={ref} data-phase={phase} /> : null;
}

describe('HUD presence choreography', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('enters, disables interaction during exit, then unmounts after all transitions finish', () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const originalGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = originalGetComputedStyle(element, pseudo);
      return new Proxy(style, {
        get(target, property) {
          if (property === 'transitionProperty') return 'opacity, transform';
          if (property === 'transitionDuration') return '160ms, 160ms';
          if (property === 'transitionDelay') return '0s';
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });

    const view = render(<PresenceProbe open />);
    const surface = view.container.firstElementChild as HTMLElement;
    expect(surface.dataset.phase).toBe('entering');
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    expect(surface.dataset.phase).toBe('entered');

    view.rerender(<PresenceProbe open={false} />);
    expect(surface.dataset.phase).toBe('exiting');
    fireEvent.transitionEnd(surface, { propertyName: 'opacity' });
    expect(view.container.firstElementChild).toBe(surface);
    fireEvent.transitionEnd(surface, { propertyName: 'transform' });
    expect(view.container.firstElementChild).toBeNull();
  });

  it('unmounts immediately when reduced motion is requested', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const view = render(<PresenceProbe open />);
    view.rerender(<PresenceProbe open={false} />);
    expect(view.container.firstElementChild).toBeNull();
  });

  it('runs the enter choreography when a closed surface mounts and when an exit is interrupted', () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const originalGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = originalGetComputedStyle(element, pseudo);
      return new Proxy(style, {
        get(target, property) {
          if (property === 'transitionProperty') return 'opacity, transform';
          if (property === 'transitionDuration') return '160ms, 160ms';
          if (property === 'transitionDelay') return '0s';
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    const view = render(<PresenceProbe open={false} />);
    view.rerender(<PresenceProbe open />);
    const surface = view.container.firstElementChild as HTMLElement;
    expect(surface.dataset.phase).toBe('entering');
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    expect(surface.dataset.phase).toBe('entered');
    view.rerender(<PresenceProbe open={false} />);
    expect(surface.dataset.phase).toBe('exiting');
    view.rerender(<PresenceProbe open />);
    expect(surface.dataset.phase).toBe('entering');
  });
});
