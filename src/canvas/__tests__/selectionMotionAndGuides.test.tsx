// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { isTauri } from '@tauri-apps/api/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { BBox, CanvasPageFrame, InkSelection, Stroke } from '../../types/ink';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { emptySelection } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import { SelectionBox } from '../SelectionBox';

const { renderCopyPng, nativeDrag, stageNative } = vi.hoisted(() => ({
  renderCopyPng: vi.fn(),
  nativeDrag: vi.fn(),
  stageNative: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  isTauri: vi.fn(),
}));
vi.mock('../clipboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../clipboard')>()),
  renderSelectionCopyPng: renderCopyPng,
}));
vi.mock('../selectionNativeDrag', () => ({
  startSelectionNativeDrag: nativeDrag,
  stageSelectionNativeDrag: stageNative,
  beginPointerDragPreview: vi.fn().mockResolvedValue(false),
  movePointerDragPreview: vi.fn(),
  endPointerDragPreview: vi.fn().mockResolvedValue(undefined),
  dropPngIntoWebPane: vi.fn().mockResolvedValue(undefined),
  dropPngIntoAnyWebPaneAtCursor: vi.fn().mockResolvedValue(false),
  copyDragPngToClipboard: vi.fn().mockResolvedValue(undefined),
  isNativeSelectionDragActive: () => false,
}));

