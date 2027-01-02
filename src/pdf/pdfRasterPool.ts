import { canvasMemoryGovernor, GPU_CANVAS_MEMORY_MULTIPLIER } from '../runtime/canvasMemoryGovernor';
import { getHostMemoryBudgets, subscribeHostMemoryTier } from '../runtime/hostMemoryTier';
import { isWritingFrozen, subscribeWritingFreeze } from '../runtime/writingFreeze';

export const MAX_PDF_RASTER_PIXELS = 8_000_000;
export const MAX_PDF_RASTER_EDGE = 8192;
export const MAX_PDF_RASTER_IN_FLIGHT = 2;
export const MAX_PDF_POOL_PIXELS = 48_000_000;
const RGBA_BYTES_PER_PIXEL = 4;
const GPU_BYTES_PER_PIXEL = RGBA_BYTES_PER_PIXEL * GPU_CANVAS_MEMORY_MULTIPLIER;

export enum PdfRasterPriority {
  CachedPreview = -1,
  Background = 0,
  Thumbnail,
  Detail,
  Overscan,
  Visible,
  FocusedPane,
  FocusedPage,
  Clip,
}

export interface PdfRasterSurface {
  priority: PdfRasterPriority;
}

type DisposeRaster = (evicted: boolean) => void;
interface RasterJob {
  pixels: number;
  priority: PdfRasterPriority;
  surface?: PdfRasterSurface;
  execute: () => Promise<void>;
}

interface RasterRequest<T> {
  pixels: number;
  priority: PdfRasterPriority;
  surface?: PdfRasterSurface;
  signal: AbortSignal;
  run: (signal: AbortSignal, retain: (dispose: DisposeRaster) => void) => Promise<T> | T;
}

export class PdfRasterPool {
  private readonly queue: RasterJob[] = [];
  private readonly active = new Set<RasterJob>();
  private readonly retained = new Map<PdfRasterSurface, { pixels: number; dispose: DisposeRaster }>();
  private pumpScheduled = false;
  private unsubscribeFreeze?: () => void;
  private pixelLimit: number;
  private replacementLimit: number;

  constructor(
    readonly maxInFlight: number,
    maxPixels: number,
    replacementPixels: number,
    private readonly scheduleIdleTrim?: () => void,
  ) {
    this.pixelLimit = maxPixels;
    this.replacementLimit = replacementPixels;
  }

  get maxPixels(): number { return this.pixelLimit; }
  get replacementPixels(): number { return this.replacementLimit; }

  setMaxPixels(maxPixels: number, replacementPixels = this.replacementLimit): void {
    const shrank = maxPixels < this.pixelLimit;
    this.pixelLimit = maxPixels;
    this.replacementLimit = replacementPixels;
    if (shrank) {
      const { inFlightPixels } = this.usage;
      this.evictToBytes(Math.max(0, maxPixels - Math.max(this.replacementPixels, inFlightPixels)) * RGBA_BYTES_PER_PIXEL);
    }
    this.wake();
  }

  get usage() {
    let retainedPixels = 0;
    let inFlightPixels = 0;
    for (const raster of this.retained.values()) retainedPixels += raster.pixels;
    for (const job of this.active) inFlightPixels += job.pixels;
    return {
      inFlight: this.active.size,
      queued: this.queue.length,
      retainedPixels,
      inFlightPixels,
      totalPixels: retainedPixels + inFlightPixels,
    };
  }

  setPriority(surface: PdfRasterSurface, priority: PdfRasterPriority) {
    const becameEvictable = surface.priority >= PdfRasterPriority.Visible && priority < PdfRasterPriority.Visible;
    surface.priority = priority;
    if (becameEvictable && this.retained.has(surface)) this.scheduleIdleTrim?.();
    this.wake();
  }

  release(surface: PdfRasterSurface) {
    this.drop(surface, false);
    this.wake();
  }

  transfer(from: PdfRasterSurface, to: PdfRasterSurface, dispose: DisposeRaster): boolean {
    const raster = this.retained.get(from);
    if (!raster) return false;
    if (from !== to) {
      this.drop(to, false);
      this.retained.delete(from);
    }
    this.retained.set(to, { pixels: raster.pixels, dispose });
    if (from.priority >= PdfRasterPriority.Visible && to.priority < PdfRasterPriority.Visible) {
      this.scheduleIdleTrim?.();
    }
    this.wake();
    return true;
  }

