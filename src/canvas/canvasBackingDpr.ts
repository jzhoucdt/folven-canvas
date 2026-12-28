import type { MemoryPressureLevel } from '../runtime/canvasMemoryGovernor';

export function canvasBackingDpr(
  width: number,
  height: number,
  deviceDpr: number,
  finite: boolean,
  canvasCount: number,
  pressure: MemoryPressureLevel = 'normal',
): number {
  const pressureScale = pressure === 'critical' ? 0.25 : pressure === 'high' ? 0.5 : 1;
  const maxDpr = pressure === 'critical' ? Math.min(deviceDpr, 1) : pressure === 'high' ? Math.min(deviceDpr, 1.5) : deviceDpr;
  const pixelBudget = (finite ? 12_000_000 : 16_000_000) * pressureScale;
  const aggregateBudget = (finite ? 36_000_000 : 64_000_000) * pressureScale;
  const area = Math.max(1, width * height);
  return Math.min(maxDpr, Math.sqrt(pixelBudget / area),
    Math.sqrt(aggregateBudget / (area * Math.max(1, canvasCount))), 8192 / Math.max(1, width, height));
}
