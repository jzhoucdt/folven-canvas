// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { classifyWheelZone, computeWheelZoomScale, createPenWheelRouter, getLastPointerState, installGlobalWheelRouter,
  resolveZoomAnchor, ROUTED_WHEEL_EVENT, type WheelInput } from '../wheelRouter';

describe('wheel zoom scale', () => {
  it('defaults to an approximately 8% zoom-in step between fine and fast', () => {
    const fine = computeWheelZoomScale(-120, 'fine');
    const normal = computeWheelZoomScale(-120);
    const fast = computeWheelZoomScale(-120, 'fast');
    expect(normal).toBeGreaterThan(1.06);
    expect(normal).toBeLessThan(1.11);
    expect(fine).toBeLessThan(normal);
    expect(normal).toBeLessThan(fast);
    expect(fine).toBe(Math.exp(120 * 0.00042));
    expect(normal).toBe(Math.exp(120 * 0.0007));
    expect(fast).toBe(Math.exp(120 * 0.0012));
  });

  it('clamps normalized deltas in both directions and accepts a custom clamp', () => {
    expect(computeWheelZoomScale(-1_000)).toBe(Math.exp(400 * 0.0007));
    expect(computeWheelZoomScale(1_000)).toBe(Math.exp(-400 * 0.0007));
    expect(computeWheelZoomScale(-1_000, 'fast', 200)).toBe(Math.exp(200 * 0.0012));
  });
});

