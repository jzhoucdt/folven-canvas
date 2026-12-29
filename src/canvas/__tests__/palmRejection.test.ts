// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { createElement } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';
import {
  isPalmRejectionActive,
  isTouchBlockedBySettings,
  PALM_REJECTION_HINT_COOLDOWN_MS,
  PalmRejectionController,
  PalmRejectionHintController,
  readStylusSeenSession,
  STYLUS_SEEN_SESSION_KEY,
  TouchNavigation,
  writeStylusSeenSession,
} from '../palmRejection';

const fingerDraw = { palmRejection: false, allowMouseAndTouchDraw: true };
const touch = { pointerType: 'touch' };
const pen = (type: string, pointerId = 1) => new PointerEvent(type, {
  pointerType: 'pen', pointerId, button: 0, buttons: type === 'pointerdown' ? 1 : 0,
});
const point = (pointerId: number, clientX: number, clientY: number) => ({ pointerId, clientX, clientY });

describe('pen and touch routing', () => {
  it('keeps the pen in control throughout long contact and starts cooldown at lift', () => {
    const palm = new PalmRejectionController();
    palm.observe(pen('pointerdown'), 0);
    expect(palm.route(touch, fingerDraw, 8000)).toBe('ignore');
    palm.observe(pen('pointerup'), 8000);
    expect(palm.route(touch, fingerDraw, 8349)).toBe('navigate');
    expect(palm.route(touch, fingerDraw, 8350)).toBe('tool');
  });

  it('ignores hovering, unrelated releases and duplicate cancel events', () => {
    const palm = new PalmRejectionController();
    palm.observe(pen('pointermove'), 0);
    expect(palm.route(touch, fingerDraw, 0)).toBe('tool');
    palm.observe(pen('pointerdown'), 1);
    palm.observe(pen('pointerup', 5), 2);
    expect(palm.penActive).toBe(true);
    palm.observe(pen('pointercancel'), 3);
    palm.observe(pen('pointercancel'), 100);
    expect(palm.route(touch, fingerDraw, 353)).toBe('tool');
  });

  it('allows single-finger drawing before any stylus event and activates palm rejection after the first pen event', () => {
    const palm = new PalmRejectionController();
    const defaultSettings = { palmRejection: true, allowMouseAndTouchDraw: true };
    expect(palm.stylusSeen).toBe(false);
    expect(palm.route(touch, defaultSettings)).toBe('tool');
    expect(palm.route(touch, { ...defaultSettings, allowMouseAndTouchDraw: false })).toBe('navigate');
    expect(palm.route(touch, fingerDraw)).toBe('tool');

    palm.observe(pen('pointermove'), 0);
    expect(palm.stylusSeen).toBe(true);
    expect(palm.route(touch, defaultSettings, 0)).toBe('navigate');
    expect(palm.route(touch, fingerDraw, 0)).toBe('tool');

    // Focus loss clears active contacts but preserves stylus detection for the session.
    palm.reset();
    expect(palm.stylusSeen).toBe(true);
    expect(palm.route(touch, defaultSettings, 0)).toBe('navigate');
  });

  it('preserves mouse and stylus routing, and releases stale contacts on focus loss', () => {
    const palm = new PalmRejectionController();
    palm.observe(pen('pointerdown'));
    expect(palm.route({ pointerType: 'mouse' }, fingerDraw)).toBe('tool');
    expect(palm.route({ pointerType: 'pen' }, fingerDraw)).toBe('tool');
    palm.reset();
    expect(palm.route(touch, fingerDraw)).toBe('tool');
  });

  it('evaluates effective palm rejection and session persistence helpers', () => {
    sessionStorage.clear();
    expect(readStylusSeenSession()).toBe(false);
    expect(isPalmRejectionActive({ palmRejection: true }, false)).toBe(false);
    expect(isPalmRejectionActive({ palmRejection: true }, true)).toBe(true);
    expect(isTouchBlockedBySettings({ palmRejection: true, allowMouseAndTouchDraw: true }, false)).toBe(false);
    expect(isTouchBlockedBySettings({ palmRejection: true, allowMouseAndTouchDraw: true }, true)).toBe(true);
    expect(isTouchBlockedBySettings({ palmRejection: true, allowMouseAndTouchDraw: false }, false)).toBe(true);

    writeStylusSeenSession(true);
    expect(sessionStorage.getItem(STYLUS_SEEN_SESSION_KEY)).toBe('1');
    expect(readStylusSeenSession()).toBe(true);
    writeStylusSeenSession(false);
    expect(readStylusSeenSession()).toBe(false);
  });

  it('throttles palm-rejection hints per cooldown window and honors dismissal', () => {
    const hint = new PalmRejectionHintController(PALM_REJECTION_HINT_COOLDOWN_MS);
    expect(hint.tryShow(1000)).toBe(true);
    expect(hint.tryShow(1000 + PALM_REJECTION_HINT_COOLDOWN_MS - 1)).toBe(false);
    expect(hint.tryShow(1000 + PALM_REJECTION_HINT_COOLDOWN_MS)).toBe(true);
    hint.dismiss();
    expect(hint.tryShow(1000 + PALM_REJECTION_HINT_COOLDOWN_MS * 10)).toBe(false);
  });
});

