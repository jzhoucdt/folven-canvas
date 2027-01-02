// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerChunkStoreEngine, waitForChunkTarget } from '../../boardStore/chunkClientBridge';
import { ChunkStoreEngine } from '../../boardStore/chunkStoreEngine';
import { setChunkedBoardEngineEnabledForTests } from '../../boardStore/featureFlags';
import { shapeStrokePoints } from '../../engine/shapeStroke';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasImage, InkTool, MarkdownNote, Stroke } from '../../types/ink';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { pointInPolygon, strokeBounds } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import { applyModifierSelection } from '../selection';

const targetId = 'board:modifier-selection';
const board = newDocument('board', 'Modifier selection', 'modifier-selection');
const noop = () => undefined;
const stroke: Stroke = {
  id: 'first', targetId, layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
  bbox: { minX: 9, minY: 14, maxX: 21, maxY: 16 },
  points: [10, 20].map((x) => ({ x, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: x })),
};
const shape: Stroke = {
  ...stroke, id: 'shape', shape: { kind: 'rect', x1: 40, y1: 10, x2: 60, y2: 30, fillMode: 'fill',
    strokeColor: '#202124', fillColor: '#202124', strokeWidth: 2, opacity: 1 },
};
shape.points = shapeStrokePoints(shape.shape!, 0);
shape.bbox = strokeBounds(shape);
const image: CanvasImage = {
  id: 'image', targetId, x: 80, y: 10, width: 20, height: 20, createdAt: 0,
  imageDataUrl: 'data:image/png;base64,aW5r',
};
const note: MarkdownNote = {
  id: 'note', targetId, x: 115, y: 10, width: 25, height: 20, content: 'Note',
  collapsed: false, createdAt: 0, updatedAt: 0,
};
type Modifier = 'shiftKey' | 'ctrlKey' | 'metaKey';

