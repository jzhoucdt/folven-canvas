import type { Camera } from './geometry';

export type CameraMotionMode = 'idle' | 'animate' | 'coast';

export interface Velocity2D {
  vx: number;
  vy: number;
}

export interface VelocitySamplerOptions {
  /** Trailing sample window in milliseconds (default 100 ms). */
  windowMs?: number;
  /** Minimum elapsed time across samples in milliseconds to ignore sub-frame spikes (default 8 ms). */
  minDurationMs?: number;
  /** Maximum pause before release in milliseconds; longer pauses yield zero velocity (default 50 ms). */
  staleMs?: number;
  /** Minimum speed in px/ms below which micro-jitter is ignored (default 0.08 px/ms). */
  minSpeed?: number;
  /** Maximum clamped speed in px/ms (default 4.5 px/ms). */
  maxSpeed?: number;
}

export interface VelocitySampler {
  reset(now?: number): void;
  push(dx: number, dy: number, now?: number): void;
  velocity(now?: number): Velocity2D;
}

export interface ExponentialStepOptions {
  damping?: number;
  positionEpsilon?: number;
  zoomEpsilon?: number;
  snap?: boolean;
}

export interface AnimateToOptions {
  immediate?: boolean;
  damping?: number;
  positionEpsilon?: number;
  zoomEpsilon?: number;
  onSettle?: () => void;
  onCancel?: () => void;
}

export interface CoastOptions {
  friction?: number;
  minSpeed?: number;
  maxSpeed?: number;
  stopSpeed?: number;
  onSettle?: () => void;
  onCancel?: () => void;
}

export interface CameraMotionControllerOptions {
  read: () => Camera;
  /**
   * Apply a camera update. May optionally return the actual applied camera
   * (e.g. after scroll-bounds clamping) so coasting stops cleanly at edges.
   */
  apply: (camera: Camera) => Camera | undefined;
  damping?: number;
  friction?: number;
  positionEpsilon?: number;
  zoomEpsilon?: number;
  minSpeed?: number;
  maxSpeed?: number;
  stopSpeed?: number;
  now?: () => number;
}

export interface CameraMotionController {
  animateTo(target: Camera, options?: AnimateToOptions): boolean;
  coast(vx: number, vy: number, options?: CoastOptions): boolean;
  cancel(): void;
  dispose(): void;
  isActive(): boolean;
  getMode(): CameraMotionMode;
  getTarget(): Camera | null;
}

const DEFAULT_WINDOW_MS = 100;
const DEFAULT_MIN_DURATION_MS = 8;
const DEFAULT_STALE_MS = 50;
const DEFAULT_MIN_SPEED = 0.08;
const DEFAULT_MAX_SPEED = 4.5;
const DEFAULT_STOP_SPEED = 0.02;
const DEFAULT_DAMPING = 20;
const DEFAULT_FRICTION = 6;
const DEFAULT_POSITION_EPSILON = 0.25;
const DEFAULT_ZOOM_EPSILON = 0.0005;
const MAX_DT_MS = 64;

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

export function clampVelocity(vx: number, vy: number, minSpeed = DEFAULT_MIN_SPEED, maxSpeed = DEFAULT_MAX_SPEED): Velocity2D {
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return { vx: 0, vy: 0 };
  const speed = Math.hypot(vx, vy);
  if (speed < minSpeed || speed <= 0) return { vx: 0, vy: 0 };
  if (speed <= maxSpeed) return { vx, vy };
  const scale = maxSpeed / speed;
  return { vx: vx * scale, vy: vy * scale };
}

export function stepExponentialCamera(
  current: Camera,
  target: Camera,
  dtMs: number,
  options: ExponentialStepOptions = {},
): { camera: Camera; settled: boolean } {
  const {
    damping = DEFAULT_DAMPING,
    positionEpsilon = DEFAULT_POSITION_EPSILON,
    zoomEpsilon = DEFAULT_ZOOM_EPSILON,
    snap = false,
  } = options;
  const clampedDt = Math.min(MAX_DT_MS, Math.max(0, dtMs));
  const alpha = snap ? 1 : 1 - Math.exp(-damping * clampedDt / 1000);
  const approach = (from: number, to: number, epsilon: number) =>
    alpha === 1 || Math.abs(to - from) <= epsilon ? to : from + alpha * (to - from);
  const camera: Camera = {
    x: approach(current.x, target.x, positionEpsilon),
    y: approach(current.y, target.y, positionEpsilon),
    zoom: approach(current.zoom, target.zoom, zoomEpsilon),
  };
  const settled = camera.x === target.x && camera.y === target.y && camera.zoom === target.zoom;
  return { camera, settled };
}

