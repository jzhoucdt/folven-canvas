// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { PaperConfig, Stroke } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { strokeBounds } from '../geometry';
import { cachedPreparedGeometry, cachedPreparedGeometryVariantCount, InkCanvas } from '../InkCanvas';
import * as paperRenderer from '../paperRenderer';
import * as strokeRenderer from '../strokeRenderer';
import { getTileCacheStats } from '../tileCache';

const targetId = 'board:offscreen-memory';

function makeStroke(id: string, x = 80, y = 90): Stroke {
  const points = [
    { x, y, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp: 1 },
    { x: x + 120, y: y + 40, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp: 2 },
  ];
  const brush = { id: 'gel', name: 'Gel', kind: 'gel' as const, color: '#17243a', size: 6, opacity: 1, smoothing: 0.4 };
  return {
    id, targetId, layerId: 'main', brush, points, bbox: strokeBounds({ brush, points }),
    pointerType: 'pen', cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
}

function mockContext(canvas: HTMLCanvasElement | TestBitmap) {
  return {
    canvas, beginPath: vi.fn(), clearRect: vi.fn(), clip: vi.fn(), drawImage: vi.fn(), fill: vi.fn(),
    fillRect: vi.fn(), lineTo: vi.fn(), moveTo: vi.fn(), rect: vi.fn(), resetTransform: vi.fn(),
    restore: vi.fn(), save: vi.fn(), setLineDash: vi.fn(), setTransform: vi.fn(), stroke: vi.fn(),
    strokeStyle: '', fillStyle: '', lineWidth: 1,
  };
}

class TestBitmap {
  private readonly context = mockContext(this);

  constructor(public width: number, public height: number) {}

  getContext() { return this.context; }
}

const defaultPaper: PaperConfig = { pattern: 'grid', tone: 'white', spacing: 28, opacity: 1 };

function setupDomEnv(width = 1200, height = 700, dpr = 1) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('OffscreenCanvas', TestBitmap);
  vi.stubGlobal('Path2D', class {
    moveTo() {}
    lineTo() {}
    quadraticCurveTo() {}
    closePath() {}
  });
  Object.defineProperty(window, 'devicePixelRatio', { value: dpr, configurable: true });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  const contexts = new Map<HTMLCanvasElement, ReturnType<typeof mockContext>>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    if (!contexts.has(this)) contexts.set(this, mockContext(this));
    return contexts.get(this) as unknown as CanvasRenderingContext2D;
  } as unknown as HTMLCanvasElement['getContext']);
  return contexts;
}

