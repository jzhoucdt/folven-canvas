import { canvasMemoryGovernor, type MemoryPressureLevel } from '../runtime/canvasMemoryGovernor';
import { isWritingFrozen, subscribeWritingFreeze } from '../runtime/writingFreeze';

const CRITICAL_DPR_DELAY_MS = 1000;

export function canvasBackingDpr(width: number, height: number, deviceDpr: number, finite: boolean, canvasCount: number, pressure: MemoryPressureLevel = 'normal'): number {
  const pressureScale = pressure === 'critical' ? 0.25 : 1;
  const maxDpr = pressure === 'critical' ? Math.min(deviceDpr, 1) : deviceDpr;
  const pixelBudget = (finite ? 12_000_000 : 16_000_000) * pressureScale;
  const aggregateBudget = (finite ? 36_000_000 : 64_000_000) * pressureScale;
  const area = Math.max(1, width * height);
  return Math.min(maxDpr, Math.sqrt(pixelBudget / area),
    Math.sqrt(aggregateBudget / (area * Math.max(1, canvasCount))), 8192 / Math.max(1, width, height));
}

export function subscribeCanvasBackingDprPressure(onChange: (critical: boolean) => void, governor = canvasMemoryGovernor): () => void {
  let reduced = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const reconcile = () => {
    if (isWritingFrozen()) {
      cancel();
      return;
    }
    if (governor.getPressure() !== 'critical') {
      cancel();
      if (reduced) {
        reduced = false;
        onChange(false);
      }
      return;
    }
    if (reduced || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (isWritingFrozen() || governor.getPressure() !== 'critical') return;
      const { totalBytes, hardBudgetBytes } = governor.snapshot();
      if (totalBytes < hardBudgetBytes) {
        reconcile();
        return;
      }
      reduced = true;
      onChange(true);
    }, CRITICAL_DPR_DELAY_MS);
  };
  const unsubscribePressure = governor.subscribePressure(reconcile);
  const unsubscribeWriting = subscribeWritingFreeze(reconcile);
  reconcile();
  return () => {
    cancel();
    unsubscribePressure();
    unsubscribeWriting();
  };
}