export function createVelocitySampler(options: VelocitySamplerOptions = {}): VelocitySampler {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const minDurationMs = options.minDurationMs ?? DEFAULT_MIN_DURATION_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const minSpeed = options.minSpeed ?? DEFAULT_MIN_SPEED;
  const maxSpeed = options.maxSpeed ?? DEFAULT_MAX_SPEED;
  const samples: Array<{ x: number; y: number; t: number }> = [];

  function reset(now = performance.now()): void {
    samples.length = 0;
    samples.push({ x: 0, y: 0, t: now });
  }

  function push(dx: number, dy: number, now = performance.now()): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (samples.length === 0) samples.push({ x: 0, y: 0, t: now });
    const last = samples[samples.length - 1];
    samples.push({ x: last.x + dx, y: last.y + dy, t: now });
    const cutoff = now - windowMs;
    while (samples.length > 2 && samples[1].t < cutoff) {
      samples.shift();
    }
  }

  function velocity(now = performance.now()): Velocity2D {
    if (samples.length < 2) return { vx: 0, vy: 0 };
    const last = samples[samples.length - 1];
    if (now - last.t > staleMs) return { vx: 0, vy: 0 };
    const cutoff = now - windowMs;
    let first: { x: number; y: number; t: number } | undefined;
    for (let i = 0; i < samples.length - 1; i++) {
      if (samples[i].t >= cutoff) {
        first = samples[i];
        break;
      }
    }
    if (!first) return { vx: 0, vy: 0 };
    const dt = last.t - first.t;
    if (dt < minDurationMs || dt <= 0) return { vx: 0, vy: 0 };
    return clampVelocity((last.x - first.x) / dt, (last.y - first.y) / dt, minSpeed, maxSpeed);
  }

  return { reset, push, velocity };
}

