// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStrokeOutline } from '../../engine/pressure';
import { createDefaultLayers } from '../../store/layers';
import { newDocument } from '../../store/library';
import { sanitizeBrushPreset, useInkStore } from '../../store/useInkStore';
import type { InkSelection, InkTool } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';

const docId = 'highlighter-regression';
const targetId = `board:${docId}` as const;
const noop = () => undefined;

function pointerEvent(type: string, x: number, y: number, pointerId = 1): PointerEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1 });
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: 'pen' },
    isPrimary: { value: true },
    pressure: { value: type === 'pointerup' ? 0 : 0.5 },
    tiltX: { value: 0 },
    tiltY: { value: 0 },
  });
  return event as unknown as PointerEvent;
}

describe('highlighter drawing, brush sanitization, and locked/hidden layer recovery', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let selection: () => InkSelection;

  beforeEach(() => {
    const board = { ...newDocument('board', 'Highlighter Test', docId), layers: createDefaultLayers() };
    useInkStore.setState({
      ...useInkStore.getInitialState(),
      documents: [board],
      activeTabId: board.id,
      hydrated: true,
    }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Canvas() {
    const { getSelection, setActiveTarget } = useCanvasInteraction();
    useEffect(() => {
      setActiveTarget(targetId);
      selection = () => getSelection(targetId)!;
    }, [getSelection, setActiveTarget]);
    return <InkCanvas targetId={targetId} zoom={1} />;
  }

  async function mountCanvas(tool: InkTool) {
    useInkStore.getState().setActiveTool(tool);
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}><Canvas /></CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, {
      setPointerCapture: noop,
      hasPointerCapture: () => true,
      releasePointerCapture: noop,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400, x: 0, y: 0, toJSON: () => ({}) }),
    });
    return canvas;
  }

  async function drawStroke(canvas: HTMLElement, points: Array<[number, number]>, pointerId = 1) {
    await act(async () => {
      canvas.dispatchEvent(pointerEvent('pointerdown', points[0][0], points[0][1], pointerId));
      for (const [x, y] of points.slice(1)) {
        canvas.dispatchEvent(pointerEvent('pointermove', x, y, pointerId));
      }
      canvas.dispatchEvent(pointerEvent('pointerup', points[points.length - 1][0], points[points.length - 1][1], pointerId));
    });
  }

  it('draws a highlighter stroke with valid outline & bounds and selects it with lasso', async () => {
    const canvas = await mountCanvas('highlighter');
    await drawStroke(canvas, [[40, 80], [90, 80], [160, 80]]);

    const strokes = useInkStore.getState().strokesByTarget[targetId] ?? [];
    expect(strokes).toHaveLength(1);
    const stroke = strokes[0];
    expect(stroke.brush.kind).toBe('highlighter');
    expect(stroke.brush.opacity).toBeGreaterThan(0);
    expect(stroke.brush.size).toBeGreaterThan(0);
    expect(stroke.layerId).toBe('tool:highlighter');
    expect(Number.isFinite(stroke.bbox.minX) && Number.isFinite(stroke.bbox.maxX)).toBe(true);
    expect(stroke.bbox.maxX - stroke.bbox.minX).toBeGreaterThan(50);

    const outline = buildStrokeOutline(stroke.points, stroke.brush, 1, { pointerType: 'pen', isFinal: true });
    expect(outline.length).toBeGreaterThan(4);
    expect(outline.flat().every(Number.isFinite)).toBe(true);

    // Switch to lasso and circle around the highlighter stroke
    await act(() => useInkStore.getState().setActiveTool('select-lasso'));
    await drawStroke(canvas, [[20, 40], [190, 40], [190, 120], [20, 120], [20, 40]], 2);
    expect(selection().strokes.map((item) => item.id)).toEqual([stroke.id]);
  });

  it('auto-creates missing tool:highlighter layer and sanitizes corrupted zero opacity/size presets', async () => {
    const withoutHighlighter = createDefaultLayers().filter((layer) => layer.id !== 'tool:highlighter');
    const currentDoc = useInkStore.getState().documents[0];
    useInkStore.setState({
      documents: [{ ...currentDoc, layers: withoutHighlighter }],
      brushSlots: useInkStore.getState().brushSlots.map((slot) => slot.kind === 'highlighter'
        ? { ...slot, opacity: 0, size: 0 } : slot),
    });
    const sanitized = sanitizeBrushPreset({
      id: 'highlighter', name: 'Highlighter', kind: 'highlighter', color: '#F5D547', size: 0, opacity: 0, smoothing: 0.2,
    });
    expect(sanitized.size).toBeGreaterThan(0);
    expect(sanitized.opacity).toBeGreaterThan(0);

    const canvas = await mountCanvas('highlighter');
    await drawStroke(canvas, [[30, 60], [110, 60]]);

    const strokes = useInkStore.getState().strokesByTarget[targetId] ?? [];
    expect(strokes).toHaveLength(1);
    expect(strokes[0].layerId).toBe('tool:highlighter');
    expect(strokes[0].brush.opacity).toBeGreaterThan(0);
    expect(strokes[0].brush.size).toBeGreaterThan(0);
    const createdLayer = useInkStore.getState().documents[0].layers?.find((layer) => layer.id === 'tool:highlighter');
    expect(createdLayer).toMatchObject({ id: 'tool:highlighter', visible: true, locked: false });
  });

  it('surfaces an actionable recovery banner when tool:highlighter is hidden and locked, and restores drawing in one click', async () => {
    const hiddenLockedLayers = createDefaultLayers().map((layer) => layer.id === 'tool:highlighter'
      ? { ...layer, visible: false, locked: true } : layer);
    const currentDoc = useInkStore.getState().documents[0];
    useInkStore.setState({ documents: [{ ...currentDoc, layers: hiddenLockedLayers }] });

    const canvas = await mountCanvas('highlighter');
    await drawStroke(canvas, [[40, 80], [140, 80]]);
    expect(useInkStore.getState().strokesByTarget[targetId] ?? []).toHaveLength(0);

    const notice = mount.querySelector<HTMLElement>('[data-layer-block-notice="true"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('荧光笔');
    expect(notice!.textContent).toContain('已隐藏并锁定');

    const restoreBtn = mount.querySelector<HTMLButtonElement>('[data-layer-restore-btn="true"]');
    expect(restoreBtn).not.toBeNull();
    expect(restoreBtn!.textContent).toBe('显示并解锁');

    await act(() => restoreBtn!.click());
    expect(mount.querySelector('[data-layer-block-notice="true"]')).toBeNull();
    const restoredLayer = useInkStore.getState().documents[0].layers?.find((layer) => layer.id === 'tool:highlighter');
    expect(restoredLayer).toMatchObject({ visible: true, locked: false });

    await drawStroke(canvas, [[40, 80], [140, 80]], 2);
    expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(1);
  });
});
