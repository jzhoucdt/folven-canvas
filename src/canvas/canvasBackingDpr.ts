export function canvasBackingDpr(width: number, height: number, deviceDpr: number, finite: boolean, canvasCount: number): number {
  const pixelBudget = finite ? 12_000_000 : 16_000_000;
  const aggregateBudget = finite ? 36_000_000 : 64_000_000;
  const area = Math.max(1, width * height);
  return Math.min(deviceDpr, Math.sqrt(pixelBudget / area),
    Math.sqrt(aggregateBudget / (area * Math.max(1, canvasCount))), 8192 / Math.max(1, width, height));
}