describe('touch navigation', () => {
  it('pans, pinches relative to the previous midpoint and resumes with the remaining finger', () => {
    const fingers = new TouchNavigation();
    fingers.start(point(1, 10, 30));
    expect(fingers.move(point(1, 20, 20))).toEqual({ kind: 'pan', dx: 10, dy: -10 });
    fingers.start(point(2, 60, 20));
    expect(fingers.move(point(2, 80, 20))).toEqual({
      kind: 'pinch', anchor: { clientX: 40, clientY: 20 }, scale: 1.5, dx: 10, dy: 0,
    });
    fingers.end(1);
    expect(fingers.move(point(2, 90, 22))).toEqual({ kind: 'pan', dx: 10, dy: 2 });
  });

  it('ignores additional contacts and avoids a scale jump when touches coincide', () => {
    const fingers = new TouchNavigation();
    fingers.start(point(1, 12, 20));
    fingers.start(point(2, 12, 20));
    expect(fingers.start(point(3, 10, 10))).toBe(false);
    expect(fingers.move(point(3, 18, 20))).toBeNull();
    expect(fingers.move(point(1, 20, 20))).toMatchObject({ kind: 'pinch', scale: 1 });
    fingers.clear();
    expect(fingers.move(point(2, 30, 20))).toBeNull();
  });
});