describe('pen wheel routing', () => {
  it.each([false, true])('reanchors a same-canvas dial event with distinct descendants: %s', (childTarget) => {
    const canvas = document.createElement('div');
    canvas.className = 'ink-canvas';
    canvas.dataset.targetId = 'board:dial';
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 400));
    const child = canvas.appendChild(document.createElement('span'));
    const router = createPenWheelRouter(() => childTarget ? child : canvas);
    router.observePointer({ type: 'pointerenter', pointerType: 'pen', clientX: 250, clientY: 180, timeStamp: 1 });
    router.observePointer({ type: 'pointermove', pointerType: 'mouse', clientX: 30, clientY: 40, timeStamp: 2 });
    canvas.addEventListener('wheel', router.route, { capture: true });
    const native = vi.fn();
    const routed = vi.fn();
    canvas.addEventListener('wheel', native);
    canvas.addEventListener(ROUTED_WHEEL_EVENT, routed);
    expect(canvas.dispatchEvent(new WheelEvent('wheel', {
      clientX: 30, clientY: 40, deltaY: -40, bubbles: true, cancelable: true,
    }))).toBe(false);
    expect(routed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      detail: expect.objectContaining({ clientX: 250, clientY: 180, deltaY: -40 }),
    }));
    expect(native).not.toHaveBeenCalled();
    expect(canvas.dispatchEvent(new WheelEvent('wheel', { clientX: 251, clientY: 181, cancelable: true }))).toBe(true);
    expect(native).toHaveBeenCalledOnce();
    expect(routed).toHaveBeenCalledOnce();
  });

  it('exposes global pen state and clears hover on leaving the window', () => {
    const uninstall = installGlobalWheelRouter();
    try {
      window.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'pen', clientX: 50, clientY: 60 }));
      expect(getLastPointerState()?.lastPenHover).toMatchObject({ x: 50, y: 60, isHovering: true });
      window.dispatchEvent(new PointerEvent('pointerout', { pointerType: 'pen', relatedTarget: document.body }));
      expect(getLastPointerState()?.lastPenHover?.isHovering).toBe(true);
      window.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'pen' }));
      expect(getLastPointerState()?.lastPenHover).toMatchObject({ x: 50, y: 60, isHovering: false });
    } finally {
      uninstall();
    }
  });

  it.each([
    { selector: '.ink-canvas', markup: '<div class="ink-canvas" data-target-id="board:routing"><span></span></div>', zone: 'ink-canvas' },
    { selector: '.rpw-root', markup: '<div class="rpw-root" data-wheel-zone="pen-wheel"><button data-wheel-slot="0"></button></div>', zone: 'pen-wheel' },
    { selector: '.rcw-fan', markup: '<div class="rcw-fan" data-wheel-zone="color-wheel"><button></button></div>', zone: 'color-wheel' },
  ])('redirects the native PDF wheel to the hovered $selector control', ({ selector, markup, zone }) => {
    const workspace = document.createElement('div');
    workspace.innerHTML = `${markup}<div class="pdf-viewport"><div class="ink-canvas" data-target-id="pdf-page:doc:1"></div></div>`;
    const pdf = workspace.querySelector('.pdf-viewport')!;
    const control = workspace.querySelector(selector)!.firstElementChild!;
    expect(classifyWheelZone(control)).toBe(zone);
    const router = createPenWheelRouter(() => control);
    router.observePointer({ type: 'pointermove', pointerType: 'pen', clientX: 28, clientY: 31, timeStamp: 1 });
    workspace.addEventListener('wheel', router.route, { capture: true });
    const native = vi.fn();
    const routed = vi.fn((event: Event) => {
      event.preventDefault();
      return (event as CustomEvent<WheelInput>).detail;
    });
    pdf.addEventListener('wheel', native);
    pdf.addEventListener(ROUTED_WHEEL_EVENT, native);
    control.addEventListener(ROUTED_WHEEL_EVENT, routed);
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 1, deltaY: -40, shiftKey: true });
    expect(pdf.firstElementChild!.dispatchEvent(event)).toBe(false);
    expect(routed).toHaveBeenCalledOnce();
    expect(routed.mock.results[0].value).toEqual({ clientX: 28, clientY: 31, deltaX: 1, deltaY: -40, deltaMode: 0,
      ctrlKey: false, metaKey: false, shiftKey: true, altKey: false });
    expect(native).not.toHaveBeenCalled();
  });

  it('uses the pen hit target across zones while a real mouse move restores native routing', () => {
    const workspace = document.createElement('div');
    workspace.innerHTML = `<div class="pdf-viewport"><div class="ink-canvas" data-target-id="pdf-page:doc:1"></div></div>
      <div class="scratchpad"><div class="ink-canvas" data-target-id="pdf-scratch-page:doc:1"></div></div>`;
    const [pdf, scratch] = workspace.querySelectorAll('.ink-canvas');
    expect(classifyWheelZone(pdf)).toBe('pdf-viewport');
    expect(classifyWheelZone(scratch)).toBe('ink-canvas');
    const hitTest = vi.fn(() => pdf);
    const router = createPenWheelRouter(hitTest);
    const observe = (pointerType: string, clientX: number, clientY: number, timeStamp: number) =>
      router.observePointer({ type: 'pointermove', pointerType, clientX, clientY, timeStamp });
    observe('mouse', 10, 10, 1);
    observe('pen', 200, 150, 2);
    observe('mouse', 12, 10, 3);
    const routed = vi.fn((event: Event) => (event as CustomEvent<WheelInput>).detail);
    pdf.addEventListener(ROUTED_WHEEL_EVENT, routed);
    workspace.addEventListener('wheel', router.route, { capture: true });
    const native = vi.fn();
    scratch.addEventListener('wheel', native);
    const send = () => scratch.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, altKey: true, deltaY: -30, deltaMode: 1,
    }));
    expect(send()).toBe(false);
    expect(hitTest).toHaveBeenCalledWith(200, 150);
    expect(routed.mock.results[0].value).toMatchObject({ clientX: 200, clientY: 150, deltaY: -30, deltaMode: 1, altKey: true });
    expect(native).not.toHaveBeenCalled();
    observe('mouse', 13, 11, 4);
    expect(send()).toBe(true);
    expect(native).toHaveBeenCalledOnce();
    expect(routed).toHaveBeenCalledOnce();
  });

  it('keeps Light Table pinch zoom local after the pen hovered another control', () => {
    const workspace = document.createElement('div');
    workspace.innerHTML = '<div class="pdf-thumbnail-scroll"><img></div><div class="rpw-root" data-wheel-zone="pen-wheel"></div>';
    const image = workspace.querySelector('img')!;
    const wheel = workspace.querySelector('.rpw-root')!;
    const router = createPenWheelRouter(() => wheel);
    router.observePointer({ type: 'pointermove', pointerType: 'pen', clientX: 28, clientY: 31, timeStamp: 1 });
    workspace.addEventListener('wheel', router.route, { capture: true });
    const zoom = vi.fn();
    const routed = vi.fn();
    image.addEventListener('wheel', zoom);
    wheel.addEventListener(ROUTED_WHEEL_EVENT, routed);
    image.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -24, bubbles: true, cancelable: true }));
    expect(zoom).toHaveBeenCalledOnce();
    expect(routed).not.toHaveBeenCalled();
  });

  it.each(['pointerup', 'pointercancel'] as const)('skips contact hit tests and routes the first wheel at the final %s position', (endType) => {
    const workspace = document.createElement('div');
    workspace.innerHTML = `<div class="ink-canvas" data-target-id="board:routing"><span></span></div>
      <div class="pdf-viewport"><div class="ink-canvas" data-target-id="pdf-page:doc:1"></div></div>`;
    const pdf = workspace.querySelector('.pdf-viewport')!;
    const control = workspace.querySelector('.ink-canvas')!.firstElementChild!;
    const hitTest = vi.fn(() => control);
    const router = createPenWheelRouter(hitTest);
    workspace.addEventListener('wheel', router.route, { capture: true });
    const routed = vi.fn((event: Event) => {
      event.preventDefault();
      return (event as CustomEvent<WheelInput>).detail;
    });
    control.addEventListener(ROUTED_WHEEL_EVENT, routed);

    router.observePointer({
      type: 'pointerdown', pointerType: 'pen', clientX: 10, clientY: 20, timeStamp: 1, pressure: 0.6, buttons: 1,
    });
    for (let index = 1; index <= 240; index++) {
      router.observePointer({
        type: 'pointermove', pointerType: 'pen', clientX: 10 + index, clientY: 20 + index, timeStamp: 1 + index * 4, pressure: 0.6, buttons: 1,
      });
    }
    expect(hitTest).not.toHaveBeenCalled();
    expect(router.getState()).toMatchObject({
      penInContact: true,
      lastPenHover: { x: 250, y: 260, time: 961 },
      dwellMs: 0,
    });

    router.observePointer({
      type: endType, pointerType: 'pen', clientX: 275, clientY: 285, timeStamp: 965, pressure: 0, buttons: 0,
    });
    expect(router.getState()).toMatchObject({
      penInContact: false,
      lastPenHover: { x: 275, y: 285, time: 965 },
      velocityPxPerFrame: 0,
      dwellMs: 0,
    });

    expect(hitTest).not.toHaveBeenCalled();
    const wheelAfterLift = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -40 });
    expect(pdf.firstElementChild!.dispatchEvent(wheelAfterLift)).toBe(false);
    expect(hitTest).toHaveBeenCalledExactlyOnceWith(275, 285);
    expect(routed).toHaveBeenCalledOnce();
    expect(routed.mock.results[0].value).toMatchObject({ clientX: 275, clientY: 285, deltaY: -40 });

    router.observePointer({
      type: 'pointermove', pointerType: 'pen', clientX: 252, clientY: 262, timeStamp: 980, pressure: 0, buttons: 0,
    });
    expect(hitTest).toHaveBeenCalledTimes(2);
    expect(hitTest).toHaveBeenLastCalledWith(252, 262);
  });
});

describe('canvas zoom anchor', () => {
  it('resolves active or recent in-bounds pen, then active mouse, then center', () => {
    const viewport = { width: 800, height: 600 };
    const mouse = { x: 400, y: 50, time: 6000, isHovering: true };
    const pen = { x: 100, y: 150, time: 3000, isHovering: false };
    expect(resolveZoomAnchor(viewport, { ...pen, isHovering: true }, mouse, 7000)).toMatchObject({ x: 100, y: 150 });
    expect(resolveZoomAnchor(viewport, pen, mouse, 6000)).toBe(pen);
    expect(resolveZoomAnchor(viewport, { ...pen, x: -1, isHovering: true }, mouse, 6000)).toBe(mouse);
    expect(resolveZoomAnchor(viewport, pen, mouse, 6001)).toBe(mouse);
    expect(resolveZoomAnchor(viewport, pen, { ...mouse, isHovering: false }, 6001)).toEqual({ x: 400, y: 300 });
  });
});
