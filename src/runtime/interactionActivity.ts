import { isWritingFrozen, subscribeWritingFreeze } from './writingFreeze';

const cameraIdleMs = 250;
const listeners = new Set<() => void>();
let cameraTimer: ReturnType<typeof setTimeout> | undefined;
let lastCameraMotion = 0;

export function isInteractionActive(): boolean {
  return cameraTimer !== undefined || isWritingFrozen();
}

function checkCameraIdle(): void {
  const remaining = cameraIdleMs - (performance.now() - lastCameraMotion);
  if (remaining > 0) {
    cameraTimer = setTimeout(checkCameraIdle, remaining);
    return;
  }
  cameraTimer = undefined;
  for (const listener of listeners) listener();
}

export function markCameraActivity(): void {
  lastCameraMotion = performance.now();
  if (cameraTimer !== undefined) return;
  cameraTimer = setTimeout(checkCameraIdle, cameraIdleMs);
  for (const listener of listeners) listener();
}

export function subscribeInteractionActivity(listener: () => void): () => void {
  listeners.add(listener);
  const unsubscribeWriting = subscribeWritingFreeze(listener);
  return () => {
    listeners.delete(listener);
    unsubscribeWriting();
  };
}

export function waitForInteractionIdle(): Promise<void> {
  if (!isInteractionActive()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = subscribeInteractionActivity(() => {
      if (isInteractionActive()) return;
      unsubscribe();
      resolve();
    });
  });
}