const targetId = 'board:selection-motion';
const board = newDocument('board', 'Selection motion', 'selection-motion');
const box: BBox = { minX: 40, minY: 60, maxX: 180, maxY: 160 };
const stroke: Stroke = {
  id: 'stroke-1',
  targetId,
  layerId: 'main',
  cluster_id: null,
  dirty: true,
  createdAt: 0,
  updatedAt: 0,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
  bbox: box,
  points: [
    { x: 50, y: 80, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 0 },
    { x: 160, y: 140, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
  ],
};

function makeSelectionBox(overrides: Partial<Parameters<typeof SelectionBox>[0]> = {}) {
  const selection: InkSelection = { ...emptySelection, strokes: [stroke] };
  return (
    <SelectionBox
      box={box}
      targetId={targetId}
      camera={{ x: 10, y: 20, zoom: 1.5 }}
      preview={{ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }}
      selection={selection}
      rotationDegrees={null}
      scalePercent={null}
      isTransforming={false}
      lockStrokeWidth
      onToggleLockStrokeWidth={() => {}}
      onFlipHorizontal={() => {}}
      onFlipVertical={() => {}}
      viewport={{ width: 800, height: 600 }}
      brushDraft={null}
      onBrushPreview={() => {}}
      onBrushChange={() => {}}
      onStart={() => {}}
      onCrop={() => {}}
      onKeepForeground={() => {}}
      onDuplicate={() => {}}
      onCopy={() => {}}
      onDelete={() => {}}
      onTransfer={() => false}
      {...overrides}
    />
  );
}

describe('SelectionBox motion, compositor handles, and snap guides', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps .ink-selection-actions mounted with .is-transforming, blocks interaction, and closes open popovers on transform start', () => {
    const onBrushPreview = vi.fn();
    act(() => root.render(makeSelectionBox({ onBrushPreview })));

    const toolbar = mount.querySelector<HTMLElement>('.ink-selection-actions')!;
    expect(toolbar).not.toBeNull();
    expect(toolbar.classList.contains('is-transforming')).toBe(false);
    expect(toolbar.getAttribute('aria-hidden')).toBeNull();

    const brushBtn = mount.querySelector<HTMLButtonElement>('button[aria-label="编辑笔迹"]')!;
    act(() => brushBtn.click());
    expect(mount.querySelector('.ink-selection-brush')).not.toBeNull();

    act(() => root.render(makeSelectionBox({ isTransforming: true, onBrushPreview })));

    expect(mount.querySelector('.ink-selection-actions')).toBe(toolbar);
    expect(toolbar.classList.contains('is-transforming')).toBe(true);
    expect(toolbar.getAttribute('aria-hidden')).toBe('true');
    expect(toolbar.hasAttribute('inert')).toBe(true);
    expect(mount.querySelector('.ink-selection-brush')).toBeNull();
    expect(onBrushPreview).toHaveBeenCalledWith(null);

    act(() => root.render(makeSelectionBox({ isTransforming: false, lifted: true, onBrushPreview })));
    expect(toolbar.classList.contains('is-transforming')).toBe(true);
    expect(toolbar.getAttribute('aria-hidden')).toBe('true');
  });

  it('positions corner handles, edge handles, rotate handle, and transform pill via translate3d without inline left/top', () => {
    act(() => root.render(makeSelectionBox({ rotationDegrees: 15 })));

    const corners = [...mount.querySelectorAll<HTMLElement>('.ink-corner-handle')];
    const edges = [...mount.querySelectorAll<HTMLElement>('.ink-edge-handle')];
    const rotate = mount.querySelector<HTMLElement>('.ink-rotate-handle')!;
    const pill = mount.querySelector<HTMLElement>('.ink-transform-pill')!;

    expect(corners).toHaveLength(4);
    expect(edges).toHaveLength(4);
    expect(rotate).not.toBeNull();
    expect(pill).not.toBeNull();

    for (const el of [...corners, ...edges, rotate]) {
      expect(el.style.left).toBe('');
      expect(el.style.top).toBe('');
      expect(el.style.transform).toMatch(/^translate3d\([-\d.]+px,\s*[-\d.]+px,\s*0(?:px)?\)\s*translate\(-50%,\s*-50%\)$/);
    }

    expect(pill.style.left).toBe('');
    expect(pill.style.top).toBe('');
    expect(pill.style.transform).toMatch(/^translate3d\([-\d.]+px,\s*[-\d.]+px,\s*0(?:px)?\)\s*translate\(-50%,\s*-100%\)$/);
  });

  it('renders active magnetic alignment guide lines projected to screen coordinates and clears them when absent', () => {
    act(() => root.render(makeSelectionBox({
      camera: { x: 10, y: 20, zoom: 2 },
      snapGuides: { vertical: [100], horizontal: [50] },
    })));

    const vLine = mount.querySelector<SVGLineElement>('.ink-snap-guide-line[data-snap-axis="vertical"]')!;
    const hLine = mount.querySelector<SVGLineElement>('.ink-snap-guide-line[data-snap-axis="horizontal"]')!;
    expect(vLine).not.toBeNull();
    expect(hLine).not.toBeNull();
    // screen(x=100, zoom=2, camera.x=10) = 210
    expect(vLine.getAttribute('x1')).toBe('210');
    expect(vLine.getAttribute('x2')).toBe('210');
    // screen(y=50, zoom=2, camera.y=20) = 120
    expect(hLine.getAttribute('y1')).toBe('120');
    expect(hLine.getAttribute('y2')).toBe('120');

    act(() => root.render(makeSelectionBox({ camera: { x: 10, y: 20, zoom: 2 }, snapGuides: undefined })));
    expect(mount.querySelectorAll('.ink-snap-guide-line')).toHaveLength(0);
  });
});

