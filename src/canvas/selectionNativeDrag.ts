import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { readBlobBytes, validateSelectionPng } from './selectionPngValidation';

const listeners = new Set<(active: boolean) => void>();
let active = false;
let generation = 0;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let nativeSubscriptionStarted = false;
let nativeMouseDragId: string | null = null;

function publish(next: boolean) {
  if (active === next) return;
  active = next;
  listeners.forEach((listener) => listener(active));
}

function beginNativeSelectionDrag() {
  generation += 1;
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  publish(true);
}

function endNativeSelectionDrag() {
  const settledGeneration = ++generation;
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    if (generation === settledGeneration) publish(false);
    settleTimer = null;
  }, 300);
}

export function isNativeSelectionDragActive(): boolean {
  return active;
}

export function subscribeNativeSelectionDrag(listener: (active: boolean) => void): () => void {
  listeners.add(listener);
  listener(active);
  if (!nativeSubscriptionStarted && isTauri()) {
    nativeSubscriptionStarted = true;
    try {
      void listen<boolean>('inkos://native-selection-drag-state', (event) => {
        if (event.payload) beginNativeSelectionDrag();
        else endNativeSelectionDrag();
      }).catch(() => {
        nativeSubscriptionStarted = false;
      });
    } catch {
      nativeSubscriptionStarted = false;
    }
  }
  return () => listeners.delete(listener);
}

export function resetNativeSelectionDragStateForTests() {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  generation += 1;
  active = false;
  listeners.forEach((listener) => listener(false));
}

export interface StagedSelectionDrag {
  stagedId: string;
  path: string;
}

export interface StartSelectionNativeDragOptions {
  blob: Blob;
  isCurrent: () => boolean;
  onStart?: () => void;
  stagedId?: string;
  pointerType?: 'mouse' | 'pen' | 'touch';
  originScreenX?: number;
  originScreenY?: number;
  originClientX?: number;
  originClientY?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  previewWidth?: number;
  previewHeight?: number;
  dpr?: number;
}

export interface BeginPointerDragPreviewOptions {
  isCurrent: () => boolean;
  stagedId?: string;
  blob?: Blob;
  clientX: number;
  clientY: number;
  originClientX?: number;
  originClientY?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  previewWidth?: number;
  previewHeight?: number;
  dpr?: number;
}

export interface MovePointerDragPreviewOptions {
  clientX: number;
  clientY: number;
  viewportWidth?: number;
  viewportHeight?: number;
  dpr?: number;
}

interface DropScreenPoint {
  screenX: number;
  screenY: number;
}

let pointerMoveFrame = 0;
let pointerMoveInFlight: Promise<void> | null = null;
let pendingPointerMove: MovePointerDragPreviewOptions | null = null;
let pointerPreviewActive = false;
let pointerPreviewGeneration = 0;
let pointerPreviewTransition = Promise.resolve();

function queuePointerPreviewTransition<T>(transition: () => Promise<T>): Promise<T> {
  const pending = pointerPreviewTransition.then(transition);
  pointerPreviewTransition = pending.then(() => undefined, () => undefined);
  return pending;
}

function sendPointerMove(options: MovePointerDragPreviewOptions): void {
  pointerMoveInFlight = invoke<void>('move_pointer_drag_preview', { ...options }).catch(() => undefined).finally(() => {
    pointerMoveInFlight = null;
    if (pendingPointerMove && pointerPreviewActive) {
      const latest = pendingPointerMove;
      pendingPointerMove = null;
      sendPointerMove(latest);
    }
  });
}

export async function beginPointerDragPreview(options: BeginPointerDragPreviewOptions): Promise<boolean> {
  const { blob, isCurrent, ...request } = options;
  if (!isTauri() || !isCurrent()) return false;
  const generation = ++pointerPreviewGeneration;
  return queuePointerPreviewTransition(async () => {
    if (generation !== pointerPreviewGeneration || !isCurrent()) return false;
    try {
      const pngBase64 = !request.stagedId && blob ? await validatedBlobBase64(blob) : undefined;
      if (generation !== pointerPreviewGeneration || !isCurrent()) return false;
      beginNativeSelectionDrag();
      await invoke('begin_pointer_drag_preview', { request: { ...request, ...(pngBase64 ? { pngBase64 } : {}) } });
      if (generation === pointerPreviewGeneration) pointerPreviewActive = true;
      return true;
    } catch {
      if (generation === pointerPreviewGeneration) endNativeSelectionDrag();
      return false;
    }
  });
}

/** Coalesces pen and touch updates to one scheduled or in-flight IPC call. */
export function movePointerDragPreview(options: MovePointerDragPreviewOptions): void {
  if (!pointerPreviewActive) return;
  pendingPointerMove = options;
  if (pointerMoveFrame || pointerMoveInFlight) return;
  pointerMoveFrame = requestAnimationFrame(() => {
    pointerMoveFrame = 0;
    if (pointerMoveInFlight || !pendingPointerMove || !pointerPreviewActive) return;
    const latest = pendingPointerMove;
    pendingPointerMove = null;
    sendPointerMove(latest);
  });
}

