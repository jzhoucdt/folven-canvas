import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffectEvent, useLayoutEffect, useRef, type RefObject } from 'react';
import { isWindowsTauriDesktopRuntime, parsePopoutParams } from '../runtime/windowManager';
import type { CanvasTargetId, InkEngineVersion, StrokePoint } from '../types/ink';
import type { Camera } from './geometry';

export const NATIVE_INK_STROKE_COMPLETE_EVENT = 'native-ink://stroke-complete';

const modalSelector = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"], .ink-popover, .ink-modal, :popover-open';
const exclusionSelector = [modalSelector, '.ink-floating-pen-box', '.ink-pen-box', '.ink-radial-wheel',
  // The actual .rpw-root fills its pane. Clip its visible controls and ribbon instead.
  '.rpw-root button', '.rpw-controls', '.orb-ribbon-bounds', '.orb-track', '.orb-subarc', '.rpw-badge',
  '[data-native-ink-exclude]', '.ink-selection-toolbar', '.ink-math-answer', '.ink-object[data-interactive="true"]',
].join(', ');
const floatingUiSelector = `${exclusionSelector}, .rpw-root, [data-ink-pen-ui]`;
const editorSelector = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

export type NativeInkTool = 'fountain' | 'gel' | 'ballpoint' | 'pencil';
const writingTools: ReadonlySet<string> = new Set<NativeInkTool>(['fountain', 'gel', 'ballpoint', 'pencil']);

interface Eligibility {
  tool: string;
  opacity: number;
  enabled: boolean;
  windowFocused: boolean;
  modalOpen?: boolean;
  textEditorFocused?: boolean;
  spaceHeld?: boolean;
  readOnly?: boolean;
  offscreen?: boolean;
  disabled?: boolean;
}

export function isNativeOverlayBrushEligible(params: Eligibility): boolean {
  return params.enabled && params.windowFocused && !params.modalOpen && !params.textEditorFocused &&
    !params.spaceHeld && !params.readOnly && !params.offscreen && !params.disabled &&
    writingTools.has(params.tool) && Number.isFinite(params.opacity) && params.opacity >= 0.99;
}

interface RectF { x: number; y: number; width: number; height: number }
type OverlayCamera = Camera & { dpr: number };

interface OverlayBrushConfig {
  tool: string;
  color: string;
  size: number;
  opacity: number;
  pressureGamma: number;
  engineVersion: InkEngineVersion;
  aspect: number;
  nibAngleDeg: number;
}

export interface NativeInkOverlayConfig {
  enabled: boolean;
  windowFocused: boolean;
  modalOpen: boolean;
  spaceHeld: boolean;
  viewport: RectF;
  exclusionRects: RectF[];
  camera: OverlayCamera;
  brush: OverlayBrushConfig;
  targetId: CanvasTargetId;
  layerId: string;
  darkPaper: boolean;
  ackTimeoutMs?: number;
}

export interface NativeInkStrokePayload {
  strokeId: string;
  targetId: CanvasTargetId;
  layerId: string;
  brush: OverlayBrushConfig & { tool: NativeInkTool };
  camera: OverlayCamera;
  points: Required<StrokePoint>[];
  cancelled: boolean;
}

function visibleRect(element: Element): RectF | undefined {
  const rect = element.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return;
  if (element.closest('[hidden], .rpw-root [inert]')) return;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  if (style?.visibility === 'hidden' || style?.visibility === 'collapse' || style?.display === 'none' || style?.opacity === '0') return;
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

export function collectNativeOverlayExclusionRects(doc: Document): RectF[] {
  return Array.from(doc.querySelectorAll(exclusionSelector)).flatMap((element) => visibleRect(element) ?? []);
}

export function hasOpenModalOrTextEditor(doc: Document): boolean {
  return Boolean(doc.activeElement?.closest(editorSelector) || Array.from(doc.querySelectorAll(modalSelector))
    .some((element) => !element.closest('[hidden], [inert], [aria-hidden="true"]') && visibleRect(element)));
}

type CanvasConfig = Omit<NativeInkOverlayConfig, 'viewport' | 'exclusionRects' | 'modalOpen' | 'windowFocused' | 'enabled'> & {
  blocked: boolean;
};

function measureConfig(element: HTMLElement, { blocked, ...config }: CanvasConfig): NativeInkOverlayConfig {
  const doc = element.ownerDocument;
  const view = doc.defaultView!;
  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left), top = Math.max(0, rect.top);
  let right = Math.min(view.innerWidth, rect.right), bottom = Math.min(view.innerHeight, rect.bottom);
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = view.getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    if (style.overflowX && style.overflowX !== 'visible') {
      left = Math.max(left, bounds.left + parent.clientLeft);
      right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
    }
    if (style.overflowY && style.overflowY !== 'visible') {
      top = Math.max(top, bounds.top + parent.clientTop);
      bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
    }
  }
  const viewport = { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  const windowFocused = doc.visibilityState !== 'hidden' && doc.hasFocus();
  const modalOpen = blocked || hasOpenModalOrTextEditor(doc);
  const eligible = isNativeOverlayBrushEligible({ ...config.brush, enabled: true, windowFocused, modalOpen, spaceHeld: config.spaceHeld });
  return {
    ...config, enabled: true, windowFocused, modalOpen, viewport,
    camera: { ...config.camera, x: config.camera.x + rect.left - left, y: config.camera.y + rect.top - top },
    exclusionRects: eligible ? collectNativeOverlayExclusionRects(doc).filter((r) =>
      r.x < right && r.y < bottom && r.x + r.width > left && r.y + r.height > top) : [],
  };
}

