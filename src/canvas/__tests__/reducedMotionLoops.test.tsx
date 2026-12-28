// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { strokeFadeOpacity, WorkspaceSyncContext, WorkspaceSyncStateMachine, type WorkspaceSyncUiState } from '../../sync/workspaceSyncUiState';
import type { Stroke } from '../../types/ink';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { strokeBounds } from '../geometry';
import { InkCanvas } from '../InkCanvas';

const targetId = 'board:reduced-motion-loops';

function stubReducedMotion(matches: boolean) {
  const mql = {
    matches,
    media: '(prefers-reduced-motion: reduce)',
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  } as unknown as MediaQueryList;
  vi.stubGlobal('matchMedia', vi.fn(() => mql));
}

function makeMaskStroke(id: string): Stroke {
  const points = [
    { x: 100, y: 100, pressure: 0.7, tiltX: 0, tiltY: 0, timestamp: 1 },
    { x: 220, y: 180, pressure: 0.7, tiltX: 0, tiltY: 0, timestamp: 2 },
  ];
  const brush = { id: 'gel', name: 'gel', kind: 'gel' as const, color: '#111111', size: 10, opacity: 1, smoothing: 0.4 };
  return {
    id,
    targetId,
    layerId: 'layer-default',
    brush,
    points,
    bbox: { minX: 100, minY: 100, maxX: 220, maxY: 180 },
    pointerType: 'pen',
    cluster_id: null,
    dirty: true,
    createdAt: 1,
    updatedAt: 1,
    shape: {
      kind: 'rect',
      x1: 100,
      y1: 100,
      x2: 220,
      y2: 180,
      fillMode: 'fill',
      strokeColor: '#111111',
      fillColor: '#111111',
      strokeWidth: 2,
      opacity: 1,
      maskReveal: true,
      revealed: false,
    },
  };
}

function makeNormalStroke(id: string): Stroke {
  const points = [
    { x: 20, y: 20, pressure: 0.7, tiltX: 0, tiltY: 0, timestamp: 1 },
    { x: 80, y: 60, pressure: 0.7, tiltX: 0, tiltY: 0, timestamp: 2 },
  ];
  const brush = { id: 'gel', name: 'gel', kind: 'gel' as const, color: '#111111', size: 6, opacity: 1, smoothing: 0.4 };
  return {
    id,
    targetId,
    layerId: 'layer-default',
    brush,
    points,
    bbox: strokeBounds({ brush, points }),
    pointerType: 'pen',
    cluster_id: null,
    dirty: true,
    createdAt: 1,
    updatedAt: 1,
  };
}

function mock2dContext(canvas: HTMLCanvasElement) {
  return {
    canvas,
    beginPath: vi.fn(),
    clearRect: vi.fn(),
    clip: vi.fn(),
    drawImage: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    lineTo: vi.fn(),
    moveTo: vi.fn(),
    rect: vi.fn(),
    resetTransform: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
    setLineDash: vi.fn(),
    setTransform: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    transform: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    arc: vi.fn(),
    closePath: vi.fn(),
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
  };
}

describe('InkCanvas reduced-motion rAF loop guards', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    host?.remove();
    host = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('strokeFadeOpacity returns 1 immediately when prefers-reduced-motion: reduce matches', () => {
    stubReducedMotion(true);
    expect(strokeFadeOpacity(100, 100)).toBe(1);
    expect(strokeFadeOpacity(100, 150)).toBe(1);

    stubReducedMotion(false);
    expect(strokeFadeOpacity(100, 100)).toBe(0);
    expect(strokeFadeOpacity(100, 300)).toBeCloseTo(0.875);
  });

  it('skips strokeFadeOpacity and animateMaskPeeks rAF loops when prefers-reduced-motion: reduce matches', async () => {
    stubReducedMotion(true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      closePath() {}
      rect() {}
      addPath() {}
    });

    const rafSpy = vi.fn(() => 42);
    const cancelRafSpy = vi.fn();
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return mock2dContext(this) as unknown as CanvasRenderingContext2D;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));

    const maskStroke = makeMaskStroke('mask-1');
    const normalStroke = makeNormalStroke('stroke-1');
    const board = newDocument('board', 'Reduced Motion Test', 'reduced-motion-loops');
    const initial = useInkStore.getInitialState();
    useInkStore.setState({
      ...initial,
      documents: [board],
      activeTabId: board.id,
      activeTool: 'gel',
      activeBrushPreset: initial.brushSlots.find(({ kind }) => kind === 'gel')!,
      strokesByTarget: { [targetId]: [normalStroke, maskStroke] },
      magneticSnapEnabled: false,
      stylusSettings: { ...initial.stylusSettings, holdToSnapEnabled: false },
    }, true);

    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);

    const fadeState: WorkspaceSyncUiState = {
      phase: 'FADE_IN_NEW',
      newStrokeIds: new Set(['stroke-1']),
      startedAt: performance.now(),
    };

    const machine = new WorkspaceSyncStateMachine(() => new Set(['stroke-1']));

    await act(async () => {
      root!.render(
        <WorkspaceSyncContext.Provider value={{ machine, state: fadeState }}>
          <CanvasInteractionProvider onOpenPdf={vi.fn()}>
            <InkCanvas targetId={targetId} zoom={1} />
          </CanvasInteractionProvider>
        </WorkspaceSyncContext.Provider>,
      );
    });

    // Neither the fade-in effect nor mount should schedule a strokeFadeOpacity rAF loop
    const rafCountAfterFade = rafSpy.mock.calls.length;
    expect(rafCountAfterFade).toBe(0);

    // Hover over the mask stroke to trigger animateMaskPeeks
    const canvasRoot = host.querySelector('.ink-canvas')!;
    await act(async () => {
      canvasRoot.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 150, clientY: 140 }));
    });
    expect(rafSpy.mock.calls.length).toBe(rafCountAfterFade);

    // Move off the mask stroke to trigger resetMaskHover -> animateMaskPeeks
    await act(async () => {
      canvasRoot.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 5, clientY: 5 }));
    });
    expect(rafSpy.mock.calls.length).toBe(rafCountAfterFade);
  });
});
