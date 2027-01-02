import { invoke, isTauri } from '@tauri-apps/api/core';

export type HostMemoryTier = 'compact' | 'standard' | 'high';
export interface HostMemoryInfo {
  totalBytes: number;
  availableBytes: number;
}

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const compactBudgets = {
  canvasSoftBytes: 220 * MiB, canvasHardBytes: 320 * MiB, geometryBytes: 48 * MiB,
  tilePixels: 12_000_000, globalTilePixels: 16_000_000, idleTilePixels: 6_000_000,
  pdfPixels: 16_000_000, idlePdfPixels: 6_000_000, pdfPagePixels: 4_000_000,
  workerStrokes: 16_384, workerGeometry: 1_024,
};
const fullBudgets = {
  canvasSoftBytes: 640 * MiB, canvasHardBytes: 896 * MiB, geometryBytes: 192 * MiB,
  tilePixels: 32_000_000, globalTilePixels: 64_000_000, idleTilePixels: 12_000_000,
  pdfPixels: 48_000_000, idlePdfPixels: 12_000_000, pdfPagePixels: 8_000_000,
  workerStrokes: 24_576, workerGeometry: 2_048,
};

declare global {
  interface Window { __FOLVEN_TEST_HOST_MEMORY_BYTES__?: number }
}

function testHostBytes(): number | undefined {
  if (typeof window === 'undefined') return undefined;
  const value = window.__FOLVEN_TEST_HOST_MEMORY_BYTES__;
  return value && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function resolveHostMemoryTier(totalBytes?: number, deviceMemory?: number): HostMemoryTier {
  if (totalBytes !== undefined && Number.isFinite(totalBytes) && totalBytes > 0) {
    return totalBytes <= 8.5 * GiB ? 'compact' : totalBytes <= 16.5 * GiB ? 'standard' : 'high';
  }
  if (deviceMemory && deviceMemory <= 4) return 'compact';
  return deviceMemory && deviceMemory > 8 ? 'high' : 'standard';
}

const deviceMemory = typeof navigator === 'undefined' ? undefined :
  (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
let tier = resolveHostMemoryTier(testHostBytes(), deviceMemory);
const listeners = new Set<(value: HostMemoryTier) => void>();

export function getHostMemoryTier(): HostMemoryTier {
  return tier;
}

export function getHostMemoryBudgets(value = tier): Readonly<typeof compactBudgets> {
  return value === 'compact' ? compactBudgets : fullBudgets;
}

export function applyHostMemoryTier(value: HostMemoryTier): void {
  if (value === tier) return;
  tier = value;
  for (const listener of listeners) listener(value);
}

export function applyHostMemoryInfo({ totalBytes }: HostMemoryInfo): void {
  if (Number.isFinite(totalBytes) && totalBytes > 0) applyHostMemoryTier(resolveHostMemoryTier(totalBytes));
}

export function subscribeHostMemoryTier(listener: (value: HostMemoryTier) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function initializeHostMemoryTier(): Promise<void> {
  const override = testHostBytes();
  if (override !== undefined) {
    applyHostMemoryInfo({ totalBytes: override, availableBytes: override });
  } else if (isTauri()) {
    try {
      applyHostMemoryInfo(await invoke<HostMemoryInfo>('get_host_memory_info'));
    } catch {
      // Keep the browser's initial estimate if the native query is unavailable.
    }
  }
}
