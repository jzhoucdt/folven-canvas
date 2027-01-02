// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useInkStore } from '../../store/useInkStore';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly pressure: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly isPrimary: boolean;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? 'pen';
    this.pressure = init.pressure ?? 0.5;
    this.tiltX = init.tiltX ?? 0;
    this.tiltY = init.tiltY ?? 0;
    this.isPrimary = init.isPrimary ?? true;
  }

  getCoalescedEvents(): PointerEvent[] { return []; }
  getPredictedEvents(): PointerEvent[] { return []; }
}

const targetId = 'pdf-page:doc-p84:84';

function stub2dContext() {
  const ctx = {
    canvas: null as unknown as HTMLCanvasElement,
    save: vi.fn(), restore: vi.fn(), clearRect: vi.fn(), resetTransform: vi.fn(), setTransform: vi.fn(),
    scale: vi.fn(), translate: vi.fn(), rotate: vi.fn(), beginPath: vi.fn(), closePath: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), quadraticCurveTo: vi.fn(), bezierCurveTo: vi.fn(),
    arc: vi.fn(), rect: vi.fn(), clip: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
    fillRect: vi.fn(), strokeRect: vi.fn(), drawImage: vi.fn(), setLineDash: vi.fn(),
    measureText: vi.fn(() => ({ width: 0 })),
  };
  return vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    ctx.canvas = this;
    return ctx as unknown as CanvasRenderingContext2D;
  });
}

describe('InkCanvas stale-pointer self-healing', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let previousState: ReturnType<typeof useInkStore.getState>;
  let restoreContext: ReturnType<typeof stub2dContext>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    restoreContext = stub2dContext();
    previousState = useInkStore.getState();
    useInkStore.setState({
      activeTool: 'gel',
      strokesByTarget: { [targetId]: [] },
    });
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    restoreContext.mockRestore();
    useInkStore.setState(previousState, true);
    vi.unstubAllGlobals();
  });

  function renderCanvas() {
    act(() => {
      root.render(
        <CanvasInteractionProvider onOpenPdf={() => {}}>
          <InkCanvas targetId={targetId} finite zoom={1} />
        </CanvasInteractionProvider>,
      );
    });
    const canvas = mount.querySelector('.ink-canvas') as HTMLDivElement;
    expect(canvas).toBeTruthy();
    const captured = new Set<number>();
    Object.assign(canvas, {
      setPointerCapture: (id: number) => { captured.add(id); },
      releasePointerCapture: (id: number) => { captured.delete(id); },
      hasPointerCapture: (id: number) => captured.has(id),
      getBoundingClientRect: () => ({
        left: 0, top: 0, right: 600, bottom: 800, width: 600, height: 800, x: 0, y: 0, toJSON() {},
      }),
    });
    return { canvas, captured };
  }

  it('recovers when a pen pointerup is lost and a new pen pointerId starts a stroke', () => {
    const { canvas } = renderCanvas();

    // First pen stroke loses its pointerup / lostpointercapture
    act(() => {
      canvas.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 10,
        button: 0, buttons: 1, pressure: 0.5, clientX: 40, clientY: 40,
      }));
      canvas.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 10,
        buttons: 1, pressure: 0.5, clientX: 90, clientY: 60,
      }));
    });
    expect(useInkStore.getState().strokesByTarget[targetId] ?? []).toHaveLength(0);

    // Windows Ink assigns a new incrementing pointerId (11) on the next pen touch
    act(() => {
      canvas.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 11,
        button: 0, buttons: 1, pressure: 0.5, clientX: 120, clientY: 120,
      }));
      canvas.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 11,
        buttons: 1, pressure: 0.5, clientX: 180, clientY: 150,
      }));
      canvas.dispatchEvent(new TestPointerEvent('pointerup', {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 11,
        button: 0, buttons: 0, pressure: 0, clientX: 180, clientY: 150,
      }));
    });

    // Both the orphaned first stroke and the new stroke committed cleanly
    expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(2);

    // Pointer leave after recovery hides any visible nib
    act(() => {
      canvas.dispatchEvent(new TestPointerEvent('pointerout', {
        bubbles: true, pointerType: 'pen', pointerId: 11, buttons: 0, clientX: 180, clientY: 150,
      }));
    });
    const nib = canvas.querySelector('.ink-nib') as HTMLElement;
    expect(nib.style.visibility).toBe('hidden');
  });

  it('recovers when mouse pointermove arrives with buttons === 0 after missed pointerup', () => {
    const { canvas } = renderCanvas();

    act(() => {
      canvas.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1,
        button: 0, buttons: 1, pressure: 0.5, clientX: 50, clientY: 50,
      }));
      canvas.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1,
        buttons: 1, pressure: 0.5, clientX: 100, clientY: 80,
      }));
      // Button physically released without firing pointerup
      canvas.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1,
        buttons: 0, pressure: 0, clientX: 110, clientY: 85,
      }));
    });

    expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(1);
  });

  it('finalizes an active draw gesture and hides nib on window blur', () => {
    const { canvas, captured } = renderCanvas();

    act(() => {
      canvas.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 21,
        button: 0, buttons: 1, pressure: 0.5, clientX: 30, clientY: 30,
      }));
      canvas.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 21,
        buttons: 1, pressure: 0.5, clientX: 70, clientY: 55,
      }));
    });
    expect(captured.has(21)).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    expect(captured.has(21)).toBe(false);
    expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(1);
    const nib = canvas.querySelector('.ink-nib') as HTMLElement;
    expect(nib.style.visibility).toBe('hidden');
  });
});
