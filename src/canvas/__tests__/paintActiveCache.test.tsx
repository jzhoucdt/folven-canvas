// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { DEFAULT_SHAPE_CONFIG } from '../../store/toolSets';
import { useInkStore } from '../../store/useInkStore';
import type { InkTool } from '../../types/ink';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';

const targetId = 'board:paint-active-cache';
const board = newDocument('board', 'PaintActive Cache', 'paint-active-cache');
const noop = () => undefined;
type Coordinate = readonly [number, number];

describe('paintActive snap pill and lasso color caching', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let now: number;
  let nextFrame: number;
  let frames: Map<number, FrameRequestCallback>;
  let activeCtx: ReturnType<typeof createOverlayContext>;

  function createOverlayContext() {
    return {
      resetTransform: vi.fn(),
      clearRect: vi.fn(),
      setTransform: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      setLineDash: vi.fn(),
      closePath: vi.fn(),
      globalAlpha: 1,
      lineWidth: 1,
      strokeStyle: '',
      fillStyle: '',
    };
  }

  beforeEach(() => {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      bezierCurveTo() {}
      ellipse() {}
      closePath() {}
    });
    now = 0;
    nextFrame = 1;
    frames = new Map();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    activeCtx = createOverlayContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.classList.contains('ink-active-canvas')
        ? ({ ...activeCtx, canvas: this } as unknown as CanvasRenderingContext2D)
        : null;
    } as HTMLCanvasElement['getContext']);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    document.documentElement.classList.remove('dark');
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.uiScale;
    document.documentElement.style.removeProperty('--accent');
    document.documentElement.style.removeProperty('--accent-soft');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function frame(time: number) {
    now = time;
    const ready = [...frames.values()];
    frames.clear();
    act(() => {
      for (const callback of ready) callback(time);
    });
  }

  function renderCanvas(tool: InkTool) {
    useInkStore.setState({ activeTool: tool });
    act(() => {
      root.render(
        <CanvasInteractionProvider onOpenPdf={noop}>
          <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
        </CanvasInteractionProvider>,
      );
    });
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  function pointer(target: HTMLElement, type: string, [clientX, clientY]: Coordinate) {
    act(() => {
      target.dispatchEvent(new PointerEvent(type, {
        pointerType: 'mouse',
        pointerId: 1,
        clientX,
        clientY,
        button: 0,
        pressure: type === 'pointerup' ? 0 : 0.25,
        buttons: type === 'pointerup' ? 0 : 1,
        bubbles: true,
        cancelable: true,
      }));
    });
  }

  it('caches snap pill dimensions across repeated frames and re-measures only on message or uiScale changes', () => {
    useInkStore.setState({ shapeConfig: { ...DEFAULT_SHAPE_CONFIG, shapeKind: 'line' } });

    const originalClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
    const canvasClientWidthReads = vi.fn(() => 800);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      if (this.classList.contains('ink-canvas')) return 800;
      if (this.classList.contains('ink-active-canvas')) return canvasClientWidthReads();
      return originalClientWidth?.get ? originalClientWidth.get.call(this) : 0;
    });

    const offsetWidthSpy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(72);
    const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(24);

    const canvas = renderCanvas('shape');
    const pill = mount.querySelector<HTMLElement>('.ink-snap-pill')!;

    offsetWidthSpy.mockClear();
    offsetHeightSpy.mockClear();
    canvasClientWidthReads.mockClear();

    // Start dragging a horizontal line: first snap frame measures once.
    pointer(canvas, 'pointerdown', [20, 100]);
    pointer(canvas, 'pointermove', [120, 104]);
    frame(16);
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.snapGuideLabel).toBe('0° 水平');
    expect(pill.textContent).toBe('0° 水平');
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(1);
    expect(canvasClientWidthReads).not.toHaveBeenCalled();

    // Subsequent frames with the same snap message perform zero layout reads.
    pointer(canvas, 'pointermove', [160, 103]);
    frame(32);
    pointer(canvas, 'pointermove', [200, 102]);
    frame(48);
    pointer(canvas, 'pointermove', [240, 101]);
    frame(64);
    expect(pill.dataset.snapGuideLabel).toBe('0° 水平');
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(1);
    expect(canvasClientWidthReads).not.toHaveBeenCalled();

    // Moving to a 90° vertical snap changes the message and triggers one re-measure.
    pointer(canvas, 'pointermove', [22, 220]);
    frame(80);
    expect(pill.dataset.snapGuideLabel).toBe('90° 垂直');
    expect(offsetWidthSpy).toHaveBeenCalledTimes(2);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(2);

    // Repeating frames at 90° vertical performs zero additional layout reads.
    pointer(canvas, 'pointermove', [21, 250]);
    frame(96);
    expect(offsetWidthSpy).toHaveBeenCalledTimes(2);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(2);

    // Changing themeSettings.uiScale invalidates cached pill dimensions.
    act(() => {
      const current = useInkStore.getState().themeSettings;
      useInkStore.setState({ themeSettings: { ...current, uiScale: 120 } });
    });
    pointer(canvas, 'pointermove', [21, 280]);
    frame(112);
    expect(offsetWidthSpy).toHaveBeenCalledTimes(3);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(3);

    // Finishing the gesture hides the pill and clears data-snap-guide-label.
    pointer(canvas, 'pointerup', [21, 280]);
    expect(pill.hidden).toBe(true);
    expect(pill.dataset.snapGuideLabel).toBeUndefined();

    // Starting a new gesture with the same message restores visibility without re-measuring.
    pointer(canvas, 'pointerdown', [40, 100]);
    pointer(canvas, 'pointermove', [42, 240]);
    frame(128);
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.snapGuideLabel).toBe('90° 垂直');
    expect(offsetWidthSpy).toHaveBeenCalledTimes(3);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(3);
    expect(canvasClientWidthReads).not.toHaveBeenCalled();
  });

  it('caches getComputedStyle during lasso selection and invalidates on theme and DOM attribute changes', async () => {
    let accent = '#5a4fd8';
    let accentSoft = 'rgba(90, 79, 216, 0.12)';
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      if (el === document.documentElement) {
        return {
          getPropertyValue: (prop: string) => {
            if (prop === '--accent') return accent;
            if (prop === '--accent-soft') return accentSoft;
            return '';
          },
        } as CSSStyleDeclaration;
      }
      return originalGetComputedStyle(el, pseudo);
    });

    const strokeStyles: string[] = [];
    const fillStyles: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      if (!this.classList.contains('ink-active-canvas')) return null;
      const ctx = {
        ...activeCtx,
        canvas: this,
        stroke: vi.fn(function (this: { strokeStyle: string }) {
          strokeStyles.push(this.strokeStyle);
        }),
        fill: vi.fn(function (this: { fillStyle: string }) {
          fillStyles.push(this.fillStyle);
        }),
      };
      return ctx as unknown as CanvasRenderingContext2D;
    } as HTMLCanvasElement['getContext']);

    const canvas = renderCanvas('lasso');
    getComputedStyleSpy.mockClear();

    // Drag lasso across multiple animation frames: getComputedStyle is called only once.
    pointer(canvas, 'pointerdown', [40, 40]);
    pointer(canvas, 'pointermove', [80, 50]);
    frame(16);
    pointer(canvas, 'pointermove', [120, 80]);
    frame(32);
    pointer(canvas, 'pointermove', [100, 120]);
    frame(48);
    pointer(canvas, 'pointermove', [60, 110]);
    frame(64);

    const rootStyleCalls = () => getComputedStyleSpy.mock.calls.filter(([el]) => el === document.documentElement).length;
    expect(rootStyleCalls()).toBe(1);
    expect(strokeStyles.at(-1)).toBe('#5a4fd8');
    expect(fillStyles.at(-1)).toBe('rgba(90, 79, 216, 0.12)');

    // Updating themeSettings.mode invalidates the cache.
    accent = '#8b83ff';
    accentSoft = 'rgba(139, 131, 255, 0.18)';
    act(() => {
      const current = useInkStore.getState().themeSettings;
      useInkStore.setState({ themeSettings: { ...current, mode: 'dark' } });
    });
    pointer(canvas, 'pointermove', [70, 130]);
    frame(80);
    expect(rootStyleCalls()).toBe(2);
    expect(strokeStyles.at(-1)).toBe('#8b83ff');
    expect(fillStyles.at(-1)).toBe('rgba(139, 131, 255, 0.18)');

    // Another frame without theme changes uses the cached values.
    pointer(canvas, 'pointermove', [75, 135]);
    frame(96);
    expect(rootStyleCalls()).toBe(2);

    // Mutating document.documentElement theme attributes invalidates via MutationObserver.
    accent = '#e11d48';
    accentSoft = 'rgba(225, 29, 72, 0.14)';
    document.documentElement.setAttribute('data-theme', 'light');
    await Promise.resolve();
    pointer(canvas, 'pointermove', [85, 145]);
    frame(112);
    expect(rootStyleCalls()).toBe(3);
    expect(strokeStyles.at(-1)).toBe('#e11d48');
    expect(fillStyles.at(-1)).toBe('rgba(225, 29, 72, 0.14)');

    // Mutating document.documentElement class also invalidates via MutationObserver.
    accent = '#059669';
    accentSoft = 'rgba(5, 150, 105, 0.14)';
    document.documentElement.classList.add('dark');
    await Promise.resolve();
    pointer(canvas, 'pointermove', [95, 155]);
    frame(128);
    expect(rootStyleCalls()).toBe(4);
    expect(strokeStyles.at(-1)).toBe('#059669');
    expect(fillStyles.at(-1)).toBe('rgba(5, 150, 105, 0.14)');

    // Mutating document.documentElement inline style also invalidates via MutationObserver.
    accent = '#d97706';
    accentSoft = 'rgba(217, 119, 6, 0.14)';
    document.documentElement.style.setProperty('--accent', accent);
    await Promise.resolve();
    pointer(canvas, 'pointermove', [105, 165]);
    frame(144);
    expect(rootStyleCalls()).toBe(5);
    expect(strokeStyles.at(-1)).toBe('#d97706');
    expect(fillStyles.at(-1)).toBe('rgba(217, 119, 6, 0.14)');

    pointer(canvas, 'pointerup', [105, 165]);
  });
});