  schedule<T>({ pixels, priority, surface, signal, run }: RasterRequest<T>): { promise: Promise<T> } {
    const promise = new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(pixels) || pixels < 1 || pixels > this.maxPixels ||
        (surface && pixels > this.maxPixels - this.replacementPixels)) {
        throw new RangeError('PDF raster exceeds the pixel budget');
      }
      const job: RasterJob = { pixels, priority, surface, execute: async () => {
        signal.removeEventListener('abort', cancelQueued);
        try {
          signal.throwIfAborted();
          const result = await run(signal, retain);
          signal.throwIfAborted();
          resolve(result);
        } catch (error) {
          reject(error);
        } finally {
          this.active.delete(job);
          this.wake();
        }
      } };
      const retain = (dispose: DisposeRaster) => {
        signal.throwIfAborted();
        if (!surface || !job.pixels || !this.active.has(job)) throw new Error('No active PDF raster to retain');
        const grew = job.pixels > (this.retained.get(surface)?.pixels ?? 0);
        this.drop(surface, false);
        this.retained.set(surface, { pixels: job.pixels, dispose });
        job.pixels = 0;
        if (grew) this.scheduleIdleTrim?.();
      };
      const cancelQueued = () => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        reject(signal.reason);
        this.wake();
      };
      this.queue.push(job);
      signal.addEventListener('abort', cancelQueued, { once: true });
      this.wake();
    });
    return { promise };
  }

  evictToBytes(targetBytes: number, deadlineMs = Number.POSITIVE_INFINITY): number {
    const retainedBytes = this.usage.retainedPixels * RGBA_BYTES_PER_PIXEL;
    if (retainedBytes <= targetBytes) return 0;

    const activeSurfaces = new Set<PdfRasterSurface>();
    for (const running of this.active) {
      if (running.surface) activeSurfaces.add(running.surface);
    }

    const candidates: PdfRasterSurface[] = [];
    for (const surface of this.retained.keys()) {
      if (activeSurfaces.has(surface) || surface.priority >= PdfRasterPriority.Visible) continue;
      candidates.push(surface);
    }
    candidates.sort((a, b) => a.priority - b.priority);

    let freedBytes = 0;
    for (const surface of candidates) {
      if (retainedBytes - freedBytes <= targetBytes) break;
      if (performance.now() >= deadlineMs) break;
      const raster = this.retained.get(surface);
      if (!raster || surface.priority >= PdfRasterPriority.Visible) continue;
      this.drop(surface, true);
      freedBytes += raster.pixels * RGBA_BYTES_PER_PIXEL;
    }
    if (freedBytes > 0) this.wake();
    return freedBytes;
  }

  private drop(surface: PdfRasterSurface, evicted: boolean) {
    const raster = this.retained.get(surface);
    if (!raster) return;
    this.retained.delete(surface);
    raster.dispose(evicted);
  }

  private wake() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    // Collect requests and priority updates from the same React commit.
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private pump() {
    const priority = (job: RasterJob) => job.surface?.priority ?? job.priority;
    this.queue.sort((a, b) => priority(b) - priority(a));
    while (this.queue.length && this.active.size < this.maxInFlight) {
      const frozen = isWritingFrozen();
      const index = this.queue.findIndex((job) => {
        const current = priority(job);
        return (!frozen || current > PdfRasterPriority.Thumbnail) && this.makeRoom(job, current);
      });
      if (index < 0) break;
      const [job] = this.queue.splice(index, 1);
      this.active.add(job);
      void job.execute();
    }
    if (this.queue.length && isWritingFrozen()) {
      this.unsubscribeFreeze ??= subscribeWritingFreeze((frozen) => {
        if (!frozen) this.wake();
      });
    } else {
      this.unsubscribeFreeze?.();
      this.unsubscribeFreeze = undefined;
    }
  }

  private makeRoom(job: RasterJob, priority: PdfRasterPriority) {
    if (priority <= PdfRasterPriority.Thumbnail && this.maxInFlight > 1 &&
      [...this.active].some((running) => running.priority <= PdfRasterPriority.Thumbnail)) return false;
    const activeSurfaces = new Set<PdfRasterSurface>();
    let pendingGrowth = 0;
    const growth = (candidate: RasterJob, surface: PdfRasterSurface) =>
      Math.max(0, candidate.pixels - (this.retained.get(surface)?.pixels ?? 0));
    for (const running of this.active) {
      if (!running.surface) continue;
      if (running.surface === job.surface) return false;
      activeSurfaces.add(running.surface);
      pendingGrowth += growth(running, running.surface);
    }
    const { totalPixels, retainedPixels } = this.usage;
    // Keep room for one new full-size raster even when the display cache is full.
    const displayOverflow = job.surface ? retainedPixels + pendingGrowth + growth(job, job.surface) -
      (this.maxPixels - this.replacementPixels) : 0;
    let needed = Math.max(totalPixels + job.pixels - this.maxPixels, displayOverflow);
    if (needed <= 0) return true;

    const candidates: Array<{ surface: PdfRasterSurface; pixels: number }> = [];
    for (const [surface, raster] of this.retained) {
      if (surface === job.surface || activeSurfaces.has(surface) ||
        surface.priority >= PdfRasterPriority.Visible || surface.priority >= priority) continue;
      candidates.push({ surface, pixels: raster.pixels });
    }
    candidates.sort((a, b) => a.surface.priority - b.surface.priority);

    const victims: PdfRasterSurface[] = [];
    for (const candidate of candidates) {
      victims.push(candidate.surface);
      needed -= candidate.pixels;
      if (needed <= 0) break;
    }
    if (needed > 0) return false;
    for (const victim of victims) this.drop(victim, true);
    return true;
  }
}

