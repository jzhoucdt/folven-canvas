// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { BlockDocWorkspace } from '../../blocknote/BlockDocWorkspace';
import { createEmptyBlockDoc } from '../../blocknote/blockModel';
import {
  clampVelocity,
  createCameraMotionController,
  createVelocitySampler,
  prefersReducedMotion,
  stepExponentialCamera,
} from '../cameraMotion';
import type { Camera } from '../geometry';
import { useScrollPan } from '../useScrollPan';
import { useInkStore } from '../../store/useInkStore';

function setupFakeRaf() {
  let now = 0;
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const raf = vi.fn((callback: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  });
  const caf = vi.fn((id: number) => {
    callbacks.delete(id);
  });
  vi.stubGlobal('requestAnimationFrame', raf);
  vi.stubGlobal('cancelAnimationFrame', caf);

  function step(dtMs = 16) {
    now += dtMs;
    const pending = Array.from(callbacks.entries());
    callbacks.clear();
    for (const [, cb] of pending) {
      cb(now);
    }
  }

  function runUntilIdle(maxFrames = 120, dtMs = 16) {
    let count = 0;
    while (callbacks.size > 0 && count < maxFrames) {
      step(dtMs);
      count++;
    }
    return count;
  }

  return {
    getNow: () => now,
    setNow: (value: number) => { now = value; },
    step,
    runUntilIdle,
    pendingCount: () => callbacks.size,
    raf,
    caf,
  };
}

function setReducedMotion(matches: boolean) {
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches,
    media: '(prefers-reduced-motion: reduce)',
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })));
}

beforeEach(() => {
  setReducedMotion(false);
});