describe('InkCanvas magnetic drag snap guides and lift-ghost exit lifecycle', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.mocked(isTauri).mockReturnValue(false);
    renderCopyPng.mockReset().mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
    nativeDrag.mockReset().mockResolvedValue('dropped');
    stageNative.mockReset().mockResolvedValue({ stagedId: 'stage-1', path: '/tmp/stage-1.png' });
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function pointer(target: Element, type: string, clientX: number, clientY: number) {
    target.dispatchEvent(new PointerEvent(type, {
      pointerType: 'mouse',
      pointerId: 1,
      clientX,
      clientY,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      bubbles: true,
      cancelable: true,
    }));
  }

  it('renders active snap guide lines during page-frame drag and clears them on pointerup', async () => {
    const movingFrame: CanvasPageFrame = {
      id: 'frame-1',
      targetId,
      layerId: 'main',
      docId: 'pdf-1',
      page: 1,
      x: 20,
      y: 20,
      w: 60,
      h: 60,
      z: 1,
      createdAt: 0,
    };
    const targetFrame: CanvasPageFrame = {
      ...movingFrame,
      id: 'frame-2',
      x: 100,
      y: 120,
    };
    useInkStore.setState({
      ...useInkStore.getInitialState(),
      documents: [board],
      activeTabId: board.id,
      activeTool: 'select-rect',
      magneticSnapEnabled: true,
      pageFramesByTarget: { [targetId]: [movingFrame, targetFrame] },
    }, true);

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={() => undefined}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    canvas.setPointerCapture = () => undefined;
    canvas.hasPointerCapture = () => false;
    canvas.releasePointerCapture = () => undefined;

    // Select frame-1
    act(() => {
      pointer(canvas, 'pointerdown', 15, 15);
      pointer(canvas, 'pointermove', 85, 85);
      pointer(canvas, 'pointerup', 85, 85);
    });

    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    expect(interior).not.toBeNull();
    Object.assign(interior, { setPointerCapture: () => undefined, hasPointerCapture: () => false, releasePointerCapture: () => undefined });

    // Drag frame-1 so its left edge (20 + 78 = 98) snaps to targetFrame's left edge (100)
    act(() => {
      pointer(interior, 'pointerdown', 50, 50);
      pointer(canvas, 'pointermove', 128, 50);
    });
    // Flush rAF transform preview
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    const vGuide = mount.querySelector<SVGLineElement>('.ink-snap-guide-line[data-snap-axis="vertical"]');
    expect(vGuide).not.toBeNull();
    expect(vGuide?.getAttribute('data-snap-coord')).toBe('100');

    // Release drag -> guides disappear immediately
    act(() => {
      pointer(canvas, 'pointerup', 128, 50);
    });
    expect(mount.querySelectorAll('.ink-snap-guide-line')).toHaveLength(0);
  });

  it('revokes lift-ghost object URL after drop-settle exit animation and respects prefers-reduced-motion', async () => {
    vi.useFakeTimers();
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    let nextUrl = 1;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-ghost-${nextUrl++}`);

    useInkStore.setState({
      ...useInkStore.getInitialState(),
      documents: [board],
      activeTabId: board.id,
      activeTool: 'select-rect',
      strokesByTarget: { [targetId]: [stroke] },
    }, true);

    let finishNative!: (result: 'dropped') => void;
    nativeDrag.mockImplementation(() => new Promise((resolve) => { finishNative = resolve; }));

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={() => undefined}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    canvas.setPointerCapture = () => undefined;
    canvas.hasPointerCapture = () => false;
    canvas.releasePointerCapture = () => undefined;

    act(() => {
      pointer(canvas, 'pointerdown', 35, 55);
      pointer(canvas, 'pointermove', 185, 165);
      pointer(canvas, 'pointerup', 185, 165);
    });

    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: () => undefined, hasPointerCapture: () => false, releasePointerCapture: () => undefined });

    // Start lift
    act(() => pointer(interior, 'pointerdown', 100, 100));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); });

    const ghost = mount.querySelector<HTMLDivElement>('.ink-lift-ghost')!;
    expect(ghost).not.toBeNull();
    expect(ghost.classList.contains('is-exiting')).toBe(false);

    // Finish drag -> enters exiting state, blob URL not yet revoked
    await act(async () => { finishNative('dropped'); await Promise.resolve(); });
    expect(mount.querySelector('.ink-lift-ghost')?.classList.contains('is-exiting')).toBe(true);
    expect(revokeSpy).not.toHaveBeenCalled();

    // Animation ends -> ghost removed and blob URL revoked
    act(() => {
      mount.querySelector('.ink-lift-ghost')!.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith('blob:test-ghost-1');

    // Now test prefers-reduced-motion: reduce -> immediate removal with no exiting delay
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true }));
    act(() => pointer(interior, 'pointerdown', 100, 100));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); });
    expect(mount.querySelector('.ink-lift-ghost')).not.toBeNull();

    await act(async () => { finishNative('dropped'); await Promise.resolve(); });
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith('blob:test-ghost-2');
  });
});
