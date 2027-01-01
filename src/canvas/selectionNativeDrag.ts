import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const listeners = new Set<(active: boolean) => void>();
let active = false;
let generation = 0;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let nativeSubscriptionStarted = false;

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
  stagedId?: string;
  blob?: Blob;
  pngBase64?: string;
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
let pointerMoveInFlight = false;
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
  pointerMoveInFlight = true;
  void invoke('move_pointer_drag_preview', { ...options }).catch(() => undefined).finally(() => {
    pointerMoveInFlight = false;
    if (pendingPointerMove && pointerPreviewActive) {
      const latest = pendingPointerMove;
      pendingPointerMove = null;
      sendPointerMove(latest);
    }
  });
}

export async function beginPointerDragPreview(options: BeginPointerDragPreviewOptions): Promise<boolean> {
  if (!isTauri()) return false;
  const generation = ++pointerPreviewGeneration;
  beginNativeSelectionDrag();
  try {
    const { blob, ...request } = options;
    await queuePointerPreviewTransition(async () => invoke('begin_pointer_drag_preview', { request: {
      ...request,
      ...(!request.stagedId && blob ? { pngBase64: await blobBase64(blob) } : {}),
    } }));
    if (generation === pointerPreviewGeneration) pointerPreviewActive = true;
    return true;
  } catch {
    if (generation === pointerPreviewGeneration) endNativeSelectionDrag();
    return false;
  }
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
    return await queuePointerPreviewTransition(() => release
      ? invoke<DropScreenPoint | null>('end_pointer_drag_preview', { ...release })
      : invoke<DropScreenPoint | null>('end_pointer_drag_preview'));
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

export async function copyDragPngToClipboard(stagedId: string): Promise<void> {
  await invoke('copy_drag_png_to_clipboard', { stagedId });
}

interface NativeDragResponse extends Partial<DropScreenPoint> {
  status: 'dropped' | 'cancelled' | 'released' | 'busy' | 'unsupported';
  dropEffect?: number;
  stagedId?: string;
  overWebPane?: boolean;
}

async function blobBase64(blob: Blob): Promise<string> {
  const buffer = typeof blob.arrayBuffer === 'function'
    ? await blob.arrayBuffer()
    : await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => reader.result instanceof ArrayBuffer ? resolve(reader.result) : reject(new Error('Unable to read PNG blob'));
      reader.onerror = () => reject(reader.error ?? new Error('Unable to read PNG blob'));
      reader.readAsArrayBuffer(blob);
    });
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  const chunkSize = 0x7ffe;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)))));
  }
  return parts.join('');
}

async function copyPng(blob: Blob): Promise<void> {
  if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return;
  }
  throw new Error('Image clipboard is unavailable');
}

export async function stageSelectionNativeDrag(blob: Blob): Promise<StagedSelectionDrag | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<StagedSelectionDrag>('stage_native_selection_drag', { pngBase64: await blobBase64(blob) });
  } catch {
    return null;
  }
}

/** Starts an OS file drag when available and falls back to copying the PNG. */
export async function startSelectionNativeDrag(input: Blob | StartSelectionNativeDragOptions): Promise<'dropped' | 'dropped-webpane' | 'cancelled' | 'released' | 'copied'> {
  const options = input instanceof Blob ? { blob: input } : input;
  const { blob } = options;
  if (isTauri()) {
    beginNativeSelectionDrag();
    let result: NativeDragResponse | undefined;
    try {
      const request = {
        ...(options.stagedId ? { stagedId: options.stagedId } : { pngBase64: await blobBase64(blob) }),
        pointerType: options.pointerType,
        originScreenX: options.originScreenX,
        originScreenY: options.originScreenY,
        originClientX: options.originClientX,
        originClientY: options.originClientY,
        viewportWidth: options.viewportWidth,
        viewportHeight: options.viewportHeight,
        previewWidth: options.previewWidth,
        previewHeight: options.previewHeight,
        dpr: options.dpr,
      };
      result = await invoke<NativeDragResponse>('start_native_selection_drag', { request });
      if (result.status === 'dropped' || result.status === 'cancelled' || result.status === 'released') {
        const { screenX, screenY } = result;
        const stagedId = result.stagedId ?? options.stagedId;
        // An explicit cancellation has no release point and must never paste.
        if (stagedId && screenX !== undefined && screenY !== undefined && (result.overWebPane || result.status === 'cancelled' || !result.dropEffect)) {
          if (await dropPngIntoAnyWebPaneAtCursor({ stagedId, screenX, screenY })) return 'dropped-webpane';
        }
        return result.status;
      }
      if (result.status === 'busy') return 'cancelled';
    } catch (error) {
      if (result) throw error;
      // Browser clipboard remains available when native drag cannot start.
    } finally {
      endNativeSelectionDrag();
    }
  }
  await copyPng(blob);
  return 'copied';
}