type CommitStroke = (payload: NativeInkStrokePayload) => boolean | Promise<boolean>;
type Unlisten = () => void | Promise<void>;
interface Adapters {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  listen: (event: string, onStroke: (event: { payload: NativeInkStrokePayload }) => void) => Promise<Unlisten>;
  raf: (callback: FrameRequestCallback) => number;
  cancelRaf: (id: number) => void;
}

const defaultAdapters: Adapters = {
  invoke, listen,
  raf: (callback) => requestAnimationFrame(callback),
  cancelRaf: (id) => cancelAnimationFrame(id),
};

// Tauri owns one overlay per main window. Serialize teardown and setup when the active canvas changes.
let configureQueue = Promise.resolve();
function enqueueConfigure(update: () => Promise<void>) {
  configureQueue = configureQueue.then(update, update);
}

export class NativeInkOverlayController {
  private readonly adapters: Adapters;
  private stopped = false;
  private frame: number | undefined;
  private queued = false;
  private lastKey: string | undefined;
  private lastConfig?: NativeInkOverlayConfig;
  private targetId?: CanvasTargetId;
  private unlisten?: Unlisten;
  private readonly paintFrames = new Map<number, () => void>();

  constructor(private readonly options: {
    enabled: boolean;
    readConfig: () => NativeInkOverlayConfig;
    onCommitStroke: CommitStroke;
    onUnavailable?: () => void;
    adapters?: Partial<Adapters>;
  }) {
    this.adapters = { ...defaultAdapters, ...options.adapters };
  }

  refresh(immediate = false, force = false) {
    if (!this.options.enabled || this.stopped) return;
    if (force) this.lastKey = undefined;
    if (immediate) {
      if (this.frame !== undefined) this.adapters.cancelRaf(this.frame);
      this.frame = undefined;
      this.configure();
    } else if (this.frame === undefined) {
      this.frame = this.adapters.raf(() => {
        this.frame = undefined;
        this.configure();
      });
    }
  }

  private configure() {
    if (this.queued) return;
    this.queued = true;
    enqueueConfigure(async () => {
      this.queued = false;
      if (this.stopped) return;
      try {
        const config = this.options.readConfig();
        const key = JSON.stringify(config);
        if (key === this.lastKey) return;
        if (!this.unlisten) {
          const unlisten = await this.adapters.listen(NATIVE_INK_STROKE_COMPLETE_EVENT, ({ payload }) => { void this.commit(payload); });
          if (this.stopped) { await unlisten(); return; }
          this.unlisten = unlisten;
        }
        this.targetId = config.targetId;
        const status = await this.adapters.invoke('configure_native_ink_overlay', { config });
        if (!status || typeof status !== 'object' || !('supported' in status) || status.supported !== true) {
          this.unavailable();
          return;
        }
        this.lastConfig = config;
        this.lastKey = key;
      } catch {
        this.unavailable();
      }
    });
  }

  private waitForFrame(): Promise<void> {
    return new Promise((resolve) => {
      const id = this.adapters.raf(() => {
        this.paintFrames.delete(id);
        resolve();
      });
      this.paintFrames.set(id, resolve);
    });
  }