export const pdfRasterPool = new PdfRasterPool(
  MAX_PDF_RASTER_IN_FLIGHT,
  getHostMemoryBudgets().pdfPixels,
  getHostMemoryBudgets().pdfPagePixels,
  () => {
    if (pdfRasterPool.usage.retainedPixels > getHostMemoryBudgets().idlePdfPixels) canvasMemoryGovernor.scheduleIdleTrim();
  },
);
subscribeHostMemoryTier((tier) => {
  const { pdfPixels, pdfPagePixels } = getHostMemoryBudgets(tier);
  pdfRasterPool.setMaxPixels(pdfPixels, pdfPagePixels);
  canvasMemoryGovernor.scheduleIdleTrim();
});

function evictPdfRastersToBytes(targetBytes: number, deadlineMs: number): number {
  return pdfRasterPool.evictToBytes(targetBytes / GPU_CANVAS_MEMORY_MULTIPLIER, deadlineMs)
    * GPU_CANVAS_MEMORY_MULTIPLIER;
}

canvasMemoryGovernor.register({
  id: 'pdf-raster-pool',
  tier: 2,
  getBytes: () => pdfRasterPool.usage.totalPixels * GPU_BYTES_PER_PIXEL,
  idleTrim: {
    get targetBytes() { return getHostMemoryBudgets().idlePdfPixels * GPU_BYTES_PER_PIXEL; },
    evictToBytes: evictPdfRastersToBytes,
  },
  evict: (targetReductionBytes, _pressure, deadlineMs) => {
    const retainedBytes = pdfRasterPool.usage.retainedPixels * GPU_BYTES_PER_PIXEL;
    return evictPdfRastersToBytes(Math.max(0, retainedBytes - targetReductionBytes), deadlineMs);
  },
});

export function pdfRasterSize(width: number, height: number, dpr: number, pixelLimit = MAX_PDF_RASTER_PIXELS) {
  const density = Math.min(Math.max(1, dpr || 1), MAX_PDF_RASTER_EDGE / Math.max(width, height, 1),
    Math.sqrt(pixelLimit / Math.max(1, width * height)));
  const extent = (length: number, scale: number) => Math.min(MAX_PDF_RASTER_EDGE, Math.max(1, Math.ceil(length * scale)));
  const fits = (scale: number) => extent(width, scale) * extent(height, scale) <= pixelLimit;
  let scale = density;
  if (!fits(scale)) {
    // Test the rounded dimensions while preserving a single uniform render scale.
    scale = 0;
    let upper = density;
    for (let step = 0; step < 24; step++) {
      const middle = (scale + upper) / 2;
      if (fits(middle)) scale = middle;
      else upper = middle;
    }
  }
  return { width: extent(width, scale), height: extent(height, scale), density: scale };
}
