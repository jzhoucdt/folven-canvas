// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectNativeOverlayExclusionRects, hasOpenModalOrTextEditor, isNativeOverlayBrushEligible,
  NATIVE_INK_STROKE_COMPLETE_EVENT, NativeInkOverlayController,
  type NativeInkOverlayConfig, type NativeInkStrokePayload,
} from '../nativeInkOverlay';

const config: NativeInkOverlayConfig = {
  enabled: true, windowFocused: true, modalOpen: false, spaceHeld: false, darkPaper: false,
  targetId: 'board:demo', layerId: 'tool:fountain', exclusionRects: [],
  viewport: { x: 10, y: 20, width: 800, height: 600 }, camera: { x: 5, y: 10, zoom: 2, dpr: 1.5 },
  brush: { tool: 'fountain', color: '#012', size: 3, opacity: 1, pressureGamma: 1, engineVersion: 2, aspect: .78, nibAngleDeg: -27 },
};
const payload: NativeInkStrokePayload = {
  strokeId: 'stroke-a', targetId: config.targetId, layerId: config.layerId, cancelled: false,
  brush: { ...config.brush, tool: 'fountain' }, camera: config.camera,
  points: [{ x: 12, y: 22, pressure: .5, timestamp: 30, tiltX: 3, tiltY: 4 }],
};

function setup({ enabled = true, supported = true, rejects = false, onCommitStroke = vi.fn((): boolean | Promise<boolean> => true) } = {}) {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  const raf = vi.fn((callback: FrameRequestCallback) => {
    frames.set(++nextFrameId, callback);
    return nextFrameId;
  });
  const cancelRaf = vi.fn((id: number) => frames.delete(id));
  const paintFrame = () => {
    const current = [...frames.values()];
    frames.clear();
    for (const callback of current) callback(performance.now());
  };
  const invoke = vi.fn(async (command: string, _args?: unknown) => {
    if (rejects) throw new Error('unknown command');
    return command === 'configure_native_ink_overlay' ? { supported } : undefined;
  });
  const unlisten = vi.fn();
  let handler: ((event: { payload: NativeInkStrokePayload }) => void) | undefined;
  const listen = vi.fn(async (_event: string, callback: typeof handler) => {
    handler = callback;
    return unlisten;
  });
  const onUnavailable = vi.fn();
  const controller = new NativeInkOverlayController({
    enabled, readConfig: () => config, onCommitStroke, onUnavailable,
    adapters: { invoke, listen, raf, cancelRaf },
  });
  return { controller, invoke, listen, raf, paintFrame, onCommitStroke, onUnavailable, unlisten,
    emit: (stroke: NativeInkStrokePayload) => handler?.({ payload: stroke }) };
}

afterEach(() => { document.body.replaceChildren(); });

describe('native overlay eligibility', () => {
  const eligible = { tool: 'fountain', opacity: 1, enabled: true, windowFocused: true };

  it.each(['fountain', 'gel', 'ballpoint', 'pencil'])('accepts opaque %s', (tool) => {
    expect(isNativeOverlayBrushEligible({ ...eligible, tool, opacity: .99 })).toBe(true);
  });

  it.each(['highlighter', 'neon', 'eraser', 'lasso', 'select-lasso', 'select-rect', 'laser', 'mask-tape', 'pan', 'shape', 'note', 'clip', 'engineering'])(
    'leaves %s on the normal input path', (tool) => expect(isNativeOverlayBrushEligible({ ...eligible, tool })).toBe(false),
  );

  it.each([{ opacity: .989 }, { opacity: Number.NaN }, { modalOpen: true }, { textEditorFocused: true },
    { spaceHeld: true }, { windowFocused: false }, { readOnly: true }, { offscreen: true }, { enabled: false }, { disabled: true }])(
    'rejects %j', (patch) => expect(isNativeOverlayBrushEligible({ ...eligible, ...patch })).toBe(false),
  );

  it('measures actual floating pen controls and guards visible dialogs and focused text editors', () => {
    document.body.innerHTML = '<div class="ink-pen-box"></div><div class="rpw-root"><button></button></div><div role="dialog" hidden></div><input />';
    for (const element of document.body.querySelectorAll('.ink-pen-box, button, [role="dialog"]')) {
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 30, 40));
    }
    expect(collectNativeOverlayExclusionRects(document)).toEqual(Array(2).fill({ x: 10, y: 20, width: 30, height: 40 }));
    expect(hasOpenModalOrTextEditor(document)).toBe(false);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    dialog.hidden = false;
    expect(hasOpenModalOrTextEditor(document)).toBe(true);
    dialog.hidden = true;
    document.querySelector('input')!.focus();
    expect(hasOpenModalOrTextEditor(document)).toBe(true);
  });
});

describe('NativeInkOverlayController', () => {
  it('allocates no frame, listener or IPC work when disabled', async () => {
    const { controller, listen, invoke, raf } = setup({ enabled: false });
    controller.refresh();
    controller.refresh(true);
    controller.dispose();
    await Promise.resolve();
    expect(raf).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('coalesces identical configurations and disables the native runtime on disposal', async () => {
    const { controller, listen, invoke, raf, paintFrame, unlisten } = setup();
    controller.refresh();
    controller.refresh();
    expect(raf).toHaveBeenCalledTimes(1);
    paintFrame();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledExactlyOnceWith('configure_native_ink_overlay', { config }));
    expect(listen).toHaveBeenCalledExactlyOnceWith(NATIVE_INK_STROKE_COMPLETE_EVENT, expect.any(Function));
    controller.refresh(true);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    controller.dispose();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(invoke).toHaveBeenLastCalledWith('configure_native_ink_overlay', { config: { ...config, enabled: false } });
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('acks the exact stroke after commit, static paint and a browser paint opportunity', async () => {
    let resolve!: (painted: boolean) => void;
    const promise = new Promise<boolean>((done) => { resolve = done; });
    const bridge = setup({ onCommitStroke: vi.fn(() => promise) });
    bridge.controller.refresh(true);
    await vi.waitFor(() => expect(bridge.invoke).toHaveBeenCalledTimes(1));
    bridge.emit({ ...payload, targetId: 'board:other' });
    bridge.emit({ ...payload, cancelled: true });
    bridge.emit(payload);
    expect(bridge.onCommitStroke).toHaveBeenCalledExactlyOnceWith(payload);
    bridge.paintFrame();
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    resolve(true); // Static canvas paint completed.
    await Promise.resolve();
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    bridge.paintFrame();
    await Promise.resolve();
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    bridge.paintFrame();
    await Promise.resolve();
    expect(bridge.invoke).toHaveBeenLastCalledWith('ack_native_ink_stroke', { strokeId: 'stroke-a' });
    bridge.controller.dispose();
  });

  it.each([{ supported: false }, { rejects: true }])('falls back for the session if the native command fails with %j', async (options) => {
    const { controller, invoke, listen, unlisten, onUnavailable } = setup(options);
    controller.refresh(true);
    await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(1));
    controller.refresh(true);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});