function ActivateTarget() {
  const { setActiveTarget } = useCanvasInteraction();
  useLayoutEffect(() => setActiveTarget(targetId), [setActiveTarget]);
  return null;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('InkCanvas offscreen and unmount memory release', () => {
  it('waits for a nonzero viewport before mounting notes, clip cards and images', () => {
    const previous = useInkStore.getState();
    const board = newDocument('board', 'Viewport culling', 'offscreen-memory');
    const position = { targetId, x: 40, y: 40, width: 80, height: 80, createdAt: 1 } as const;
    const asset = { ...position, imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=' };
    useInkStore.setState({
      ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      notesByTarget: { [targetId]: [{ ...position, id: 'note', content: 'viewport note', collapsed: false, updatedAt: 1 }] },
      clipsByTarget: { [targetId]: [{ ...asset, id: 'clip', sourceDocId: 'pdf', sourcePage: 1,
        sourceRect: { minX: 0, minY: 0, maxX: 80, maxY: 80 } }] },
      imagesByTarget: { [targetId]: [{ ...asset, id: 'image', x: 160 }] },
    });
    setupDomEnv(0, 0);
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    try {
      act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => {}}>
        <InkCanvas targetId={targetId} initialOrigin={{ x: 0, y: 0 }} zoom={1} />
      </CanvasInteractionProvider>));
      expect(mount.querySelector('.ink-note')).toBeNull();
      expect(mount.querySelectorAll('.ink-object-world img')).toHaveLength(0);
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
      act(() => window.dispatchEvent(new Event('resize')));
      expect(mount.querySelector('.ink-note')).not.toBeNull();
      expect(mount.querySelectorAll('.ink-object-world img')).toHaveLength(2);
    } finally {
      act(() => root.unmount());
      useInkStore.setState(previous, true);
    }
  });

  it('reuses bucketed low-zoom geometry and keeps at most two variants per stroke', () => {
    const stroke = makeStroke('stroke-geometry-cache');
    const first = cachedPreparedGeometry(stroke, 0.31, false);
    expect(cachedPreparedGeometry(stroke, 0.29, false)).toBe(first);
    expect(cachedPreparedGeometryVariantCount(stroke)).toBe(1);

    for (const zoom of [0.21, 0.18, 0.11, 0.08, 0.07, 0.04]) {
      cachedPreparedGeometry(stroke, zoom, false);
      expect(cachedPreparedGeometryVariantCount(stroke)).toBeLessThanOrEqual(2);
    }
  });

  it('shrinks offscreen DOM canvases to 0x0, releases cached tile bitmaps, and repaints cleanly on return', () => {
    const board = newDocument('board', 'Offscreen memory', 'offscreen-memory');
    const ink = makeStroke('stroke-1');
    const initial = useInkStore.getInitialState();
    useInkStore.setState({
      ...initial,
      documents: [board],
      activeTabId: board.id,
      activeTool: 'gel',
      strokesByTarget: { [targetId]: [ink] },
      selectionByTarget: { [targetId]: [] },
    }, true);

    setupDomEnv(1200, 700, 1);
    const drawStrokeSpy = vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(() => {});
    const renderPaperSpy = vi.spyOn(paperRenderer, 'renderPaper').mockImplementation(() => {});

    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    const renderCanvas = (offscreen: boolean) => {
      act(() => root.render(
        <CanvasInteractionProvider onOpenPdf={() => {}}>
          <ActivateTarget />
          <InkCanvas targetId={targetId} paper={defaultPaper} zoom={1} initialOrigin={{ x: 0, y: 0 }} offscreen={offscreen} />
        </CanvasInteractionProvider>,
      ));
    };

    try {
      renderCanvas(false);
      const canvases = [...mount.querySelectorAll('canvas')];
      const staticCount = mount.querySelectorAll('.ink-static-canvas:not(.ink-selected-strokes)').length;
      expect(staticCount).toBeGreaterThanOrEqual(1);
      expect(canvases.length).toBe(staticCount + 3); // paper, static(s), live, active
      for (const canvas of canvases) {
        const idleOverlay = canvas.classList.contains('ink-live-canvas') || canvas.classList.contains('ink-active-canvas');
        expect(canvas.width).toBe(idleOverlay ? 1 : 1200);
        expect(canvas.height).toBe(idleOverlay ? 1 : 700);
      }
      expect(getTileCacheStats().bytes).toBeGreaterThan(0);

      // Move offscreen: DOM canvases shrink to 0x0 and tile bitmaps are released immediately.
      renderCanvas(true);
      for (const canvas of [...mount.querySelectorAll('canvas')]) {
        expect(canvas.width).toBe(0);
        expect(canvas.height).toBe(0);
      }
      expect(getTileCacheStats().bytes).toBe(0);
      expect(getTileCacheStats().entries).toBe(0);

      // Return to visible: dimensions restore and strokes + paper repaint cleanly.
      drawStrokeSpy.mockClear();
      renderPaperSpy.mockClear();
      renderCanvas(false);
      for (const canvas of [...mount.querySelectorAll('canvas')]) {
        const idleOverlay = canvas.classList.contains('ink-live-canvas') || canvas.classList.contains('ink-active-canvas');
        expect(canvas.width).toBe(idleOverlay ? 1 : 1200);
        expect(canvas.height).toBe(idleOverlay ? 1 : 700);
      }
      expect(getTileCacheStats().bytes).toBeGreaterThan(0);
      expect(renderPaperSpy).toHaveBeenCalled();
      expect(drawStrokeSpy.mock.calls.some(([, s]) => s.id === ink.id)).toBe(true);
      const surface = mount.querySelector<HTMLElement>('.ink-canvas')!;
      act(() => surface.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, pointerType: 'pen', pointerId: 1, clientX: 40, clientY: 50, pressure: 0.6, buttons: 1,
      })));
      expect(mount.querySelector<HTMLCanvasElement>('.ink-live-canvas')?.width).toBe(1200);
      expect(mount.querySelector<HTMLCanvasElement>('.ink-active-canvas')?.width).toBe(1200);
    } finally {
      act(() => root.unmount());
    }
  });

  it('zeroes width and height of paper, static, live, active, and selection canvases on unmount', () => {
    const board = newDocument('board', 'Unmount cleanup', 'offscreen-memory');
    const ink = makeStroke('stroke-unmount');
    const initial = useInkStore.getInitialState();
    useInkStore.setState({
      ...initial,
      documents: [board],
      activeTabId: board.id,
      activeTool: 'select-lasso',
      strokesByTarget: { [targetId]: [ink] },
      selectionByTarget: { [targetId]: [ink.id] },
    }, true);

    setupDomEnv(1000, 600, 1);
    vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(() => {});
    vi.spyOn(paperRenderer, 'renderPaper').mockImplementation(() => {});

    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={() => {}}>
        <ActivateTarget />
        <InkCanvas targetId={targetId} paper={defaultPaper} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));

    const paperEl = mount.querySelector<HTMLCanvasElement>('.ink-paper-canvas')!;
    const staticEl = mount.querySelector<HTMLCanvasElement>('.ink-static-canvas:not(.ink-selected-strokes)')!;
    const liveEl = mount.querySelector<HTMLCanvasElement>('.ink-live-canvas')!;
    const activeEl = mount.querySelector<HTMLCanvasElement>('.ink-active-canvas')!;
    const selectionEl = mount.querySelector<HTMLCanvasElement>('.ink-selected-strokes')!;
    const allCanvases = [paperEl, staticEl, liveEl, activeEl, selectionEl];

    for (const canvas of allCanvases) {
      expect(canvas).toBeTruthy();
      const idleOverlay = canvas === liveEl || canvas === activeEl;
      expect(canvas.width).toBe(idleOverlay ? 1 : 1000);
      expect(canvas.height).toBe(idleOverlay ? 1 : 600);
    }

    act(() => root.unmount());

    for (const canvas of allCanvases) {
      expect(canvas.width).toBe(0);
      expect(canvas.height).toBe(0);
    }
    expect(getTileCacheStats().bytes).toBe(0);
  });

  it('includes selectionCanvas in canvasCount for aggregate DPR budgeting when hasSelection is true', () => {
    const board = newDocument('board', 'Selection DPR budget', 'offscreen-memory');
    const ink = makeStroke('stroke-dpr');
    const initial = useInkStore.getInitialState();
    useInkStore.setState({
      ...initial,
      documents: [board],
      activeTabId: board.id,
      activeTool: 'select-lasso',
      strokesByTarget: { [targetId]: [ink] },
      selectionByTarget: { [targetId]: [] },
    }, true);

    // The static canvas dimensions verify that selection participates in the 64M aggregate budget.
    setupDomEnv(2000, 1000, 3);
    vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(() => {});
    vi.spyOn(paperRenderer, 'renderPaper').mockImplementation(() => {});

    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    try {
      act(() => root.render(
        <CanvasInteractionProvider onOpenPdf={() => {}}>
          <ActivateTarget />
          <InkCanvas targetId={targetId} paper={defaultPaper} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
        </CanvasInteractionProvider>,
      ));

      const staticCanvases = mount.querySelectorAll<HTMLCanvasElement>('.ink-static-canvas:not(.ink-selected-strokes)');
      const staticCanvas = staticCanvases[0]!;
      const baseCanvasCount = staticCanvases.length + 1 + 1; // static ink, one scratch buffer, paper
      const expectedWidth = (count: number) => Math.round(2000 * Math.min(3,
        Math.sqrt(16_000_000 / 2_000_000), Math.sqrt(64_000_000 / (2_000_000 * count))));
      const expectedWithoutSelection = expectedWidth(baseCanvasCount);
      expect(staticCanvas.width).toBe(expectedWithoutSelection);

      act(() => {
        useInkStore.setState({ selectionByTarget: { [targetId]: [ink.id] } });
      });

      const selectionCanvas = mount.querySelector<HTMLCanvasElement>('.ink-selected-strokes')!;
      expect(selectionCanvas).toBeTruthy();
      const expectedWithSelection = expectedWidth(baseCanvasCount + 1);
      expect(expectedWithSelection).toBeLessThan(expectedWithoutSelection);
      expect(staticCanvas.width).toBe(expectedWithSelection);
      expect(selectionCanvas.width).toBe(expectedWithSelection);
    } finally {
      act(() => root.unmount());
    }
  });
});