afterEach(() => {
  cleanup();
  useInkStore.setState(useInkStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('cameraMotion primitives', () => {
  it('converges exponentially over multiple frames and calls onSettle once', () => {
    const clock = setupFakeRaf();
    let camera: Camera = { x: 0, y: 0, zoom: 1 };
    const onSettle = vi.fn();
    const controller = createCameraMotionController({
      read: () => camera,
      apply: (next) => { camera = next; return camera; },
    });

    const started = controller.animateTo({ x: 200, y: -120, zoom: 2 }, { onSettle });
    expect(started).toBe(true);
    expect(controller.isActive()).toBe(true);
    expect(controller.getMode()).toBe('animate');
    expect(camera).toEqual({ x: 0, y: 0, zoom: 1 });

    clock.step(16);
    expect(camera.x).toBeGreaterThan(0);
    expect(camera.x).toBeLessThan(200);
    expect(camera.y).toBeLessThan(0);
    expect(camera.y).toBeGreaterThan(-120);
    expect(camera.zoom).toBeGreaterThan(1);
    expect(camera.zoom).toBeLessThan(2);
    expect(onSettle).not.toHaveBeenCalled();

    const frames = clock.runUntilIdle();
    expect(frames).toBeGreaterThan(1);
    expect(camera).toEqual({ x: 200, y: -120, zoom: 2 });
    expect(controller.isActive()).toBe(false);
    expect(onSettle).toHaveBeenCalledTimes(1);
  });

  it('retargets mid-flight without resetting the animation loop', () => {
    const clock = setupFakeRaf();
    let camera: Camera = { x: 0, y: 0, zoom: 1 };
    const controller = createCameraMotionController({
      read: () => camera,
      apply: (next) => { camera = next; return camera; },
    });

    controller.animateTo({ x: 100, y: 0, zoom: 1 });
    clock.step(16);
    const midX = camera.x;
    expect(midX).toBeGreaterThan(0);

    controller.animateTo({ x: 300, y: 0, zoom: 1.5 });
    expect(clock.caf).not.toHaveBeenCalled();
    expect(controller.getTarget()).toEqual({ x: 300, y: 0, zoom: 1.5 });

    clock.runUntilIdle();
    expect(camera).toEqual({ x: 300, y: 0, zoom: 1.5 });
  });

  it('applies friction coasting, clamps peak velocity, and settles cleanly', () => {
    const clock = setupFakeRaf();
    let camera: Camera = { x: 0, y: 0, zoom: 1 };
    const onSettle = vi.fn();
    const controller = createCameraMotionController({
      read: () => camera,
      apply: (next) => { camera = next; return camera; },
      friction: 6,
      maxSpeed: 2,
    });

    // Huge input velocity should be clamped to maxSpeed = 2 px/ms
    const started = controller.coast(100, 0, { onSettle });
    expect(started).toBe(true);
    expect(controller.getMode()).toBe('coast');

    clock.step(16);
    const firstStep = camera.x;
    // At clamped vx = 2 px/ms over 16ms, displacement <= 32px
    expect(firstStep).toBeGreaterThan(20);
    expect(firstStep).toBeLessThanOrEqual(32);

    clock.step(16);
    const secondStep = camera.x - firstStep;
    expect(secondStep).toBeLessThan(firstStep);
    expect(secondStep).toBeGreaterThan(0);

    clock.runUntilIdle();
    // Exact integral of 2 px/ms with friction=6/s is ~333px
    expect(camera.x).toBeGreaterThan(300);
    expect(camera.x).toBeLessThan(350);
    expect(controller.isActive()).toBe(false);
    expect(onSettle).toHaveBeenCalledTimes(1);
  });

  it('stops coasting immediately when hitting scroll bounds', () => {
    const clock = setupFakeRaf();
    let camera: Camera = { x: 0, y: 95, zoom: 1 };
    const onSettle = vi.fn();
    const controller = createCameraMotionController({
      read: () => camera,
      apply: (next) => {
        camera = { x: Math.max(0, next.x), y: Math.max(0, Math.min(100, next.y)), zoom: next.zoom };
        return camera;
      },
    });

    expect(controller.coast(0, 1.5, { onSettle })).toBe(true);
    clock.step(16);
    expect(camera.y).toBe(100);
    // Next frame hits boundary with zero delta -> stops immediately
    clock.step(16);
    expect(controller.isActive()).toBe(false);
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(clock.pendingCount()).toBe(0);
  });

  it('cancels immediately on cancel() with zero subsequent drift', () => {
    const clock = setupFakeRaf();
    let camera: Camera = { x: 0, y: 0, zoom: 1 };
    const onCancel = vi.fn();
    const onSettle = vi.fn();
    const controller = createCameraMotionController({
      read: () => camera,
      apply: (next) => { camera = next; return camera; },
    });

    controller.coast(2, -1, { onCancel, onSettle });
    clock.step(16);
    const frozen = { ...camera };

    controller.cancel();
    expect(controller.isActive()).toBe(false);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSettle).not.toHaveBeenCalled();
    expect(clock.pendingCount()).toBe(0);

    clock.step(100);
    expect(camera).toEqual(frozen);
  });

  it('honors prefers-reduced-motion: reduce by snapping animateTo and disabling coast', () => {
    setReducedMotion(true);
    expect(prefersReducedMotion()).toBe(true);
    const clock = setupFakeRaf();
    let camera: Camera = { x: 0, y: 0, zoom: 1 };
    const onSettle = vi.fn();
    const controller = createCameraMotionController({
      read: () => camera,
      apply: (next) => { camera = next; return camera; },
    });

    const animated = controller.animateTo({ x: 150, y: 75, zoom: 2 }, { onSettle });
    expect(animated).toBe(false);
    expect(camera).toEqual({ x: 150, y: 75, zoom: 2 });
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(clock.pendingCount()).toBe(0);

    const coasted = controller.coast(2, 2);
    expect(coasted).toBe(false);
    expect(controller.isActive()).toBe(false);
    expect(clock.pendingCount()).toBe(0);
  });

  it('samples trailing velocity, ignores micro-jitter and stale pauses, and clamps peaks', () => {
    const sampler = createVelocitySampler({ windowMs: 100, staleMs: 50, minSpeed: 0.1, maxSpeed: 3 });

    // Micro-jitter below minSpeed -> 0
    sampler.reset(0);
    sampler.push(1, 0, 50);
    expect(sampler.velocity(55)).toEqual({ vx: 0, vy: 0 });

    // Stale pause before release (> 50ms) -> 0
    sampler.reset(0);
    sampler.push(100, 0, 40);
    expect(sampler.velocity(120)).toEqual({ vx: 0, vy: 0 });

    // Normal quick flick -> ~2 px/ms
    sampler.reset(0);
    sampler.push(40, 0, 20);
    sampler.push(40, 0, 40);
    const v = sampler.velocity(45);
    expect(v.vx).toBeCloseTo(2, 5);
    expect(v.vy).toBe(0);

    // Peak velocity clamping -> 3 px/ms
    sampler.reset(0);
    sampler.push(500, 0, 20);
    expect(sampler.velocity(25)).toEqual({ vx: 3, vy: 0 });
    expect(clampVelocity(Number.NaN, 5)).toEqual({ vx: 0, vy: 0 });
  });

  it('stepExponentialCamera matches damping formula', () => {
    const step = stepExponentialCamera({ x: 0, y: 0, zoom: 1 }, { x: 100, y: 0, zoom: 1 }, 16, { damping: 24 });
    expect(step.camera.x).toBeCloseTo(100 * (1 - Math.exp(-24 * 0.016)), 6);
    expect(step.settled).toBe(false);
  });
});

describe('viewport integrations', () => {
  it('useScrollPan coasts smoothly on pointerup release and cancels on wheel', () => {
    const clock = setupFakeRaf();
    useInkStore.setState({ activeTool: 'pan' });
    const element = document.createElement('div');
    Object.defineProperties(element, {
      clientWidth: { value: 400 },
      clientHeight: { value: 400 },
      scrollWidth: { value: 2000 },
      scrollHeight: { value: 4000 },
    });
    element.scrollTop = 500;
    const onStart = vi.fn();
    const onMove = vi.fn();
    const onEnd = vi.fn();

    const { result } = renderHook(() => {
      const pane = useRef<HTMLDivElement | null>(element);
      const isPanning = useRef(false);
      return useScrollPan(pane, isPanning, { documentId: 'doc-1', onStart, onMove, onEnd });
    });

    act(() => {
      result.current.onPointerDownCapture({
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        clientX: 100,
        clientY: 300,
        currentTarget: element,
        target: element,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.PointerEvent<HTMLDivElement>);
    });

    clock.setNow(20);
    act(() => {
      result.current.onPointerMoveCapture({
        pointerId: 1,
        clientX: 100,
        clientY: 240,
        currentTarget: element,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.PointerEvent<HTMLDivElement>);
    });

    clock.setNow(40);
    act(() => {
      result.current.onPointerMoveCapture({
        pointerId: 1,
        clientX: 100,
        clientY: 180,
        currentTarget: element,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.PointerEvent<HTMLDivElement>);
    });

    const releaseScrollTop = element.scrollTop;
    expect(releaseScrollTop).toBe(620);

    clock.setNow(44);
    act(() => {
      result.current.onPointerUpCapture({
        type: 'pointerup',
        pointerId: 1,
        currentTarget: element,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.PointerEvent<HTMLDivElement>);
    });

    // Still coasting; onEnd deferred until settle or cancel
    expect(onEnd).not.toHaveBeenCalled();
    act(() => clock.step(16));
    expect(element.scrollTop).toBeGreaterThan(releaseScrollTop);

    const midScrollTop = element.scrollTop;
    // Wheel cancels coast immediately
    act(() => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: 10 }));
    });
    expect(onEnd).toHaveBeenCalledTimes(1);
    act(() => clock.step(100));
    expect(element.scrollTop).toBe(midScrollTop);
  });

  it('BlockDocWorkspace uses smooth scrollIntoView on jump and auto under prefers-reduced-motion', () => {
    const initial = createEmptyBlockDoc();
    const blockId = initial.blocks[0].id;
    const scrollIntoView = vi.fn();
    const { container, rerender } = render(<BlockDocWorkspace title="Notes" data={initial} />);
    const row = container.querySelector<HTMLElement>('[data-block-id]')!;
    row.scrollIntoView = scrollIntoView;

    rerender(<BlockDocWorkspace title="Notes" data={initial} focusBlockId={blockId} focusToken={1} />);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'center', behavior: 'smooth' });

    setReducedMotion(true);
    rerender(<BlockDocWorkspace title="Notes" data={initial} focusBlockId={blockId} focusToken={2} />);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'center', behavior: 'auto' });
  });
});