export function createCameraMotionController(options: CameraMotionControllerOptions): CameraMotionController {
  const defaultDamping = options.damping ?? DEFAULT_DAMPING;
  const defaultFriction = options.friction ?? DEFAULT_FRICTION;
  const defaultPositionEpsilon = options.positionEpsilon ?? DEFAULT_POSITION_EPSILON;
  const defaultZoomEpsilon = options.zoomEpsilon ?? DEFAULT_ZOOM_EPSILON;
  const defaultMinSpeed = options.minSpeed ?? DEFAULT_MIN_SPEED;
  const defaultMaxSpeed = options.maxSpeed ?? DEFAULT_MAX_SPEED;
  const defaultStopSpeed = options.stopSpeed ?? DEFAULT_STOP_SPEED;
  const getNow = options.now ?? (() => performance.now());

  let mode: CameraMotionMode = 'idle';
  let frameId: number | undefined;
  let lastTime = 0;
  let current: Camera = { x: 0, y: 0, zoom: 1 };
  let target: Camera | null = null;
  let vx = 0;
  let vy = 0;
  let activeDamping = defaultDamping;
  let activePositionEpsilon = defaultPositionEpsilon;
  let activeZoomEpsilon = defaultZoomEpsilon;
  let activeFriction = defaultFriction;
  let activeStopSpeed = defaultStopSpeed;
  let onSettle: (() => void) | undefined;
  let onCancel: (() => void) | undefined;

  function clearLoop(): void {
    if (frameId !== undefined) {
      cancelAnimationFrame(frameId);
      frameId = undefined;
    }
  }

  function resetState(): void {
    mode = 'idle';
    target = null;
    vx = 0;
    vy = 0;
    onSettle = undefined;
    onCancel = undefined;
  }

  function finishSettle(): void {
    const settle = onSettle;
    clearLoop();
    resetState();
    settle?.();
  }

  function schedule(): void {
    if (frameId !== undefined) return;
    frameId = requestAnimationFrame(tick);
  }

  function tick(now: number): void {
    frameId = undefined;
    if (mode === 'idle') return;
    const dt = Math.min(MAX_DT_MS, Math.max(0, now - lastTime));
    lastTime = now;

    if (mode === 'animate' && target) {
      const step = stepExponentialCamera(current, target, dt, {
        damping: activeDamping,
        positionEpsilon: activePositionEpsilon,
        zoomEpsilon: activeZoomEpsilon,
        snap: prefersReducedMotion(),
      });
      const applied = options.apply(step.camera);
      current = applied ?? step.camera;
      if (step.settled) {
        finishSettle();
        return;
      }
      schedule();
      return;
    }

    if (mode === 'coast') {
      if (prefersReducedMotion()) {
        finishSettle();
        return;
      }
      const decay = Math.exp(-activeFriction * dt / 1000);
      const factor = dt > 0 && activeFriction > 0 ? (1 - decay) / (activeFriction / 1000) : 0;
      const dx = vx * factor;
      const dy = vy * factor;
      vx *= decay;
      vy *= decay;

      const desired: Camera = { x: current.x + dx, y: current.y + dy, zoom: current.zoom };
      const applied = options.apply(desired) ?? options.read();

      // Stop individual axes cleanly when hitting scroll or viewport bounds.
      if (Math.abs(dx) > 0.5 && Math.abs(applied.x - current.x) < 0.05) vx = 0;
      if (Math.abs(dy) > 0.5 && Math.abs(applied.y - current.y) < 0.05) vy = 0;
      current = applied;

      if (Math.hypot(vx, vy) < activeStopSpeed) {
        finishSettle();
        return;
      }
      schedule();
    }
  }

  function animateTo(nextTarget: Camera, animateOptions: AnimateToOptions = {}): boolean {
    if (![nextTarget.x, nextTarget.y, nextTarget.zoom].every(Number.isFinite) || nextTarget.zoom <= 0) {
      return false;
    }
    const immediate = Boolean(animateOptions.immediate) || prefersReducedMotion();
    const posEps = animateOptions.positionEpsilon ?? defaultPositionEpsilon;
    const zoomEps = animateOptions.zoomEpsilon ?? defaultZoomEpsilon;
    const start = mode === 'animate' ? current : options.read();

    if (immediate || (
      Math.abs(nextTarget.x - start.x) <= posEps &&
      Math.abs(nextTarget.y - start.y) <= posEps &&
      Math.abs(nextTarget.zoom - start.zoom) <= zoomEps
    )) {
      clearLoop();
      resetState();
      options.apply(nextTarget);
      animateOptions.onSettle?.();
      return false;
    }

    current = start;
    target = { ...nextTarget };
    vx = 0;
    vy = 0;
    activeDamping = animateOptions.damping ?? defaultDamping;
    activePositionEpsilon = posEps;
    activeZoomEpsilon = zoomEps;
    onSettle = animateOptions.onSettle;
    onCancel = animateOptions.onCancel;
    const wasAnimating = mode === 'animate';
    mode = 'animate';
    if (!wasAnimating) lastTime = getNow();
    schedule();
    return true;
  }

  function coast(initialVx: number, initialVy: number, coastOptions: CoastOptions = {}): boolean {
    if (prefersReducedMotion()) return false;
    const clamped = clampVelocity(
      initialVx,
      initialVy,
      coastOptions.minSpeed ?? defaultMinSpeed,
      coastOptions.maxSpeed ?? defaultMaxSpeed,
    );
    if (clamped.vx === 0 && clamped.vy === 0) return false;

    clearLoop();
    current = options.read();
    target = null;
    vx = clamped.vx;
    vy = clamped.vy;
    activeFriction = coastOptions.friction ?? defaultFriction;
    activeStopSpeed = coastOptions.stopSpeed ?? defaultStopSpeed;
    onSettle = coastOptions.onSettle;
    onCancel = coastOptions.onCancel;
    mode = 'coast';
    lastTime = getNow();
    schedule();
    return true;
  }

  function cancel(): void {
    if (mode === 'idle' && frameId === undefined) return;
    const cancelCb = onCancel;
    clearLoop();
    resetState();
    cancelCb?.();
  }

  function dispose(): void {
    clearLoop();
    resetState();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleVisibilityChange);
  }

  function handleVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.hidden) cancel();
  }

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibilityChange);

  return {
    animateTo,
    coast,
    cancel,
    dispose,
    isActive: () => mode !== 'idle',
    getMode: () => mode,
    getTarget: () => (mode === 'animate' && target ? { ...target } : null),
  };
}
