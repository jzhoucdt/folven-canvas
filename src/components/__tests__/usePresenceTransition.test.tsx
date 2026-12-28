// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OVERLAY_EXIT_MS, usePresenceTransition, usePresenceValue } from '../usePresenceTransition';

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reduce : false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

function Harness({ open, exitMs, onExited }: { open: boolean; exitMs?: number; onExited?: () => void }) {
  const presence = usePresenceTransition(open, { exitMs, onExited });
  if (!presence.mounted) return null;
  return (
    <div data-testid="overlay" data-state={presence.state} onTransitionEnd={presence.onTransitionEnd}>
      <span data-testid="child">content</span>
    </div>
  );
}

function ValueHarness({ text, exitMs }: { text: string | null; exitMs?: number }) {
  const presence = usePresenceValue(text, { exitMs });
  if (!presence.mounted || !presence.value) return null;
  return (
    <div data-testid="toast" data-state={presence.state} onTransitionEnd={presence.onTransitionEnd}>
      {presence.value}
    </div>
  );
}

describe('usePresenceTransition', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubReducedMotion(false);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('mounts with data-state="open", enters "closing" on close, ignores child transitionend, and unmounts on own transitionend', () => {
    const onExited = vi.fn();
    const { rerender } = render(<Harness open={false} onExited={onExited} />);
    expect(screen.queryByTestId('overlay')).toBeNull();

    rerender(<Harness open onExited={onExited} />);
    const overlay = screen.getByTestId('overlay');
    expect(overlay.getAttribute('data-state')).toBe('open');

    rerender(<Harness open={false} onExited={onExited} />);
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('closing');
    expect(onExited).not.toHaveBeenCalled();

    // Bubbled transitionend from a child must not unmount the overlay early.
    fireEvent.transitionEnd(screen.getByTestId('child'));
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('closing');
    expect(onExited).not.toHaveBeenCalled();

    // transitionend on the overlay itself finishes exit immediately.
    fireEvent.transitionEnd(screen.getByTestId('overlay'));
    expect(screen.queryByTestId('overlay')).toBeNull();
    expect(onExited).toHaveBeenCalledTimes(1);
  });

  it('unmounts via bounded timeout fallback if transitionend never fires', () => {
    const onExited = vi.fn();
    const { rerender } = render(<Harness open exitMs={180} onExited={onExited} />);
    rerender(<Harness open={false} exitMs={180} onExited={onExited} />);
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('closing');

    act(() => { vi.advanceTimersByTime(179); });
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('closing');
    expect(onExited).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('overlay')).toBeNull();
    expect(onExited).toHaveBeenCalledTimes(1);
  });

  it('cancels pending exit timers immediately when reopened mid-exit', () => {
    const onExited = vi.fn();
    const { rerender } = render(<Harness open exitMs={OVERLAY_EXIT_MS} onExited={onExited} />);
    rerender(<Harness open={false} exitMs={OVERLAY_EXIT_MS} onExited={onExited} />);
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('closing');

    act(() => { vi.advanceTimersByTime(90); });
    rerender(<Harness open exitMs={OVERLAY_EXIT_MS} onExited={onExited} />);
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('open');

    // Advancing well past the original exit timer must NOT unmount the reopened overlay.
    act(() => { vi.advanceTimersByTime(OVERLAY_EXIT_MS * 3); });
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('open');
    expect(onExited).not.toHaveBeenCalled();
  });

  it('unmounts synchronously on close when prefers-reduced-motion: reduce matches', () => {
    stubReducedMotion(true);
    const onExited = vi.fn();
    const { rerender } = render(<Harness open onExited={onExited} />);
    expect(screen.getByTestId('overlay').getAttribute('data-state')).toBe('open');

    rerender(<Harness open={false} onExited={onExited} />);
    expect(screen.queryByTestId('overlay')).toBeNull();
    expect(onExited).toHaveBeenCalledTimes(1);
  });

  it('retains the last value in usePresenceValue while closing and clears on unmount', () => {
    const { rerender } = render(<ValueHarness text="已保存工作区" exitMs={180} />);
    expect(screen.getByTestId('toast').textContent).toBe('已保存工作区');
    expect(screen.getByTestId('toast').getAttribute('data-state')).toBe('open');

    rerender(<ValueHarness text={null} exitMs={180} />);
    expect(screen.getByTestId('toast').textContent).toBe('已保存工作区');
    expect(screen.getByTestId('toast').getAttribute('data-state')).toBe('closing');

    act(() => { vi.advanceTimersByTime(180); });
    expect(screen.queryByTestId('toast')).toBeNull();
  });
});
