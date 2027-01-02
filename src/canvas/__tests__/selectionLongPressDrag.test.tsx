// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { createCanvas, Image, loadImage, Path2D, type Canvas as RasterCanvas } from '@napi-rs/canvas';
import { isTauri } from '@tauri-apps/api/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { BBox, Stroke } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { SELECTION_COPY_PADDING, type SelectionSubstrate } from '../clipboard';
import { InkCanvas } from '../InkCanvas';

const { renderCopyPng, renderRegionPng, nativeDrag, stageNative, beginPointer, movePointer, endPointer, dropPane, dropCrossWindow, copyDrag, copyBrowser, cancelNative, trustedPointer, validateDragPng } = vi.hoisted(() => ({
  renderCopyPng: vi.fn(), renderRegionPng: vi.fn(), nativeDrag: vi.fn(), stageNative: vi.fn(), beginPointer: vi.fn(), movePointer: vi.fn(),
  endPointer: vi.fn(), dropPane: vi.fn(), dropCrossWindow: vi.fn(), copyDrag: vi.fn(), copyBrowser: vi.fn(), cancelNative: vi.fn(), trustedPointer: vi.fn(), validateDragPng: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({ ...(await importOriginal<typeof import('@tauri-apps/api/core')>()), isTauri: vi.fn() }));
vi.mock('../clipboard', async (importOriginal) => ({ ...(await importOriginal<typeof import('../clipboard')>()), renderSelectionCopyPng: renderCopyPng, renderRegionCopyPng: renderRegionPng, validateSelectionPng: validateDragPng }));
vi.mock('../selectionLift', async (importOriginal) => ({ ...(await importOriginal<typeof import('../selectionLift')>()),
  isTrustedSelectionLiftPointer: trustedPointer }));
vi.mock('../selectionNativeDrag', () => ({ startSelectionNativeDrag: nativeDrag, stageSelectionNativeDrag: stageNative,
  beginPointerDragPreview: beginPointer, movePointerDragPreview: movePointer, endPointerDragPreview: endPointer,
  dropPngIntoWebPane: dropPane, dropPngIntoAnyWebPaneAtCursor: dropCrossWindow,
  copyDragPngToClipboard: copyDrag, copyVerifiedDragPngToClipboard: copyBrowser, cancelNativeSelectionDrag: cancelNative, isNativeSelectionDragActive: () => false }));

const targetId = 'board:long-press';
const board = newDocument('board', 'Long press', 'long-press');
const stroke: Stroke = {
  id: 'stroke', targetId, layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
  bbox: { minX: 10, minY: 10, maxX: 20, maxY: 20 },
  points: [{ x: 10, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 0 }, { x: 20, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 1 }],
};
const paddedBounds = {
  minX: stroke.bbox.minX - SELECTION_COPY_PADDING, minY: stroke.bbox.minY - SELECTION_COPY_PADDING,
  maxX: stroke.bbox.maxX + SELECTION_COPY_PADDING, maxY: stroke.bbox.maxY + SELECTION_COPY_PADDING,
};
const captureSubstrate = vi.fn<(region: BBox, signal: AbortSignal) => Promise<SelectionSubstrate | null>>();

function Canvas({ withSubstrate }: { withSubstrate: boolean }) {
  const { status } = useCanvasInteraction();
  return <>
    <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }}
      onCaptureSubstrateRegion={withSubstrate ? captureSubstrate : undefined} />
    <output>{status}</output>
  </>;
}

class TestClipboardItem {
  constructor(readonly formats: Record<string, Blob>) {}
}

async function decodePng(blob: Blob) {
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return loadImage(new Uint8Array(buffer));
}

function stubSystemClipboard() {
  const write = vi.fn<(items: TestClipboardItem[]) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal('ClipboardItem', TestClipboardItem);
  vi.stubGlobal('navigator', { clipboard: { write } });
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => Object.assign(await decodePng(blob), { close() {} }));
  vi.stubGlobal('Image', Image);
  vi.stubGlobal('Path2D', Path2D);
  const rasters = new WeakMap<HTMLCanvasElement, RasterCanvas>();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    if (this.isConnected) return null;
    const canvas = createCanvas(this.width, this.height);
    rasters.set(this, canvas);
    return canvas.getContext('2d');
  } as unknown as HTMLCanvasElement['getContext']);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
    callback(new Blob([new Uint8Array(rasters.get(this)!.encodeSync('png'))], { type: 'image/png' }));
  });
  return write;
}