describe('lasso evenodd preview and modifier selection', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame: number;
  let fill: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      strokesByTarget: { [targetId]: [stroke, shape] }, imagesByTarget: { [targetId]: [image] },
      notesByTarget: { [targetId]: [note] } }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    frames = new Map();
    nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    fill = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.classList.contains('ink-active-canvas') ? {
        canvas: this, resetTransform: noop, clearRect: noop, setTransform: noop, save: noop, restore: noop,
        beginPath: noop, moveTo: noop, lineTo: noop, arc: noop, fill, stroke: noop,
        setLineDash: noop, closePath: noop, globalAlpha: 1,
      } as unknown as CanvasRenderingContext2D : null;
    } as unknown as HTMLCanvasElement['getContext']);
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(tool: InkTool = 'select-lasso', finite = false) {
    useInkStore.setState({ activeTool: tool });
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} finite={finite}
        finiteSize={finite ? { width: 200, height: 200 } : undefined} />
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  function pointer(target: EventTarget, type: string, x: number, y: number, modifier?: Modifier) {
    target.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y,
      button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
      ...(modifier ? { [modifier]: true } : {}) }));
  }

  function click(canvas: HTMLElement, x: number, y: number, modifier?: Modifier, interior = false) {
    act(() => {
      const target = interior ? mount.querySelector('.ink-selection-interior')! : canvas;
      Object.assign(target, { setPointerCapture: noop });
      pointer(target, 'pointerdown', x, y, modifier);
      pointer(canvas, 'pointerup', x, y, modifier);
    });
  }

  function flushFrames() {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(16);
  }

  const selected = () => useInkStore.getState().selectionByTarget[targetId] ?? [];

  it('paints a registered chunk tile and changes DOM layer opacity without querying its draw list again', async () => {
    const layerId = 'tool:highlighter';
    const marker: Stroke = { ...stroke, id: 'chunk-marker', layerId, brush: { ...stroke.brush, kind: 'highlighter' } };
    const engine = new ChunkStoreEngine({ targetId });
    await engine.createStroke(marker);
    const drawList = vi.spyOn(engine, 'queryTileDrawList');
    const drawTile = vi.fn();
    const rasterStroke = vi.fn();
    vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} quadraticCurveTo() {} closePath() {} });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
      return {
        canvas: this, resetTransform: noop, clearRect: noop, setTransform: noop, save: noop, restore: noop,
        beginPath: noop, rect: noop, clip: noop, moveTo: noop, lineTo: noop, arc: noop, closePath: noop,
        fill: rasterStroke, stroke: rasterStroke, fillRect: noop, setLineDash: noop,
        drawImage: this.classList.contains('ink-static-canvas') ? drawTile : noop,
      } as unknown as CanvasRenderingContext2D;
    } as unknown as HTMLCanvasElement['getContext']);
    setChunkedBoardEngineEnabledForTests(true);
    const unregister = registerChunkStoreEngine(engine);
    try {
      await render('gel', true);
      await act(async () => { flushFrames(); });
      expect(drawList).toHaveBeenCalledWith(expect.objectContaining({ maxX: 2048, maxY: 2048 }), [layerId]);
      expect(rasterStroke).toHaveBeenCalled();
      expect(drawTile).toHaveBeenCalled();
      const markerCanvas = mount.querySelector<HTMLCanvasElement>(`.ink-static-canvas[data-layer-id="${layerId}"]`)!;
      expect(markerCanvas.style.opacity).toBe('1');
      expect(markerCanvas.style.mixBlendMode).toBe('multiply');
      drawList.mockClear();
      rasterStroke.mockClear();

      await act(async () => useInkStore.getState().setLayerOpacity(layerId, 0.35));
      await act(async () => { flushFrames(); });
      expect(markerCanvas.style.opacity).toBe('0.35');
      expect(drawList).not.toHaveBeenCalled();
      expect(rasterStroke).not.toHaveBeenCalled();
    } finally {
      await act(async () => { unregister(); });
      setChunkedBoardEngineEnabledForTests(undefined);
    }
  });

  it('selects registered chunk ink through the mounted lasso and moves the selected rows', async () => {
    setChunkedBoardEngineEnabledForTests(true);
    const engine = new ChunkStoreEngine({ targetId });
    const unregister = registerChunkStoreEngine(engine);
    try {
      await engine.createStroke({ ...stroke, id: 'chunk-only', layerId: 'tool:gel' });
      engine.evictAllResident();
      const canvas = await render('select-lasso', true);
      await act(async () => {
        pointer(canvas, 'pointerdown', 5, 5);
        pointer(canvas, 'pointermove', 25, 5);
        pointer(canvas, 'pointermove', 25, 25);
        pointer(canvas, 'pointermove', 5, 25);
        pointer(canvas, 'pointerup', 5, 5);
        await waitForChunkTarget(targetId);
      });
      expect(selected()).toEqual(['chunk-only']);
      const interior = mount.querySelector<HTMLElement>('.ink-selection-interior')!;
      expect(interior).toBeTruthy();
      Object.assign(interior, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
      await act(async () => {
        pointer(interior, 'pointerdown', 15, 15);
        pointer(canvas, 'pointermove', 45, 15);
        pointer(canvas, 'pointerup', 45, 15);
        await waitForChunkTarget(targetId);
      });
      expect(engine.getStroke('chunk-only')?.points[0].x).toBe(40);
      expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke, shape]);
    } finally {
      await act(async () => { unregister(); });
      setChunkedBoardEngineEnabledForTests(undefined);
    }
  });

  it('fills the mounted lasso overlay with the evenodd rule', async () => {
    const canvas = await render();
    act(() => {
      pointer(canvas, 'pointerdown', 0, 0);
      pointer(canvas, 'pointermove', 70, 0);
      pointer(canvas, 'pointermove', 70, 60);
      pointer(canvas, 'pointermove', 0, 60);
      pointer(canvas, 'pointermove', 0, 0);
      pointer(canvas, 'pointermove', 20, 20);
      pointer(canvas, 'pointermove', 50, 20);
      pointer(canvas, 'pointermove', 50, 40);
      pointer(canvas, 'pointermove', 20, 40);
      pointer(canvas, 'pointermove', 20, 20);
      flushFrames();
    });
    expect(fill).toHaveBeenCalledWith('evenodd');
    act(() => pointer(canvas, 'pointerup', 20, 20));
  });

  it('uses odd-even inclusion for nested loops and self-crossings', () => {
    const nested = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0],
      [25, 25], [75, 25], [75, 75], [25, 75], [25, 25], [0, 0]].map(([x, y]) => ({ x, y }));
    expect(pointInPolygon({ x: 10, y: 50 }, nested)).toBe(true);
    expect(pointInPolygon({ x: 50, y: 50 }, nested)).toBe(false);
    const crossed = [[0, 0], [100, 100], [0, 100], [100, 0]].map(([x, y]) => ({ x, y }));
    expect(pointInPolygon({ x: 50, y: 20 }, crossed)).toBe(true);
    expect(pointInPolygon({ x: 10, y: 50 }, crossed)).toBe(false);
  });

  it.each(['shiftKey', 'ctrlKey', 'metaKey'] as const)('%s toggles strokes, shapes, notes, and objects and preserves misses', async (modifier) => {
    const canvas = await render();
    click(canvas, 15, 15);
    expect(selected()).toEqual(['first']);
    click(canvas, 50, 20, modifier);
    expect(selected()).toEqual(['first', 'shape']);
    click(canvas, 90, 20, modifier);
    click(canvas, 125, 20, modifier);
    expect(selected()).toEqual(['first', 'shape', 'image', 'note']);
    click(canvas, 170, 70, modifier);
    expect(selected()).toEqual(['first', 'shape', 'image', 'note']);
    click(canvas, 50, 20, modifier, true);
    expect(selected()).toEqual(['first', 'image', 'note']);
    click(canvas, 15, 15, modifier, true);
    expect(selected()).toEqual(['image', 'note']);
  });

  it.each(['shiftKey', 'ctrlKey', 'metaKey'] as const)('%s toggles inside and outside an existing selection with a drawing tool', async (modifier) => {
    const canvas = await render();
    click(canvas, 15, 15);
    act(() => useInkStore.setState({ activeTool: 'gel' }));
    click(canvas, 50, 20, modifier);
    expect(selected()).toEqual(['first', 'shape']);
    click(canvas, 170, 70, modifier);
    expect(selected()).toEqual(['first', 'shape']);
    click(canvas, 15, 15, modifier, true);
    expect(selected()).toEqual(['shape']);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke, shape]);
  });

  it('replaces unmodified selection and keeps helper inputs immutable', () => {
    const current = Object.freeze(['first']);
    expect(applyModifierSelection(current, 'second', true)).toEqual(['first', 'second']);
    expect(applyModifierSelection(current, 'first', true)).toEqual([]);
    expect(applyModifierSelection(current, undefined, true)).toEqual(['first']);
    expect(applyModifierSelection(current, 'second', false)).toEqual(['second']);
    expect(applyModifierSelection(current, undefined, false)).toEqual([]);
    expect(current).toEqual(['first']);
  });

  it.each(['shape', 'laser'] as const)('preserves modifier selection when the %s tool is active', async (tool) => {
    const canvas = await render();
    click(canvas, 15, 15);
    act(() => useInkStore.setState({ activeTool: tool }));
    click(canvas, 50, 20, 'ctrlKey');
    expect(selected()).toEqual(['first', 'shape']);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke, shape]);
  });
});
