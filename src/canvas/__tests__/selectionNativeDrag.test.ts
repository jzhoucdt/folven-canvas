// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, isTauri } = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri, invoke }));

import { isNativeSelectionDragActive, resetNativeSelectionDragStateForTests, stageSelectionNativeDrag, startSelectionNativeDrag,
  subscribeNativeSelectionDrag, beginPointerDragPreview, movePointerDragPreview, endPointerDragPreview,
  dropPngIntoAnyWebPaneAtCursor, dropPngIntoWebPane, copyDragPngToClipboard } from '../selectionNativeDrag';

describe('selection native drag payload', () => {
  let clipboardDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    invoke.mockReset().mockResolvedValue({ status: 'dropped' });
    isTauri.mockReturnValue(true);
  });
  afterEach(() => {
    resetNativeSelectionDragStateForTests();
    vi.useRealTimers();
    if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.unstubAllGlobals();
  });

  it('publishes synchronous drag state and keeps a 300ms grace window after settlement', async () => {
    vi.useFakeTimers();
    const transitions: boolean[] = [];
    const unsubscribe = subscribeNativeSelectionDrag((active) => transitions.push(active));
    const blob = new Blob(['png'], { type: 'image/png' });
    const drag = startSelectionNativeDrag({ blob, stagedId: 'staged-1', originClientX: 42, originClientY: 24,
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
    const bytes = Uint8Array.from({ length: 100_003 }, (_, index) => index % 251);
    const blob = new Blob([bytes], { type: 'image/png' });
    Object.defineProperty(blob, 'arrayBuffer', { value: async () => bytes.buffer });
    await startSelectionNativeDrag(blob);

    const pngBase64 = invoke.mock.calls[0][1].request.pngBase64 as string;
    const decoded = Uint8Array.from(atob(pngBase64), (character) => character.charCodeAt(0));
    expect([...decoded]).toEqual([...bytes]);
  });

  it('stages PNG blobs through the two-stage native command', async () => {
    invoke.mockResolvedValue({ stagedId: 'staged-1', path: 'C:\\Temp\\selection.png' });
    const blob = new Blob(['png'], { type: 'image/png' });
    Object.defineProperty(blob, 'arrayBuffer', { value: async () => new TextEncoder().encode('png').buffer });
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

    await expect(beginPointerDragPreview({ stagedId: 'staged-1', clientX: 12, clientY: 14 })).resolves.toBe(true);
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
    await endPointerDragPreview();
    expect(invoke).toHaveBeenCalledWith('begin_pointer_drag_preview', { request: { stagedId: 'staged-1', clientX: 12, clientY: 14 } });
    expect(invoke).toHaveBeenCalledWith('end_pointer_drag_preview');
  });

  it('invokes pane drop and clipboard copy commands with their staged payloads', async () => {
    await dropPngIntoWebPane({ label: 'pane-1', stagedId: 'staged-1', localX: 6, localY: 9 });
    await copyDragPngToClipboard('staged-1');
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

  it('passes physical screen origin and staged metadata without copying after native release', async () => {
    invoke.mockResolvedValue({ status: 'released' });
    const write = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    const blob = new Blob(['png'], { type: 'image/png' });
    await expect(startSelectionNativeDrag({ blob, stagedId: 'staged-1', pointerType: 'pen',
      originScreenX: 3200, originScreenY: 1400, previewWidth: 120, previewHeight: 80, dpr: 2 })).resolves.toBe('released');
    expect(invoke).toHaveBeenCalledWith('start_native_selection_drag', {
      request: expect.objectContaining({
        stagedId: 'staged-1', pointerType: 'pen', originScreenX: 3200, originScreenY: 1400, dpr: 2,
      }),
    });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'outside Tauri', tauri: false, status: 'dropped' },
    { name: 'when native drag is unsupported', tauri: true, status: 'unsupported' },
  ] as const)('copies the PNG to the clipboard $name', async ({ tauri, status }) => {
    isTauri.mockReturnValue(tauri);
    invoke.mockResolvedValue({ status });
    const write = vi.fn().mockResolvedValue(undefined);
    class TestClipboardItem {
      constructor(readonly entries: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', TestClipboardItem);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });

    const png = new Blob(['selection-png'], { type: 'image/png' });
    await expect(startSelectionNativeDrag(png)).resolves.toBe('copied');
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0][0][0].entries['image/png']).toBe(png);
  });
});