async function clipboardPixels(item: TestClipboardItem) {
  const png = item.formats['image/png'];
  expect(png.type).toBe('image/png');
  const raster = await decodePng(png);
  const context = createCanvas(raster.width, raster.height).getContext('2d');
  context.drawImage(raster, 0, 0);
  const pixel = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
  return { width: raster.width, height: raster.height, pixel };
}

describe('selection copy, cut and drag-out', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      activeTool: 'select-rect', strokesByTarget: { [targetId]: [stroke] } }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.mocked(isTauri).mockReturnValue(false);
    renderCopyPng.mockReset().mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
    nativeDrag.mockReset().mockResolvedValue('dropped');
    stageNative.mockReset().mockResolvedValue({ stagedId: 'stage-1', path: 'C:/temp/stage-1.png' });
    beginPointer.mockReset().mockResolvedValue(true);
    movePointer.mockReset();
    endPointer.mockReset().mockImplementation((release?: { clientX: number; clientY: number }) =>
      Promise.resolve(release ? { screenX: release.clientX, screenY: release.clientY } : null));
    dropPane.mockReset().mockResolvedValue(undefined);
    dropCrossWindow.mockReset().mockResolvedValue(false);
    copyDrag.mockReset().mockResolvedValue(undefined);
    copyBrowser.mockReset().mockResolvedValue(undefined);
    cancelNative.mockReset().mockResolvedValue(undefined);
    trustedPointer.mockReset().mockImplementation((event: PointerEvent) => event.isPrimary);
    validateDragPng.mockReset().mockResolvedValue(undefined);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    renderRegionPng.mockReset().mockResolvedValue(new Blob(['region'], { type: 'image/png' }));
    captureSubstrate.mockReset().mockResolvedValue(null);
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

  async function render(withSubstrate = true) {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}><Canvas withSubstrate={withSubstrate} /></CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    canvas.setPointerCapture = () => undefined;
    canvas.hasPointerCapture = () => true;
    canvas.releasePointerCapture = () => undefined;
    act(() => {
      pointer(canvas, 'pointerdown', 5, 5);
      pointer(canvas, 'pointermove', 25, 25);
      pointer(canvas, 'pointerup', 25, 25);
    });
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    if (interior) Object.assign(interior, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    return canvas;
  }

  function pointer(target: Element, type: string, clientX: number, clientY: number, pointerType = 'mouse',
    overrides: PointerEventInit = {}) {
    target.dispatchEvent(new PointerEvent(type, { pointerType, pointerId: 1, clientX, clientY,
      isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, ...overrides }));
  }

  function shortcut(target: Element, key: 'c' | 'x') {
    const event = new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true });
    expect(target.dispatchEvent(event)).toBe(false);
  }

  it('copies a non-PDF selection with its usual padded PNG', async () => {
    const canvas = await render(false);
    const write = stubSystemClipboard();
    await act(async () => {
      shortcut(canvas, 'c');
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    });

    expect(captureSubstrate).not.toHaveBeenCalled();
    const { width, height, pixel } = await clipboardPixels(write.mock.calls[0][0][0]);
    expect([width, height]).toEqual([92, 92]);
    expect(pixel(0, 0)).toEqual([255, 255, 255, 255]);
    expect(pixel(46, 46)[1]).toBeLessThan(80);
  });

  it('cuts with the padded PDF substrate and removes the selection after writing', async () => {
    const canvas = await render();
    const write = stubSystemClipboard();
    const source = createCanvas(38, 38);
    const context = source.getContext('2d');
    context.fillStyle = '#20a060';
    context.fillRect(0, 0, 38, 38);
    captureSubstrate.mockResolvedValue({
      imageDataUrl: source.toDataURL('image/png'), bounds: { minX: 0, minY: 0, maxX: 38, maxY: 38 },
    });
    let finishWrite!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));

    await act(async () => {
      shortcut(canvas, 'x');
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    });
    expect(captureSubstrate).toHaveBeenCalledExactlyOnceWith(paddedBounds, expect.any(AbortSignal));
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke]);
    const { pixel } = await clipboardPixels(write.mock.calls[0][0][0]);
    expect(pixel(0, 0)).toEqual([255, 255, 255, 255]);
    expect(pixel(16, 16)).toEqual([32, 160, 96, 255]);
    expect(pixel(46, 46)[1]).toBeLessThan(80);

    await act(async () => finishWrite());
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([]);
  });

  it('aborts copy capture when superseded and on unmount', async () => {
    const canvas = await render();
    const write = stubSystemClipboard();
    captureSubstrate.mockImplementation((_region, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));

    await act(async () => {
      shortcut(canvas, 'c');
      shortcut(canvas, 'c');
    });
    expect(captureSubstrate).toHaveBeenCalledTimes(2);
    const first = captureSubstrate.mock.calls[0][1];
    const latest = captureSubstrate.mock.calls[1][1];
    expect(first.aborted).toBe(true);
    expect(latest.aborted).toBe(false);

    await act(() => root.render(null));
    expect(latest.aborted).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([false, true])('lifts an existing selection and keeps canvas coordinates (Tauri=%s)', async (tauri) => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(tauri);
    let finishNative!: (result: 'dropped' | 'dropped-webpane') => void;
    nativeDrag.mockImplementation(({ onStart }) => { onStart(); return new Promise((resolve) => { finishNative = resolve; }); });
    const substrate = { imageDataUrl: 'data:image/png;base64,AA==', bounds: { minX: 0, minY: 0, maxX: 38, maxY: 38 } };
    captureSubstrate.mockResolvedValue(substrate);
    const canvas = await render();
    const original = useInkStore.getState().strokesByTarget[targetId][0];
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    const releaseCapture = vi.fn();
    Object.assign(interior, { setPointerCapture: () => undefined, hasPointerCapture: () => true, releasePointerCapture: releaseCapture });

    act(() => pointer(interior, 'pointerdown', 15, 15));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); });
    expect(mount.querySelector('.ink-selection')?.getAttribute('data-lifted')).toBe('true');
    expect(mount.querySelector('.ink-lift-ghost') !== null).toBe(!tauri);
    const toolbar = mount.querySelector('[role="toolbar"]');
    expect(toolbar?.classList.contains('is-transforming')).toBe(true);
    expect(toolbar?.getAttribute('aria-hidden')).toBe('true');
    expect(captureSubstrate).toHaveBeenCalledExactlyOnceWith(paddedBounds, expect.any(AbortSignal));
    expect(renderCopyPng).toHaveBeenCalledWith(expect.objectContaining({ strokes: [stroke] }),
      expect.objectContaining({ layers: expect.any(Array), substrate }));

    expect(releaseCapture).not.toHaveBeenCalled();
    if (tauri) {
      expect(nativeDrag).toHaveBeenCalledWith(expect.objectContaining({ blob: expect.any(Blob), stagedId: 'stage-1', pointerType: 'mouse',
        viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }));
      await act(async () => finishNative('dropped-webpane'));
    } else {
      expect(nativeDrag).not.toHaveBeenCalled();
      act(() => pointer(canvas, 'pointerup', 15, 15));
    }
    expect(mount.querySelector('output')?.textContent).toBe(tauri ? '已发送选区图片到内置浏览器' : '');
    expect(copyBrowser).not.toHaveBeenCalled();
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
    expect(useInkStore.getState().strokesByTarget[targetId][0]).toEqual(original);
  });

  it('cancels the lift on an immediate drag and lowers on pointercancel without side effects', async () => {
    vi.useFakeTimers();
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: () => undefined });
    const original = useInkStore.getState().strokesByTarget[targetId][0];

    act(() => {
      pointer(interior, 'pointerdown', 15, 15);
      pointer(canvas, 'pointermove', 25, 15);
      vi.advanceTimersByTime(400);
    });
    expect(mount.querySelector('[data-lifted="true"]')).toBeNull();
    expect(renderCopyPng).not.toHaveBeenCalled();
    act(() => pointer(canvas, 'pointerup', 25, 15));
    expect(useInkStore.getState().strokesByTarget[targetId][0].points[0].x).toBe(original.points[0].x + 10);

    act(() => {
      pointer(interior, 'pointerdown', 15, 15);
      vi.advanceTimersByTime(380);
    });
    expect(mount.querySelector('[data-lifted="true"]')).not.toBeNull();
    act(() => pointer(canvas, 'pointercancel', 15, 15));
    expect(mount.querySelector('[data-lifted="true"]')).toBeNull();
    expect(nativeDrag).not.toHaveBeenCalled();
  });

  it('cancels the backdrop capture and lowers on pointerup during lift', async () => {
    vi.useFakeTimers();
    captureSubstrate.mockImplementation((_region, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: () => undefined });

    act(() => {
      pointer(interior, 'pointerdown', 15, 15);
      vi.advanceTimersByTime(380);
    });
    expect(mount.querySelector('[data-lifted="true"]')).not.toBeNull();
    const signal = captureSubstrate.mock.calls[0][1];
    expect(signal.aborted).toBe(false);
    await act(async () => pointer(canvas, 'pointerup', 15, 15));
    expect(mount.querySelector('[data-lifted="true"]')).toBeNull();
    expect(signal.aborted).toBe(true);
    expect(renderCopyPng).not.toHaveBeenCalled();
    expect(nativeDrag).not.toHaveBeenCalled();
  });

  it.each([false, true])('lifts a held A-to-B region with the PDF substrate (Tauri=%s)', async (tauri) => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(tauri);
    let finishNative!: (result: 'dropped') => void;
    nativeDrag.mockImplementation(({ onStart }) => { onStart(); return new Promise((resolve) => { finishNative = resolve; }); });
    captureSubstrate.mockResolvedValue({ imageDataUrl: 'data:image/png;base64,AA==', bounds: { minX: 35, minY: 35, maxX: 55, maxY: 55 }, opacity: .8 });
    const canvas = await render();
    act(() => {
      pointer(canvas, 'pointerdown', 35, 35);
      pointer(canvas, 'pointermove', 55, 55);
    });
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); });

    expect(captureSubstrate).toHaveBeenCalledWith(expect.objectContaining({ minX: 35, minY: 35, maxX: 55, maxY: 55 }), expect.any(AbortSignal));
    expect(renderRegionPng).toHaveBeenCalledWith(expect.objectContaining({ minX: 35, minY: 35, maxX: 55, maxY: 55 }), expect.any(Object),
      expect.objectContaining({ substrate: expect.objectContaining({ opacity: .8 }) }));
    expect(mount.querySelector('.ink-selection')?.getAttribute('data-lifted')).toBe('true');
    expect(mount.querySelector('.ink-lift-ghost') !== null).toBe(!tauri);
    if (tauri) {
      expect(nativeDrag).toHaveBeenCalledWith(expect.objectContaining({ stagedId: 'stage-1', pointerType: 'mouse',
        viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }));
      act(() => pointer(canvas, 'pointercancel', 55, 55));
      act(() => pointer(canvas, 'lostpointercapture', 55, 55));
      expect(cancelNative).not.toHaveBeenCalled();
      await act(async () => finishNative('dropped'));
    } else {
      act(() => pointer(canvas, 'lostpointercapture', 55, 55));
      expect(nativeDrag).not.toHaveBeenCalled();
    }
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
  });

  it.each(['existing selection', 'held region'])('still drags out the %s if PDF capture fails', async (source) => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(true);
    captureSubstrate.mockRejectedValue(new Error('PDF raster unavailable'));
    const canvas = await render();
    act(() => {
      if (source === 'existing selection') {
        const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
        Object.assign(interior, { setPointerCapture: () => undefined });
        pointer(interior, 'pointerdown', 15, 15);
      } else {
        pointer(canvas, 'pointerdown', 5, 5);
        pointer(canvas, 'pointermove', 25, 25);
      }
    });
    await act(async () => { vi.advanceTimersByTime(380); });

    expect(captureSubstrate).toHaveBeenCalledOnce();
    const options = expect.objectContaining({ substrate: undefined });
    if (source === 'existing selection') expect(renderCopyPng).toHaveBeenCalledWith(expect.objectContaining({ strokes: [stroke] }), options);
    else expect(renderRegionPng).toHaveBeenCalledWith({ minX: 5, minY: 5, maxX: 25, maxY: 25 },
      expect.objectContaining({ strokes: [stroke] }), options);
    expect(nativeDrag).toHaveBeenCalledWith(expect.objectContaining({ blob: expect.any(Blob) }));
  });

  it('keeps an 8px pen wobble inside the stationary lift tolerance', async () => {
    vi.useFakeTimers();
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: () => undefined, hasPointerCapture: () => true });
    act(() => {
      pointer(interior, 'pointerdown', 15, 15, 'pen');
      pointer(canvas, 'pointermove', 23, 15, 'pen');
    });
    await act(async () => { vi.advanceTimersByTime(360); await Promise.resolve(); });
    expect(mount.querySelector('.ink-selection')?.getAttribute('data-lifted')).toBe('true');
    expect(mount.querySelector('.ink-lift-ghost')).not.toBeNull();
    expect(nativeDrag).not.toHaveBeenCalled();
    act(() => pointer(canvas, 'pointerup', 23, 15, 'pen'));
  });

  it('keeps pen capture for the pointer preview and routes the final point to an embedded pane', async () => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(true);
    let finishPreview!: (point: { screenX: number; screenY: number }) => void;
    endPointer.mockImplementation(() => new Promise((resolve) => { finishPreview = resolve; }));
    dropCrossWindow.mockResolvedValue(true);
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    const releaseCapture = vi.fn();
    Object.assign(interior, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: releaseCapture });
    act(() => pointer(interior, 'pointerdown', 15, 15, 'pen'));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); });
    expect(interior.setPointerCapture).toHaveBeenCalledWith(1);
    expect(releaseCapture).not.toHaveBeenCalled();
    expect(beginPointer).toHaveBeenCalledWith(expect.objectContaining({ stagedId: 'stage-1', blob: expect.any(Blob) }));
    expect(nativeDrag).not.toHaveBeenCalled();
    act(() => pointer(canvas, 'pointermove', 28, 29, 'pen'));
    expect(movePointer).toHaveBeenCalledWith(expect.objectContaining({ clientX: 28, clientY: 29 }));
    act(() => pointer(canvas, 'pointerup', 40, 45, 'pen'));
    expect(endPointer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientX: 40, clientY: 45 }));
    expect(dropCrossWindow).not.toHaveBeenCalled();
    await act(async () => finishPreview({ screenX: 80, screenY: 90 }));
    expect(dropCrossWindow).toHaveBeenCalledExactlyOnceWith({ stagedId: 'stage-1', screenX: 80, screenY: 90 });
    expect(dropPane).not.toHaveBeenCalled();
    expect(copyDrag).not.toHaveBeenCalled();
    expect(mount.querySelector('output')?.textContent).toBe('已发送选区图片到内置浏览器');
  });

  it.each([
    { name: 'sends a pen drop to a detached pane', clientX: -8, dropped: true, copied: false, status: '已发送选区图片到内置浏览器' },
    { name: 'copies an outside drop after a cross-window miss', clientX: -8, dropped: false, copied: true, status: '已复制图片与文件，在目标软件按 Ctrl+V 即可粘贴' },
    { name: 'silently cancels an inside drop after a cross-window miss', clientX: 30, dropped: false, copied: false, status: '' },
  ])('$name', async ({ clientX, dropped, copied, status }) => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(true);
    endPointer.mockResolvedValue({ screenX: -240, screenY: 60 });
    let resolveDrop!: (result: boolean) => void;
    dropCrossWindow.mockImplementation(() => new Promise<boolean>((resolve) => { resolveDrop = resolve; }));
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    act(() => pointer(interior, 'pointerdown', 15, 15, 'pen'));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); });
    if (clientX < 0) act(() => pointer(canvas, 'pointermove', clientX, 15, 'pen'));
    await act(async () => pointer(canvas, 'pointerup', clientX, 15, 'pen', { screenX: -240, screenY: 60 }));
    expect(endPointer).toHaveBeenCalledOnce();
    expect(dropCrossWindow).toHaveBeenCalledExactlyOnceWith({ stagedId: 'stage-1', screenX: -240, screenY: 60 });
    expect(dropPane).not.toHaveBeenCalled();
    expect(copyDrag).not.toHaveBeenCalled();

    await act(async () => resolveDrop(dropped));
    if (copied) expect(copyDrag).toHaveBeenCalledExactlyOnceWith('stage-1', expect.any(Function));
    else expect(copyDrag).not.toHaveBeenCalled();
    expect(mount.querySelector('output')?.textContent).toBe(status);
  });

  it('stages the pen PNG on release if staging before preview failed', async () => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(true);
    stageNative.mockResolvedValueOnce(null);
    dropCrossWindow.mockResolvedValue(true);
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    act(() => pointer(interior, 'pointerdown', 15, 15, 'pen'));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); });

    await act(async () => pointer(canvas, 'pointerup', 40, 45, 'pen'));

    expect(beginPointer).toHaveBeenCalledWith(expect.objectContaining({ stagedId: undefined }));
    expect(stageNative).toHaveBeenCalledTimes(2);
    expect(dropCrossWindow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stagedId: 'stage-1' }));
  });

  it('ends a pen preview on Escape without routing a drop', async () => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(true);
    await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    act(() => pointer(interior, 'pointerdown', 15, 15, 'pen'));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); });
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(endPointer).toHaveBeenCalledOnce();
    expect(copyDrag).not.toHaveBeenCalled();
    expect(dropPane).not.toHaveBeenCalled();
    expect(dropCrossWindow).not.toHaveBeenCalled();
  });
  it('uses the pointer preview when a rect-select hold reaches B with the pen', async () => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(true);
    const canvas = await render();
    const releaseCapture = vi.fn();
    Object.assign(canvas, { hasPointerCapture: () => true, releasePointerCapture: releaseCapture });
    act(() => {
      pointer(canvas, 'pointerdown', 5, 5, 'pen');
      pointer(canvas, 'pointermove', 35, 35, 'pen');
    });
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); });
    expect(beginPointer).toHaveBeenCalledWith(expect.objectContaining({ stagedId: 'stage-1' }));
    expect(nativeDrag).not.toHaveBeenCalled();
    expect(releaseCapture).not.toHaveBeenCalled();
    act(() => pointer(canvas, 'pointercancel', 35, 35, 'pen'));
    expect(endPointer).toHaveBeenCalledOnce();
  });

  const sources = ['selection', 'rectangle'] as const;

  function hold(canvas: HTMLElement, source: typeof sources[number], pointerType = 'mouse') {
    const target = source === 'selection' ? mount.querySelector<SVGPolygonElement>('.ink-selection-interior')! : canvas;
    act(() => {
      const start = source === 'selection' ? 15 : 5;
      pointer(target, 'pointerdown', start, start, pointerType);
      if (source === 'rectangle') pointer(canvas, 'pointermove', 39, 42, pointerType);
    });
  }

  function expectNoDrag() {
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
    expect(mount.querySelector('[data-lifted="true"]')).toBeNull();
    expect(nativeDrag).not.toHaveBeenCalled();
    expect(beginPointer).not.toHaveBeenCalled();
    expect(copyDrag).not.toHaveBeenCalled();
    expect(copyBrowser).not.toHaveBeenCalled();
  }

  it('keeps an idle canvas inert through hover, dragstart, focus and DPI-like resize events', async () => {
    vi.useFakeTimers();
    const canvas = await render();
    act(() => {
      pointer(canvas, 'pointermove', 0, 0, 'pen', { buttons: 0 });
      pointer(canvas, 'pointermove', 35, 35);
      canvas.dispatchEvent(new Event('dragstart', { bubbles: true }));
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('resize'));
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(1000);
    });
    expect(renderCopyPng).not.toHaveBeenCalled();
    expect(renderRegionPng).not.toHaveBeenCalled();
    expectNoDrag();
  });

  it('does not export paper alone from a held rectangle with no ink or PDF substrate', async () => {
    vi.useFakeTimers();
    vi.mocked(isTauri).mockReturnValue(true);
    const canvas = await render();
    act(() => {
      pointer(canvas, 'pointerdown', 70, 70);
      pointer(canvas, 'pointermove', 100, 100);
    });
    await act(async () => { vi.advanceTimersByTime(380); });
    expect(captureSubstrate).toHaveBeenCalledOnce();
    expect(renderRegionPng).not.toHaveBeenCalled();
    expect(stageNative).not.toHaveBeenCalled();
    expectNoDrag();
    act(() => pointer(canvas, 'pointerup', 100, 100));
    expect(useInkStore.getState().selectionByTarget[targetId] ?? []).toEqual([]);
  });

  describe.each(sources)('a held %s', (source) => {
    it.each(['unfocused', 'hidden', 'synthetic', 'non-primary', 'zero origin', 'no button'] as const)(
      'does not arm from a %s down', async (condition) => {
        vi.useFakeTimers();
        const canvas = await render();
        const target = source === 'selection' ? mount.querySelector<SVGPolygonElement>('.ink-selection-interior')! : canvas;
        if (condition === 'unfocused') vi.mocked(document.hasFocus).mockReturnValue(false);
        if (condition === 'hidden') vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        if (condition === 'synthetic') trustedPointer.mockReturnValueOnce(false);
        const coordinate = condition === 'zero origin' ? 0 : 15;
        act(() => {
          pointer(target, 'pointerdown', coordinate, coordinate, 'mouse', {
            isPrimary: condition !== 'non-primary', buttons: condition === 'no button' ? 0 : 1,
          });
          if (source === 'rectangle') pointer(canvas, 'pointermove', 39, 42);
          vi.advanceTimersByTime(1000);
        });
        expect(renderCopyPng).not.toHaveBeenCalled();
        expect(renderRegionPng).not.toHaveBeenCalled();
        expectNoDrag();
      },
    );

    it.each(['pointerup', 'pointercancel', 'lostpointercapture', 'blur', 'hidden', 'tool change', 'selection clear',
      'capture missing', 'hover', 'zero move', 'new down', 'detach'] as const)('cancels before staging on %s', async (reason) => {
      vi.useFakeTimers();
      const canvas = await render();
      hold(canvas, source);
      await act(async () => {
        if (reason === 'blur') window.dispatchEvent(new Event('blur'));
        else if (reason === 'hidden') {
          vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
          document.dispatchEvent(new Event('visibilitychange'));
        } else if (reason === 'tool change') useInkStore.setState({ activeTool: 'pan' });
        else if (reason === 'selection clear') useInkStore.getState().setTargetSelection(targetId, []);
        else if (reason === 'capture missing') {
          const captured = source === 'selection' ? mount.querySelector<SVGPolygonElement>('.ink-selection-interior')! : canvas;
          captured.hasPointerCapture = () => false;
        } else if (reason === 'hover') pointer(canvas, 'pointermove', 40, 43, 'mouse', { buttons: 0 });
        else if (reason === 'zero move') pointer(canvas, 'pointermove', 0, 0);
        else if (reason === 'new down') pointer(document.body, 'pointerdown', 60, 60);
        else if (reason === 'detach') mount.remove();
        else pointer(canvas, reason, 39, 42);
      });
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(captureSubstrate).not.toHaveBeenCalled();
      expect(stageNative).not.toHaveBeenCalled();
      expectNoDrag();
      if (reason === 'detach') document.body.append(mount);
    });

    it('aborts validation on blur and ignores a late export', async () => {
      vi.useFakeTimers();
      vi.mocked(isTauri).mockReturnValue(true);
      let resolveValidation!: () => void;
      validateDragPng.mockImplementation(() => new Promise<void>((resolve) => { resolveValidation = resolve; }));
      const canvas = await render();
      hold(canvas, source);
      await act(async () => { vi.advanceTimersByTime(380); });
      const signal = validateDragPng.mock.calls[0][1] as AbortSignal;
      act(() => window.dispatchEvent(new Event('blur')));
      expect(signal.aborted).toBe(true);
      await act(async () => resolveValidation());
      expect(stageNative).not.toHaveBeenCalled();
      expectNoDrag();
    });

    it('aborts a prepared lift on unmount before staging can open a preview', async () => {
      vi.useFakeTimers();
      vi.mocked(isTauri).mockReturnValue(true);
      let resolveStage!: (result: { stagedId: string; path: string }) => void;
      stageNative.mockImplementation(() => new Promise((resolve) => { resolveStage = resolve; }));
      const canvas = await render();
      hold(canvas, source);
      await act(async () => { vi.advanceTimersByTime(380); });
      const signal = validateDragPng.mock.calls[0][1] as AbortSignal;
      act(() => root.render(null));
      expect(signal.aborted).toBe(true);
      await act(async () => resolveStage({ stagedId: 'stale', path: 'C:/temp/stale.png' }));
      expectNoDrag();
    });

    it('does not stage or preview a rejected PNG', async () => {
      vi.useFakeTimers();
      vi.mocked(isTauri).mockReturnValue(true);
      validateDragPng.mockRejectedValue(new Error('Invalid PNG'));
      const canvas = await render();
      hold(canvas, source);
      await act(async () => { vi.advanceTimersByTime(380); });
      expect(validateDragPng).toHaveBeenCalledOnce();
      expect(stageNative).not.toHaveBeenCalled();
      expectNoDrag();
    });
  });

  it.each(['blur', 'missing release', 'unconfirmed outside point', 'pending begin'] as const)(
    'blocks pen clipboard fallback after %s', async (reason) => {
      vi.useFakeTimers();
      vi.mocked(isTauri).mockReturnValue(true);
      let resolveDrop!: (dropped: boolean) => void;
      let resolveBegin!: (started: boolean) => void;
      if (reason === 'missing release') endPointer.mockResolvedValue(null);
      if (reason === 'blur') dropCrossWindow.mockImplementation(() => new Promise((resolve) => { resolveDrop = resolve; }));
      if (reason === 'pending begin') beginPointer.mockImplementation(() => new Promise((resolve) => { resolveBegin = resolve; }));
      const canvas = await render();
      hold(canvas, 'selection', 'pen');
      await act(async () => { vi.advanceTimersByTime(380); });
      await act(async () => {
        if (reason !== 'unconfirmed outside point') pointer(canvas, 'pointermove', -10, 20, 'pen');
        pointer(canvas, 'pointerup', -10, 20, 'pen');
      });
      if (reason === 'blur') {
        act(() => window.dispatchEvent(new Event('blur')));
        await act(async () => resolveDrop(false));
      }
      if (reason === 'pending begin') await act(async () => resolveBegin(true));
      expect(endPointer).toHaveBeenCalledTimes(reason === 'blur' ? 2 : 1);
      expect(copyDrag).not.toHaveBeenCalled();
      expect(copyBrowser).not.toHaveBeenCalled();
      if (reason === 'missing release' || reason === 'pending begin') expect(dropCrossWindow).not.toHaveBeenCalled();
    },
  );

  it('allows browser clipboard fallback on a verified release outside the viewport', async () => {
    vi.useFakeTimers();
    const canvas = await render();
    hold(canvas, 'selection');
    await act(async () => { vi.advanceTimersByTime(380); });
    expect(copyBrowser).not.toHaveBeenCalled();
    await act(async () => {
      pointer(canvas, 'pointermove', -10, 15);
      pointer(canvas, 'pointerup', -11, 15);
    });
    expect(copyBrowser).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), expect.any(Function));
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
  });
});
