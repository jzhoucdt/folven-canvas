// @vitest-environment jsdom
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crc32 } from '../../export/streamingPng';

const { invoke, isTauri } = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri, invoke }));

import { isNativeSelectionDragActive, resetNativeSelectionDragStateForTests, stageSelectionNativeDrag, startSelectionNativeDrag,
  subscribeNativeSelectionDrag, beginPointerDragPreview, movePointerDragPreview, endPointerDragPreview,
  dropPngIntoAnyWebPaneAtCursor, dropPngIntoWebPane, copyDragPngToClipboard, copyVerifiedDragPngToClipboard, cancelNativeSelectionDrag } from '../selectionNativeDrag';
import { readBlobBytes } from '../selectionPngValidation';

const isCurrent = () => true;

function pngBytes(color = '#444'): Uint8Array<ArrayBuffer> {
  const canvas = createCanvas(2, 1);
  const context = canvas.getContext('2d');
  if (color) {
    context.fillStyle = color;
    context.fillRect(0, 0, 2, 1);
  }
  return new Uint8Array(canvas.encodeSync('png'));
}

function pngBlob(bytes = pngBytes()): Blob {
  return new Blob([bytes], { type: 'image/png' });
}

describe('selection native drag payload', () => {
  let clipboardDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    invoke.mockReset().mockResolvedValue({ status: 'dropped' });
    isTauri.mockReturnValue(true);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal('createImageBitmap', async (blob: Blob) => Object.assign(await loadImage(new Uint8Array(await readBlobBytes(blob))), { close() {} }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return createCanvas(this.width, this.height).getContext('2d');
    } as unknown as HTMLCanvasElement['getContext']);
  });
  afterEach(() => {
    resetNativeSelectionDragStateForTests();
    vi.useRealTimers();
    if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('publishes synchronous drag state and keeps a 300ms grace window after settlement', async () => {
    vi.useFakeTimers();
    const transitions: boolean[] = [];
    const unsubscribe = subscribeNativeSelectionDrag((active) => transitions.push(active));
    const blob = pngBlob();
    const drag = startSelectionNativeDrag({ blob, isCurrent, stagedId: 'staged-1', originClientX: 42, originClientY: 24,
      viewportWidth: 960, viewportHeight: 540 });
    expect(isNativeSelectionDragActive()).toBe(true);
    await drag;
    expect(invoke.mock.calls[0][1].request).toEqual(expect.objectContaining({ originClientX: 42, originClientY: 24,
      viewportWidth: 960, viewportHeight: 540 }));
    expect(isNativeSelectionDragActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(299);
    expect(isNativeSelectionDragActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(isNativeSelectionDragActive()).toBe(false);
    expect(transitions).toEqual([false, true, false]);
    unsubscribe();
  });

  it('sends valid base64 for large PNG blobs without internal chunk padding', async () => {
    const canvas = createCanvas(256, 256);
    const context = canvas.getContext('2d');
    const pixels = context.createImageData(256, 256);
    let seed = 81;
    for (let i = 0; i < pixels.data.length; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
    }
    context.putImageData(pixels, 0, 0);
    const bytes = new Uint8Array(canvas.encodeSync('png'));
    expect(bytes.length).toBeGreaterThan(2 * 0x7ffe);
    await startSelectionNativeDrag({ blob: pngBlob(bytes), isCurrent });

    const pngBase64 = invoke.mock.calls[0][1].request.pngBase64 as string;
    const decoded = Uint8Array.from(atob(pngBase64), (character) => character.charCodeAt(0));
    expect([...decoded]).toEqual([...bytes]);
  });

  it('stages PNG blobs through the two-stage native command', async () => {
    invoke.mockResolvedValue({ stagedId: 'staged-1', path: 'C:\\Temp\\selection.png' });
    const blob = pngBlob();
    await expect(stageSelectionNativeDrag(blob)).resolves.toEqual({ stagedId: 'staged-1', path: 'C:\\Temp\\selection.png' });
    expect(invoke).toHaveBeenCalledWith('stage_native_selection_drag', expect.objectContaining({ pngBase64: expect.any(String) }));
  });

  it('runs the pointer preview lifecycle and coalesces moves while an IPC call is in flight', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    let finishMove!: () => void;
    invoke.mockImplementation((command: string) => command === 'move_pointer_drag_preview'
      ? new Promise<void>((resolve) => { finishMove = resolve; }) : Promise.resolve());

    await expect(beginPointerDragPreview({ stagedId: 'staged-1', clientX: 12, clientY: 14, isCurrent })).resolves.toBe(true);
    movePointerDragPreview({ clientX: 20, clientY: 22, dpr: 2 });
    movePointerDragPreview({ clientX: 30, clientY: 32, dpr: 2 });
    frames.shift()!(0);
    expect(invoke).toHaveBeenCalledWith('move_pointer_drag_preview', { clientX: 30, clientY: 32, dpr: 2 });
    movePointerDragPreview({ clientX: 40, clientY: 42, dpr: 2 });
    movePointerDragPreview({ clientX: 50, clientY: 52, dpr: 2 });
    finishMove();
    await Promise.resolve();
    await Promise.resolve();
    expect(invoke).toHaveBeenLastCalledWith('move_pointer_drag_preview', { clientX: 50, clientY: 52, dpr: 2 });
    const end = endPointerDragPreview();
    expect(invoke).not.toHaveBeenCalledWith('end_pointer_drag_preview');
    finishMove();
    await end;
    expect(invoke).toHaveBeenCalledWith('begin_pointer_drag_preview', { request: { stagedId: 'staged-1', clientX: 12, clientY: 14 } });
    expect(invoke).toHaveBeenCalledWith('end_pointer_drag_preview');
  });

  it('waits for an in-flight pen preview to begin before ending it and returning the physical release point', async () => {
    let finishStart!: () => void;
    const point = { screenX: -640, screenY: 192 };
    invoke.mockImplementation((command: string) => command === 'begin_pointer_drag_preview'
      ? new Promise<void>((resolve) => { finishStart = resolve; }) : Promise.resolve(point));
    const start = beginPointerDragPreview({ stagedId: 'staged-1', clientX: 12, clientY: 14, isCurrent });
    const release = { clientX: -320, clientY: 96, viewportWidth: 960, viewportHeight: 540, dpr: 2 };

    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    const end = endPointerDragPreview(release);
    finishStart();

    await expect(start).resolves.toBe(true);
    await expect(end).resolves.toEqual(point);
    expect(invoke).toHaveBeenLastCalledWith('end_pointer_drag_preview', release);
  });

  it('invokes pane drop and clipboard copy commands with their staged payloads', async () => {
    await dropPngIntoWebPane({ label: 'pane-1', stagedId: 'staged-1', localX: 6, localY: 9 });
    await copyDragPngToClipboard('staged-1', isCurrent);
    expect(invoke).toHaveBeenNthCalledWith(1, 'drop_png_into_web_pane', { label: 'pane-1', stagedId: 'staged-1', localX: 6, localY: 9 });
    expect(invoke).toHaveBeenNthCalledWith(2, 'copy_drag_png_to_clipboard', { stagedId: 'staged-1' });
  });

  it.each([true, false])('passes screen coordinates to the cross-window drop and returns %s', async (dropped) => {
    invoke.mockResolvedValue(dropped);
    const options = { stagedId: 'staged-1', screenX: -640, screenY: 192 };
    await expect(dropPngIntoAnyWebPaneAtCursor(options)).resolves.toBe(dropped);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('drop_png_into_any_web_pane_at_cursor', options);
  });

  it('reports a cross-window drop miss outside Tauri without invoking a command', async () => {
    isTauri.mockReturnValue(false);
    await expect(dropPngIntoAnyWebPaneAtCursor({ stagedId: 'staged-1' })).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'cancelled', overWebPane: true, dropEffect: 0, handled: true, expected: 'dropped-webpane' },
    { status: 'cancelled', overWebPane: false, dropEffect: 0, handled: true, expected: 'dropped-webpane' },
    { status: 'dropped', overWebPane: false, dropEffect: 0, handled: true, expected: 'dropped-webpane' },
    { status: 'cancelled', overWebPane: false, dropEffect: 0, handled: false, expected: 'cancelled' },
  ] as const)('routes $status with effect $dropEffect to the recorded pane point and returns $expected', async ({ handled, expected, ...result }) => {
    const point = { screenX: -480, screenY: 144 };
    const blob = pngBlob();
    invoke.mockResolvedValueOnce({ ...result, ...point, stagedId: 'from-native' }).mockResolvedValueOnce(handled);

    await expect(startSelectionNativeDrag({ blob, isCurrent, pointerType: 'mouse' })).resolves.toBe(expected);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenNthCalledWith(2, 'drop_png_into_any_web_pane_at_cursor', { stagedId: 'from-native', ...point });
  });

  it.each([
    { status: 'dropped', dropEffect: 1, screenX: 80, screenY: 120 },
    { status: 'cancelled', dropEffect: 0 },
  ] as const)('sends no synthetic drop after a native success or explicit cancellation ($status)', async (result) => {
    invoke.mockResolvedValue(result);
    const blob = pngBlob();

    await expect(startSelectionNativeDrag({ blob, isCurrent, stagedId: 'staged-1' })).resolves.toBe(result.status);

    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('uses the pre-staged ID for an internal mouse drop', async () => {
    const point = { screenX: 80, screenY: 120 };
    invoke.mockResolvedValueOnce({ status: 'cancelled', dropEffect: 0, overWebPane: true, ...point }).mockResolvedValueOnce(true);
    const blob = pngBlob();

    await expect(startSelectionNativeDrag({ blob, isCurrent, stagedId: 'staged-1' })).resolves.toBe('dropped-webpane');

    expect(invoke).toHaveBeenNthCalledWith(2, 'drop_png_into_any_web_pane_at_cursor', { stagedId: 'staged-1', ...point });
  });

  it('passes physical screen origin and staged metadata without copying after native release', async () => {
    invoke.mockResolvedValue({ status: 'released' });
    const write = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    const blob = pngBlob();
    await expect(startSelectionNativeDrag({ blob, isCurrent, stagedId: 'staged-1', pointerType: 'pen',
      originScreenX: 3200, originScreenY: 1400, previewWidth: 120, previewHeight: 80, dpr: 2 })).resolves.toBe('released');
    expect(invoke).toHaveBeenCalledWith('start_native_selection_drag', {
      requestId: expect.any(String),
      request: expect.objectContaining({
        stagedId: 'staged-1', pointerType: 'pen', originScreenX: 3200, originScreenY: 1400, dpr: 2,
      }),
    });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'outside Tauri', tauri: false, status: 'dropped' },
    { name: 'when native drag is unsupported', tauri: true, status: 'unsupported' },
    { name: 'when native drag is busy', tauri: true, status: 'busy' },
    { name: 'when native drag throws', tauri: true, status: 'error' },
  ] as const)('does not write to the clipboard $name', async ({ tauri, status }) => {
    isTauri.mockReturnValue(tauri);
    if (status === 'error') invoke.mockRejectedValue(new Error('native drag failed'));
    else invoke.mockResolvedValue({ status });
    const write = vi.fn().mockResolvedValue(undefined);
    class TestClipboardItem {
      constructor(readonly entries: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', TestClipboardItem);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });

    await expect(startSelectionNativeDrag({ blob: pngBlob(), isCurrent, stagedId: 'staged-1' })).resolves.toBe('cancelled');
    expect(write).not.toHaveBeenCalled();
  });

  it('copies a validated PNG after an explicit, current release', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    class TestClipboardItem {
      constructor(readonly entries: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', TestClipboardItem);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });

    const png = pngBlob();
    await copyVerifiedDragPngToClipboard(png, isCurrent);
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0][0][0].entries['image/png']).toBe(png);
  });

  it.each([
    ['empty', () => new Uint8Array(), 'not a PNG'],
    ['not PNG', () => new Uint8Array([1, 2, 3]), 'signature'],
    ['missing IEND', () => pngBytes().slice(0, -12), 'Incomplete'],
    ['corrupt chunk', () => { const bytes = pngBytes(); bytes[49] ^= 0xff; return bytes; }, 'Corrupt'],
    ['zero dimensions', () => {
      const bytes = pngBytes();
      const view = new DataView(bytes.buffer);
      view.setUint32(16, 0);
      view.setUint32(29, crc32(bytes.subarray(12, 29)));
      return bytes;
    }, 'Empty'],
    ['transparent', () => pngBytes(''), 'Blank'],
    ['white', () => pngBytes('#fff'), 'Blank'],
  ] as const)('rejects %s exports before staging, starting, or writing', async (_name, makeBytes, reason) => {
    const blob = pngBlob(makeBytes());
    const write = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    vi.stubGlobal('ClipboardItem', class {});
    await expect(copyVerifiedDragPngToClipboard(blob, isCurrent)).rejects.toThrow(reason);
    await expect(stageSelectionNativeDrag(blob)).resolves.toBeNull();
    await expect(startSelectionNativeDrag({ blob, isCurrent })).resolves.toBe('cancelled');
    expect(write).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('skips a queued preview that ended before the native call', async () => {
    const start = beginPointerDragPreview({ stagedId: 'staged-1', clientX: 12, clientY: 14, isCurrent });
    const end = endPointerDragPreview();
    await expect(start).resolves.toBe(false);
    await end;
    expect(invoke).toHaveBeenCalledExactlyOnceWith('end_pointer_drag_preview');
  });

  it('checks drag validity again before IPC or clipboard write after PNG validation', async () => {
    let valid = true;
    const isCurrent = () => valid;
    const png = pngBlob();
    const write = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    vi.stubGlobal('ClipboardItem', class {});
    const onStart = vi.fn();
    const drag = startSelectionNativeDrag({ blob: png, isCurrent, onStart });
    const staged = stageSelectionNativeDrag(png, isCurrent);
    const copy = expect(copyVerifiedDragPngToClipboard(png, isCurrent)).rejects.toThrow('Selection release has ended');
    valid = false;
    await expect(drag).resolves.toBe('cancelled');
    await expect(staged).resolves.toBeNull();
    await copy;
    await expect(copyDragPngToClipboard('staged-1', isCurrent)).rejects.toThrow('Selection release has ended');
    expect(onStart).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['blurred', 'hidden'] as const)('blocks a verified clipboard release while %s', async (state) => {
    if (state === 'blurred') vi.mocked(document.hasFocus).mockReturnValue(false);
    else vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const write = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    vi.stubGlobal('ClipboardItem', class {});
    await expect(copyDragPngToClipboard('staged-1', isCurrent)).rejects.toThrow('Selection release has ended');
    await expect(copyVerifiedDragPngToClipboard(pngBlob(), isCurrent)).rejects.toThrow('Selection release has ended');
    expect(invoke).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('sends cancellation for the active native request and ignores its late release', async () => {
    let finishDrag!: (result: unknown) => void;
    let active = true;
    invoke.mockImplementation((command: string) => command === 'start_native_selection_drag'
      ? new Promise((resolve) => { finishDrag = resolve; }) : Promise.resolve());
    const drag = startSelectionNativeDrag({ blob: pngBlob(), stagedId: 'staged-1', isCurrent: () => active });
    const requestId = invoke.mock.calls[0][1].requestId;
    active = false;
    await cancelNativeSelectionDrag();
    expect(invoke).toHaveBeenNthCalledWith(2, 'cancel_native_selection_drag', { requestId });
    finishDrag({ status: 'cancelled', overWebPane: true, screenX: 50, screenY: 60 });
    await expect(drag).resolves.toBe('cancelled');
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
