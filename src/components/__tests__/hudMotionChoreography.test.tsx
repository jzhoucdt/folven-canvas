// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { useInkStore } from '../../store/useInkStore';
import { FloatingPenBox } from '../FloatingPenBox';
import floatingPenBoxSource from '../FloatingPenBox.tsx?raw';
import floatingPenBoxStyles from '../floatingPenBox.css?raw';
import { OpticalColorPopover } from '../OpticalColorPopover';
import opticalColorPopoverStyles from '../opticalColorPopover.css?raw';
import { saveStoredWheelAnchor, snapOrbCenterToEdges, PEN_WHEEL_STORAGE_KEY } from '../orbitalOrientation';
import { FloatingPanel } from '../penBoxShared';
import { subscribePenWheelObstacle } from '../penWheelGeometryBus';
import { RadialPenWheel } from '../RadialPenWheel';
import radialWheelStyles from '../radialWheel.css?raw';
import { StylusHud } from '../StylusHud';
import stylusHudStyles from '../stylusHud.css?raw';

const noop = () => undefined;

function stubMotionPreference(reduced: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reduced : false,
    addEventListener: noop,
    removeEventListener: noop,
  }));
}

function stubActiveCssTransition(duration = '160ms') {
  const original = window.getComputedStyle;
  return vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const computed = original(element, pseudo);
    return new Proxy(computed, {
      get(target, prop) {
        if (prop === 'transitionDuration') return duration;
        if (prop === 'transitionDelay') return '0s';
        if (prop === 'animationDuration') return '0s';
        if (prop === 'animationDelay') return '0s';
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
}

describe('drawing HUD motion choreography', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.removeItem(PEN_WHEEL_STORAGE_KEY);
    stubMotionPreference(false);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, hydrated: true, penBoxStyle: 'capsule', penBoxDock: 'bottom' }, true);
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await useInkStore.getState().flushPersistence();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('positions RadialPenWheel with translate3d and tracks transform transitions for obstacle sync', () => {
    const safe = { left: 0, top: 64, right: 1000, bottom: 800 };
    saveStoredWheelAnchor(snapOrbCenterToEdges(952, 320, safe, 1).anchor);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('.ink-workspace')) return new DOMRect(0, 0, 1000, 800);
      if (this.matches('.ink-top-bar')) return new DOMRect(0, 0, 1000, 64);
      if (this.matches('.rpw-stage')) {
        const w = Number.parseFloat(this.style.width) || 416;
        const h = Number.parseFloat(this.style.height) || 416;
        const m = this.style.transform.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px/);
        return new DOMRect(m ? Number.parseFloat(m[1]) : 0, m ? Number.parseFloat(m[2]) : 0, w, h);
      }
      return new DOMRect(0, 0, 0, 0);
    });

    render(<CanvasInteractionProvider onOpenPdf={noop}>
      <header className="ink-top-bar" />
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <RadialPenWheel historyTarget="board:motion" />
      </div>
    </CanvasInteractionProvider>);

    const stage = document.querySelector<HTMLElement>('.rpw-stage')!;
    expect(stage.dataset.positioned).toBe('true');
    expect(stage.style.left).toBe('0px');
    expect(stage.style.top).toBe('0px');
    expect(stage.style.transform).toMatch(/^translate3d\([-\d.]+px,\s*[-\d.]+px,\s*0(?:px)?\)$/);

    const published = vi.fn();
    const unsub = subscribePenWheelObstacle(published);
    try {
      // Legacy `left` transition events are ignored; `transform` events drive obstacle updates.
      fireEvent(stage, Object.assign(new Event('transitionrun', { bubbles: true }), { propertyName: 'left' }));
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(published).not.toHaveBeenCalled();

      fireEvent(stage, Object.assign(new Event('transitionrun', { bubbles: true }), { propertyName: 'transform' }));
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(published).toHaveBeenCalled();

      published.mockClear();
      fireEvent(stage, Object.assign(new Event('transitionend', { bubbles: true }), { propertyName: 'transform' }));
      act(() => { vi.advanceTimersToNextFrame(); });
      // One final sync tick runs on transitionend, then stops.
      expect(published).toHaveBeenCalledTimes(1);
      published.mockClear();
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(published).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  });

  it('plays enter and exit presence choreography on FloatingPanel and unmounts cleanly on transitionend', () => {
    stubActiveCssTransition('160ms');
    const { rerender } = render(
      <FloatingPanel open place={() => ({ left: 40, top: 60 })} placeKey="k" data-ink-pen-ui="test-panel">
        <span>Panel Content</span>
      </FloatingPanel>,
    );

    const panel = document.querySelector<HTMLElement>('[data-ink-pen-ui="test-panel"]')!;
    expect(panel).not.toBeNull();
    expect(panel.dataset.presence).toBe('entering');

    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    expect(panel.dataset.presence).toBe('entered');

    rerender(
      <FloatingPanel open={false} place={() => ({ left: 40, top: 60 })} placeKey="k" data-ink-pen-ui="test-panel">
        {null}
      </FloatingPanel>,
    );
    expect(panel.dataset.presence).toBe('exiting');
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    expect(panel.hasAttribute('inert')).toBe(true);
    expect(panel.textContent).toContain('Panel Content');

    // Re-opening mid-exit cancels unmount and restores entered phase.
    rerender(
      <FloatingPanel open place={() => ({ left: 40, top: 60 })} placeKey="k" data-ink-pen-ui="test-panel">
        <span>Panel Content</span>
      </FloatingPanel>,
    );
    expect(panel.dataset.presence).toBe('entered');

    // Closing and firing transitionend removes the DOM node.
    rerender(
      <FloatingPanel open={false} place={() => ({ left: 40, top: 60 })} placeKey="k" data-ink-pen-ui="test-panel">
        {null}
      </FloatingPanel>,
    );
    expect(panel.dataset.presence).toBe('exiting');
    fireEvent(panel, new Event('transitionend'));
    expect(document.querySelector('[data-ink-pen-ui="test-panel"]')).toBeNull();
  });

  it('plays enter and exit presence choreography on OpticalColorPopover, StylusHud, and .orb-subarc', () => {
    stubActiveCssTransition('150ms');

    // OpticalColorPopover
    const ocp = render(
      <OpticalColorPopover open color="#2563EB" recentColors={[]} onSelectColor={noop} onClose={noop} />,
    );
    const colorPanel = document.querySelector<HTMLElement>('[data-ink-pen-ui="color-popover"]')!;
    expect(colorPanel.dataset.presence).toBe('entering');
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    expect(colorPanel.dataset.presence).toBe('entered');
    ocp.rerender(
      <OpticalColorPopover open={false} color="#2563EB" recentColors={[]} onSelectColor={noop} onClose={noop} />,
    );
    expect(colorPanel.dataset.presence).toBe('exiting');
    expect(colorPanel.hasAttribute('inert')).toBe(true);
    act(() => { vi.advanceTimersByTime(250); });
    expect(document.querySelector('[data-ink-pen-ui="color-popover"]')).toBeNull();
    ocp.unmount();

    // StylusHud
    const hud = render(<StylusHud open />);
    const hudEl = document.querySelector<HTMLElement>('#ink-stylus-hud')!;
    expect(hudEl.dataset.presence).toBe('entering');
    expect(hudEl.querySelector('.animate-pulse')?.className).toContain('motion-reduce:animate-none');
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    expect(hudEl.dataset.presence).toBe('entered');
    hud.rerender(<StylusHud open={false} />);
    expect(hudEl.dataset.presence).toBe('exiting');
    fireEvent(hudEl, new Event('transitionend'));
    expect(document.querySelector('#ink-stylus-hud')).toBeNull();
    hud.unmount();

    // RadialPenWheel .orb-subarc
    const wheelView = render(<CanvasInteractionProvider onOpenPdf={noop}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <RadialPenWheel historyTarget="board:subarc" />
      </div>
    </CanvasInteractionProvider>);
    fireEvent.click(document.querySelector('[data-wheel-slot="0"]')!);
    const subarc = document.querySelector<HTMLElement>('.orb-subarc')!;
    expect(subarc).not.toBeNull();
    expect(subarc.dataset.presence).toBe('entering');
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    expect(subarc.dataset.presence).toBe('entered');
    fireEvent.click(document.querySelector('[data-wheel-slot="0"]')!);
    expect(subarc.dataset.presence).toBe('exiting');
    expect(subarc.hasAttribute('inert')).toBe(true);
    fireEvent(subarc, new Event('transitionend'));
    expect(document.querySelector('.orb-subarc')).toBeNull();
    wheelView.unmount();
  });

  it('resolves presence immediately when prefers-reduced-motion: reduce is active', () => {
    stubMotionPreference(true);
    stubActiveCssTransition('160ms');

    const hud = render(<StylusHud open />);
    const hudEl = document.querySelector<HTMLElement>('#ink-stylus-hud')!;
    expect(hudEl.dataset.presence).toBe('entered');
    hud.rerender(<StylusHud open={false} />);
    expect(document.querySelector('#ink-stylus-hud')).toBeNull();
  });

  it('runs FLIP transform settling when FloatingPenBox switches dock edges and skips it under reduced motion', () => {
    const rects: Record<string, DOMRect> = {
      bottom: new DOMRect(300, 720, 400, 48),
      left: new DOMRect(16, 200, 48, 400),
      right: new DOMRect(936, 200, 48, 400),
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('.ink-pen-box')) {
        return rects[this.dataset.dockPosition ?? 'bottom'] ?? rects.bottom;
      }
      if (this.matches('.ink-workspace')) return new DOMRect(0, 0, 1000, 800);
      return new DOMRect(0, 0, 32, 32);
    });

    render(<CanvasInteractionProvider onOpenPdf={noop}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <FloatingPenBox historyTarget="board:flip" />
      </div>
    </CanvasInteractionProvider>);

    const box = document.querySelector<HTMLElement>('.ink-pen-box')!;
    Object.defineProperty(box, 'offsetParent', { configurable: true, value: box.parentElement });
    const grip = document.querySelector<HTMLButtonElement>('.ink-pen-grip')!;
    Object.assign(grip, { setPointerCapture: noop });

    fireEvent.pointerDown(grip, { pointerId: 1, clientX: 310, clientY: 740, button: 0 });
    fireEvent.pointerUp(grip, { pointerId: 1, clientX: 310, clientY: 740, button: 0 });

    expect(box.dataset.dockPosition).toBe('left');
    // Inverted transform delta is applied immediately before the next animation frame.
    expect(box.style.getPropertyValue('--pen-dock-flip-x')).toBe('460px');
    expect(box.style.getPropertyValue('--pen-dock-flip-y')).toBe('344px');

    act(() => { vi.advanceTimersToNextFrame(); });
    expect(box.dataset.dockSettling).toBe('true');
    expect(box.style.getPropertyValue('--pen-dock-flip-x')).toBe('0px');
    expect(box.style.getPropertyValue('--pen-dock-flip-y')).toBe('0px');

    fireEvent(box, Object.assign(new Event('transitionend'), { propertyName: 'transform' }));
    expect(box.dataset.dockSettling).toBeUndefined();
    expect(box.style.getPropertyValue('--pen-dock-flip-x')).toBe('');

    // Reduced motion skips FLIP settling.
    stubMotionPreference(true);
    fireEvent.pointerDown(grip, { pointerId: 2, clientX: 30, clientY: 220, button: 0 });
    fireEvent.pointerUp(grip, { pointerId: 2, clientX: 30, clientY: 220, button: 0 });
    expect(box.dataset.dockPosition).toBe('right');
    expect(box.style.getPropertyValue('--pen-dock-flip-x')).toBe('');
    expect(box.dataset.dockSettling).toBeUndefined();
  });

  it('removes transition-all and box-shadow keyframes, adds :active rules, and guards reduced motion in CSS', () => {
    expect(floatingPenBoxSource).not.toContain('transition-all');

    const pulseKeyframe = floatingPenBoxStyles.match(/@keyframes ink-selection-pulse\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(pulseKeyframe).toContain('transform:');
    expect(pulseKeyframe).toContain('opacity:');
    expect(pulseKeyframe).not.toContain('box-shadow');

    expect(radialWheelStyles).not.toMatch(/transition:\s*left\b/);
    expect(radialWheelStyles).toContain('transition: transform 240ms var(--orb-spring)');
    expect(radialWheelStyles).toContain(':active');
    expect(opticalColorPopoverStyles).toContain(':active');
    expect(opticalColorPopoverStyles).toContain('transition:');

    for (const css of [opticalColorPopoverStyles, stylusHudStyles, floatingPenBoxStyles, radialWheelStyles]) {
      expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    }

    // Verify rendered FloatingPenBox tool buttons do not carry transition-all and have active press classes.
    render(<CanvasInteractionProvider onOpenPdf={noop}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <FloatingPenBox historyTarget="board:classes" />
      </div>
    </CanvasInteractionProvider>);
    const slotBtn = screen.getByRole('toolbar', { name: '笔盒' }).querySelector('[data-wheel-slot="0"]')!;
    expect(slotBtn.className).not.toContain('transition-all');
    expect(slotBtn.className).toContain('active:scale-[0.94]');
  });
});
