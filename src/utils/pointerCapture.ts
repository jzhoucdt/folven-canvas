export interface PointerCaptureTarget {
  setPointerCapture?: (pointerId: number) => void;
  releasePointerCapture?: (pointerId: number) => void;
  hasPointerCapture?: (pointerId: number) => boolean;
}

/**
 * Safely captures a pointer on an element, guarding against missing APIs
 * and browser exceptions (e.g., NotFoundError on Safari / WebViews when a
 * pointer is synthetic, cancelled, or already ended).
 */
export function capturePointerSafely(
  target: PointerCaptureTarget | null | undefined,
  pointerId: number,
): boolean {
  if (!target || typeof target.setPointerCapture !== 'function') return false;
  try {
    target.setPointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely releases pointer capture on an element, checking hasPointerCapture
 * when available and guarding against browser exceptions.
 */
export function releasePointerSafely(
  target: PointerCaptureTarget | null | undefined,
  pointerId: number,
): boolean {
  if (!target || typeof target.releasePointerCapture !== 'function') return false;
  try {
    if (typeof target.hasPointerCapture === 'function' && !target.hasPointerCapture(pointerId)) {
      return false;
    }
    target.releasePointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}