export async function endPointerDragPreview(release?: MovePointerDragPreviewOptions): Promise<DropScreenPoint | null> {
  const generation = ++pointerPreviewGeneration;
  pointerPreviewActive = false;
  if (pointerMoveFrame) cancelAnimationFrame(pointerMoveFrame);
  pointerMoveFrame = 0;
  pendingPointerMove = null;
  try {
    if (!isTauri()) return null;
    return await queuePointerPreviewTransition(async () => {
      if (pointerMoveInFlight) await pointerMoveInFlight;
      return release && generation === pointerPreviewGeneration
        ? invoke<DropScreenPoint | null>('end_pointer_drag_preview', { ...release })
        : invoke<DropScreenPoint | null>('end_pointer_drag_preview');
    });
  } finally {
    if (generation === pointerPreviewGeneration) endNativeSelectionDrag();
  }
}

export async function dropPngIntoWebPane(options: { label: string; stagedId: string; localX: number; localY: number }): Promise<void> {
  await invoke('drop_png_into_web_pane', options);
}

export async function dropPngIntoAnyWebPaneAtCursor(options: { stagedId: string; screenX?: number; screenY?: number }): Promise<boolean> {
  if (!isTauri()) return false;
  return invoke<boolean>('drop_png_into_any_web_pane_at_cursor', options);
}

export async function copyDragPngToClipboard(stagedId: string, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent() || !document.hasFocus() || document.visibilityState !== 'visible') throw new Error('Selection release has ended');
  await invoke('copy_drag_png_to_clipboard', { stagedId });
}

export async function cancelNativeSelectionDrag(): Promise<void> {
  if (nativeMouseDragId && isTauri()) await invoke('cancel_native_selection_drag', { requestId: nativeMouseDragId });
}

interface NativeDragResponse extends Partial<DropScreenPoint> {
  status: 'dropped' | 'cancelled' | 'released' | 'busy' | 'unsupported';
  dropEffect?: number;
  stagedId?: string;
  overWebPane?: boolean;
}

async function validatedBlobBase64(blob: Blob): Promise<string> {
  await validateSelectionPng(blob);
  const bytes = new Uint8Array(await readBlobBytes(blob));
  const parts: string[] = [];
  const chunkSize = 0x7ffe;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)))));
  }
  return parts.join('');
}

export async function copyVerifiedDragPngToClipboard(blob: Blob, isCurrent: () => boolean): Promise<void> {
  await validateSelectionPng(blob);
  if (!isCurrent() || !document.hasFocus() || document.visibilityState !== 'visible') throw new Error('Selection release has ended');
  if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return;
  }
  throw new Error('Image clipboard is unavailable');
}

export async function stageSelectionNativeDrag(blob: Blob, isCurrent?: () => boolean): Promise<StagedSelectionDrag | null> {
  if (!isTauri() || isCurrent?.() === false) return null;
  try {
    const pngBase64 = await validatedBlobBase64(blob);
    if (isCurrent?.() === false) return null;
    return await invoke<StagedSelectionDrag>('stage_native_selection_drag', { pngBase64 });
  } catch {
    return null;
  }
}

export async function startSelectionNativeDrag(options: StartSelectionNativeDragOptions): Promise<'dropped' | 'dropped-webpane' | 'cancelled' | 'released'> {
  const { blob, isCurrent, onStart, stagedId: requestedStagedId, ...metadata } = options;
  if (!isTauri() || !isCurrent() || nativeMouseDragId) return 'cancelled';
  let requestId: string | undefined;
  try {
    const payload = requestedStagedId ? { stagedId: requestedStagedId } : { pngBase64: await validatedBlobBase64(blob) };
    if (!isCurrent() || nativeMouseDragId) return 'cancelled';
    requestId = crypto.randomUUID();
    nativeMouseDragId = requestId;
    onStart?.();
    beginNativeSelectionDrag();
    const result = await invoke<NativeDragResponse>('start_native_selection_drag', { requestId, request: { ...payload, ...metadata } });
    if (!isCurrent() || result.status === 'busy' || result.status === 'unsupported') return 'cancelled';

    const { screenX, screenY } = result;
    const stagedId = result.stagedId ?? requestedStagedId;
    // A native release may target an embedded browser that cannot consume the OLE file directly.
    if (stagedId && screenX !== undefined && screenY !== undefined && Number.isFinite(screenX) && Number.isFinite(screenY) &&
      (result.overWebPane || result.status === 'cancelled' || !result.dropEffect) &&
      await dropPngIntoAnyWebPaneAtCursor({ stagedId, screenX, screenY })) return 'dropped-webpane';
    return result.status;
  } catch {
    return 'cancelled';
  } finally {
    if (requestId) {
      nativeMouseDragId = null;
      endNativeSelectionDrag();
    }
  }
}