  private async commit(payload: NativeInkStrokePayload) {
    if (this.stopped || payload.cancelled || !payload.points.length || payload.targetId !== this.targetId) return;
    try {
      if (!await this.options.onCommitStroke(payload) || this.stopped) return;
      // Leave a browser paint opportunity between the two frame callbacks.
      await this.waitForFrame();
      if (this.stopped) return;
      await this.waitForFrame();
    } catch {
      return; // The native safety timeout clears an unpainted stroke.
    }
    if (this.stopped) return;
    try {
      await this.adapters.invoke('ack_native_ink_stroke', { strokeId: payload.strokeId });
    } catch {
      this.unavailable();
    }
  }

  private unavailable() {
    if (this.stopped) return;
    this.dispose();
    this.options.onUnavailable?.();
  }

  dispose() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.frame !== undefined) this.adapters.cancelRaf(this.frame);
    for (const [id, resolve] of this.paintFrames) {
      this.adapters.cancelRaf(id);
      resolve();
    }
    this.paintFrames.clear();
    if (this.unlisten) {
      const unlisten = this.unlisten;
      void Promise.resolve().then(unlisten).catch(() => {});
    }
    if (this.options.enabled) enqueueConfigure(async () => {
      if (this.lastConfig) {
        await this.adapters.invoke('configure_native_ink_overlay', { config: { ...this.lastConfig, enabled: false } }).catch(() => {});
      }
    });
  }
}

let nativeInkUnavailable = false;

export function useNativeInkOverlay(enabled: boolean, root: RefObject<HTMLDivElement | null>,
  readConfig: () => CanvasConfig, onCommitStroke: CommitStroke) {
  const controller = useRef<NativeInkOverlayController | null>(null);
  const read = useEffectEvent(readConfig);
  const commit = useEffectEvent(onCommitStroke);
  useLayoutEffect(() => {
    const element = root.current;
    if (!enabled || nativeInkUnavailable || !element || !isWindowsTauriDesktopRuntime() ||
      parsePopoutParams(window.location.search)) return;
    const doc = element.ownerDocument;
    const view = doc.defaultView!;
    const bridge = new NativeInkOverlayController({
      enabled, readConfig: () => measureConfig(element, read()), onCommitStroke: (payload) => commit(payload),
      onUnavailable: () => { nativeInkUnavailable = true; cleanup(); },
    });
    controller.current = bridge;
    const sync = () => bridge.refresh();
    const syncNow = () => bridge.refresh(true, true);
    const syncSpace = (event: KeyboardEvent) => { if (event.code === 'Space') queueMicrotask(() => bridge.refresh(true)); };
    const syncTransition = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(floatingUiSelector)) sync();
    };
    const resize = new ResizeObserver(sync);
    const mutation = new MutationObserver((records) => {
      if (records.some(({ target, type }) => type === 'childList' || (target instanceof Element &&
        (target.contains(element) || target.closest(floatingUiSelector))))) sync();
    });
    resize.observe(element);
    mutation.observe(doc.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'open', 'inert', 'aria-hidden', 'aria-modal', 'data-open'] });
    view.addEventListener('resize', sync);
    view.addEventListener('scroll', sync, true);
    view.addEventListener('focus', syncNow);
    view.addEventListener('blur', syncNow);
    view.addEventListener('keydown', syncSpace);
    view.addEventListener('keyup', syncSpace);
    view.addEventListener('pointerdown', sync, true);
    view.addEventListener('pointerup', sync, true);
    view.addEventListener('pointercancel', sync, true);
    doc.addEventListener('focusin', sync);
    doc.addEventListener('focusout', sync);
    doc.addEventListener('transitionend', syncTransition);
    doc.addEventListener('visibilitychange', syncNow);
    bridge.refresh(true);
    function cleanup() {
      controller.current = null;
      bridge.dispose();
      resize.disconnect();
      mutation.disconnect();
      view.removeEventListener('resize', sync);
      view.removeEventListener('scroll', sync, true);
      view.removeEventListener('focus', syncNow);
      view.removeEventListener('blur', syncNow);
      view.removeEventListener('keydown', syncSpace);
      view.removeEventListener('keyup', syncSpace);
      view.removeEventListener('pointerdown', sync, true);
      view.removeEventListener('pointerup', sync, true);
      view.removeEventListener('pointercancel', sync, true);
      doc.removeEventListener('focusin', sync);
      doc.removeEventListener('focusout', sync);
      doc.removeEventListener('transitionend', syncTransition);
      doc.removeEventListener('visibilitychange', syncNow);
    }
    return cleanup;
  }, [enabled, root]);
  useLayoutEffect(() => controller.current?.refresh());
  return controller;
}
