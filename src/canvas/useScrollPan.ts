import { useEffect, useRef } from 'react';
import type { PointerEvent, RefObject } from 'react';
import { useInkStore } from '../store/useInkStore';
import { createCameraMotionController, createVelocitySampler, type CameraMotionController } from './cameraMotion';
import { isEditing } from './canvasInteraction';
import { scrollToInstant } from '../utils/domCompat';
import { isPresentationLocked } from './collabViewport';

interface ScrollPanStart {
  clientX: number;
  clientY: number;
  lastClientX: number;
  lastClientY: number;
  scrollLeft: number;
  scrollTop: number;
}

export function scrollPanPosition(start: Pick<ScrollPanStart, 'clientX' | 'clientY' | 'scrollLeft' | 'scrollTop'>, clientX: number, clientY: number) {
  return {
    left: Math.max(0, start.scrollLeft - (clientX - start.clientX)),
    top: Math.max(0, start.scrollTop - (clientY - start.clientY)),
  };
}

export function useScrollPan(pane: RefObject<HTMLDivElement | null>, isPanning: RefObject<boolean>, {
  documentId, onStart, onMove, onEnd,
}: { documentId: string; onStart(): void; onMove(): void; onEnd(): void }) {
  const tool = useInkStore((state) => state.activeTool);
  const previewing = useInkStore((state) => {
    const preview = state.timeMachinePreview;
    return Boolean(preview && (preview.workspaceId === documentId ||
      state.documents.some((doc) => doc.id === documentId && doc.parentWorkspaceId === preview.workspaceId)));
  });
  const spaceHeld = useRef(false);
  const drag = useRef<(ScrollPanStart & { pointerId: number }) | null>(null);
  const finishRef = useRef<(element: HTMLDivElement, shouldCoast?: boolean) => void>(() => undefined);
  const callbacksRef = useRef({ onStart, onMove, onEnd });
  callbacksRef.current = { onStart, onMove, onEnd };
  const velocityRef = useRef(createVelocitySampler());
  const motionRef = useRef<CameraMotionController | null>(null);

  if (!motionRef.current) {
    motionRef.current = createCameraMotionController({
      read: () => {
        const element = pane.current;
        return { x: element?.scrollLeft ?? 0, y: element?.scrollTop ?? 0, zoom: 1 };
      },
      apply: (camera) => {
        const element = pane.current;
        if (!element) return { x: 0, y: 0, zoom: 1 };
        if (isPresentationLocked()) return { x: element.scrollLeft, y: element.scrollTop, zoom: 1 };
        const maxLeft = element.scrollWidth - element.clientWidth;
        const maxTop = element.scrollHeight - element.clientHeight;
        const nextLeft = maxLeft > 0 ? Math.max(0, Math.min(maxLeft, camera.x)) : Math.max(0, camera.x);
        const nextTop = maxTop > 0 ? Math.max(0, Math.min(maxTop, camera.y)) : Math.max(0, camera.y);
        element.scrollLeft = nextLeft;
        element.scrollTop = nextTop;
        callbacksRef.current.onMove();
        return { x: element.scrollLeft, y: element.scrollTop, zoom: 1 };
      },
    });
  }

  function finish(element: HTMLDivElement, shouldCoast = false) {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    isPanning.current = false;
    element.style.scrollBehavior = '';
    delete element.dataset.panning;
    try { element.releasePointerCapture?.(current.pointerId); } catch { /* Capture may already be lost. */ }
    if (shouldCoast) {
      const { vx, vy } = velocityRef.current.velocity(performance.now());
      const coasted = motionRef.current?.coast(vx, vy, {
        onSettle: () => callbacksRef.current.onEnd(),
        onCancel: () => callbacksRef.current.onEnd(),
      });
      if (coasted) return;
    }
    onEnd();
  }
  finishRef.current = finish;

  useEffect(() => {
    const element = pane.current;
    if (!element) return;
    const cancelCoast = () => motionRef.current?.cancel();
    const passive = { passive: true } as AddEventListenerOptions;
    element.addEventListener('wheel', cancelCoast, passive);
    element.addEventListener('pointerdown', cancelCoast, { capture: true, passive: true });
    element.addEventListener('touchstart', cancelCoast, { capture: true, passive: true });
    element.addEventListener('keydown', cancelCoast, passive);
    return () => {
      element.removeEventListener('wheel', cancelCoast);
      element.removeEventListener('pointerdown', cancelCoast, true);
      element.removeEventListener('touchstart', cancelCoast, true);
      element.removeEventListener('keydown', cancelCoast);
      motionRef.current?.dispose();
    };
  }, [pane]);

  useEffect(() => {
    const element = pane.current;
    if (!element) return;
    function syncCursor() {
      element!.toggleAttribute('data-pan-ready', spaceHeld.current || useInkStore.getState().activeTool === 'pan');
    }
    function keydown(event: KeyboardEvent) {
      if (event.code !== 'Space' || event.isComposing || isEditing(event.target) ||
        (event.target instanceof HTMLElement && event.target.closest('button, a')) ||
        document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      spaceHeld.current = true;
      syncCursor();
    }
    function releaseSpace() {
      spaceHeld.current = false;
      syncCursor();
    }
    function keyup(event: KeyboardEvent) {
      if (event.code === 'Space') releaseSpace();
    }
    function blur() {
      releaseSpace();
      motionRef.current?.cancel();
      finishRef.current(element!, false);
    }
    syncCursor();
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', blur);
    };
  }, [pane, tool]);

  function down(event: PointerEvent<HTMLDivElement>) {
    motionRef.current?.cancel();
    if (previewing && event.target instanceof Element &&
      event.target.closest('button, a, input, textarea, select, [contenteditable], [role="textbox"], [role="separator"]')) return;
    if (drag.current || !((event.pointerType === 'mouse' && event.button === 1) ||
      ((spaceHeld.current || useInkStore.getState().activeTool === 'pan' ||
        (previewing && event.pointerType !== 'touch')) && event.button === 0))) return;
    event.preventDefault();
    event.stopPropagation();
    if (isPresentationLocked()) return;
    const element = event.currentTarget;
    const { scrollLeft, scrollTop } = element;
    drag.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      scrollLeft,
      scrollTop,
    };
    velocityRef.current.reset(performance.now());
    onStart();
    isPanning.current = true;
    element.style.scrollBehavior = 'auto';
    element.dataset.panning = 'true';
    scrollToInstant(element, scrollLeft, scrollTop);
    try { element.setPointerCapture?.(event.pointerId); } catch { /* Capture can fail if the pointer ended. */ }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    if (isPresentationLocked()) {
      finish(event.currentTarget);
      return;
    }
    const dx = -(event.clientX - current.lastClientX);
    const dy = -(event.clientY - current.lastClientY);
    current.lastClientX = event.clientX;
    current.lastClientY = event.clientY;
    velocityRef.current.push(dx, dy, performance.now());
    const { left, top } = scrollPanPosition(current, event.clientX, event.clientY);
    event.currentTarget.scrollLeft = left;
    event.currentTarget.scrollTop = top;
    onMove();
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== drag.current?.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    finish(event.currentTarget, event.type === 'pointerup' && !isPresentationLocked());
  }

  return {
    'data-preview-pan': previewing || undefined,
    onPointerDownCapture: down,
    onPointerMoveCapture: move,
    onPointerUpCapture: end,
    onPointerCancelCapture: end,
    onLostPointerCapture: end,
  };
}