describe('mounted canvas', () => {
  const targetId = 'board:palm-test';
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  function mount(palmRejection: boolean) {
    const initial = useInkStore.getInitialState();
    const board = newDocument('board', 'Palm rejection', 'palm-test');
    useInkStore.setState({
      ...initial, activeTabId: board.id, documents: [board], activeTool: 'gel',
      stylusSettings: { ...initial.stylusSettings, palmRejection, holdToSnapEnabled: false },
    }, true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const onCameraChange = vi.fn();
    const { container } = render(createElement(CanvasInteractionProvider, {
      onOpenPdf() {},
      children: createElement(InkCanvas, { targetId, zoom: 1, initialOrigin: { x: 0, y: 0 }, onCameraChange }),
    }));
    const canvas = container.querySelector('.ink-canvas')!;
    const send = (type: string, pointerType: string, pointerId: number, x: number) =>
      fireEvent(canvas, new PointerEvent(type, {
        pointerType, pointerId, clientX: x, clientY: 24, bubbles: true, cancelable: true,
        button: 0, buttons: type === 'pointerup' ? 0 : 1,
      }));
    return { container, send, onCameraChange };
  }

  it('draws with a single finger on a fresh session even when palmRejection is true by default', () => {
    const { container, send, onCameraChange } = mount(true);
    send('pointerdown', 'touch', 1, 20);
    send('pointermove', 'touch', 1, 45);
    send('pointerup', 'touch', 1, 45);
    expect(useInkStore.getState().strokesByTarget[targetId]).toMatchObject([{ pointerType: 'touch' }]);
    expect(onCameraChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-palm-rejection-hint="true"]')).toBeNull();
  });

  it('auto-activates palm rejection after a pen event, shows recovery pill, and restores finger drawing on tap', () => {
    const { container, send, onCameraChange } = mount(true);
    fireEvent(window, pen('pointermove', 1));
    expect(readStylusSeenSession()).toBe(true);

    send('pointerdown', 'touch', 2, 40);
    send('pointermove', 'touch', 2, 65);
    send('pointerup', 'touch', 2, 65);
    expect(onCameraChange).toHaveBeenCalledWith({ x: 25, y: 0, zoom: 1 });
    expect(useInkStore.getState().strokesByTarget[targetId] ?? []).toEqual([]);

    const pill = container.querySelector('[data-palm-rejection-hint="true"]');
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain('已开启防误触，手指仅用于平移');

    const enableButton = container.querySelector<HTMLButtonElement>('[data-enable-finger-draw-btn="true"]');
    expect(enableButton).not.toBeNull();
    fireEvent.click(enableButton!);
    expect(useInkStore.getState().stylusSettings.palmRejection).toBe(false);
    expect(container.querySelector('[data-palm-rejection-hint="true"]')).toBeNull();

    send('pointerdown', 'touch', 3, 20);
    send('pointermove', 'touch', 3, 50);
    send('pointerup', 'touch', 3, 50);
    expect(useInkStore.getState().strokesByTarget[targetId]).toMatchObject([{ pointerType: 'touch' }]);
  });

  it('keeps the palm-rejection hint hidden once dismissed and preserves stylusSeen across remount', () => {
    writeStylusSeenSession(true);
    const { container, send } = mount(true);
    expect(readStylusSeenSession()).toBe(true);

    send('pointerdown', 'touch', 1, 30);
    send('pointerup', 'touch', 1, 30);
    const closeBtn = container.querySelector<HTMLButtonElement>('.ink-palm-rejection-hint-close');
    expect(closeBtn).not.toBeNull();
    fireEvent.click(closeBtn!);
    expect(container.querySelector('[data-palm-rejection-hint="true"]')).toBeNull();

    send('pointerdown', 'touch', 2, 40);
    send('pointerup', 'touch', 2, 40);
    expect(container.querySelector('[data-palm-rejection-hint="true"]')).toBeNull();
  });

  it('discards an early palm stroke, preserves pen ink and allows navigation immediately after lift', () => {
    const { send, onCameraChange } = mount(false);
    send('pointerdown', 'touch', 2, 60);
    send('pointerdown', 'pen', 1, 20);
    send('pointermove', 'touch', 2, 70);
    send('pointermove', 'pen', 1, 30);
    send('pointerup', 'touch', 2, 70);
    send('pointerup', 'pen', 1, 30);
    expect(onCameraChange).not.toHaveBeenCalled();
    send('pointerdown', 'touch', 3, 50);
    send('pointermove', 'touch', 3, 60);
    send('pointerup', 'touch', 3, 60);
    expect(onCameraChange).toHaveBeenCalledWith({ x: 10, y: 0, zoom: 1 });
    expect(useInkStore.getState().strokesByTarget[targetId]).toMatchObject([{ pointerType: 'pen' }]);
  });

  it('applies the pinch as one anchored camera update without writing ink', () => {
    const { send, onCameraChange } = mount(true);
    send('pointerdown', 'touch', 1, 20);
    send('pointerdown', 'touch', 2, 60);
    send('pointermove', 'touch', 2, 80);
    send('pointerup', 'touch', 1, 20);
    send('pointerup', 'touch', 2, 80);
    expect(onCameraChange).toHaveBeenCalledExactlyOnceWith({ x: -10, y: -12, zoom: 1.5 });
    expect(useInkStore.getState().strokesByTarget[targetId] ?? []).toEqual([]);
  });

  it('cancels a pending touch when the pen lands outside this canvas', () => {
    const { send } = mount(false);
    send('pointerdown', 'touch', 2, 35);
    fireEvent(window, pen('pointerdown'));
    fireEvent(window, pen('pointerup'));
    send('pointerup', 'touch', 2, 35);
    expect(useInkStore.getState().strokesByTarget[targetId] ?? []).toEqual([]);
    send('pointerdown', 'mouse', 3, 45);
    send('pointerup', 'mouse', 3, 45);
    expect(useInkStore.getState().strokesByTarget[targetId]).toMatchObject([{ pointerType: 'mouse' }]);
  });
});
