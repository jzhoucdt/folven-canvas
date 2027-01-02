import { afterEach, describe, expect, it, vi } from 'vitest';
import { canvasMemoryGovernor } from '../../runtime/canvasMemoryGovernor';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { MAX_PDF_RASTER_EDGE, MAX_PDF_RASTER_PIXELS, pdfRasterPool, PdfRasterPool, PdfRasterPriority, pdfRasterSize } from '../pdfRasterPool';

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));
const newSignal = () => new AbortController().signal;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => { resolve = finish; });
  return { promise, resolve };
}

describe('PDF raster pool', () => {
  afterEach(() => {
    resetWritingFreezeForTest();
    vi.useRealTimers();
  });

  it('evicts hidden rasters immediately when the pool budget shrinks and keeps visible pages', async () => {
    const pool = new PdfRasterPool(2, 24, 4);
    const visible = { priority: PdfRasterPriority.Visible };
    const hidden = { priority: PdfRasterPriority.Visible };
    const disposeVisible = vi.fn();
    const disposeHidden = vi.fn();
    for (const [surface, dispose] of [[visible, disposeVisible], [hidden, disposeHidden]] as const) {
      await pool.schedule({ pixels: 6, priority: surface.priority, surface, signal: newSignal(),
        run: (_, retain) => retain(dispose) }).promise;
    }
    pool.setPriority(hidden, PdfRasterPriority.Background);
    pool.setMaxPixels(12);
    expect(pool.usage.retainedPixels).toBe(6);
    expect(disposeHidden).toHaveBeenCalledWith(true);
    expect(disposeVisible).not.toHaveBeenCalled();
  });

  it('fits adjacent high-DPR pages and a replacement in the compact pixel budget', async () => {
    const pool = new PdfRasterPool(2, 16_000_000, 4_000_000);
    const { width, height } = pdfRasterSize(2400, 3200, 2, pool.replacementPixels);
    const renderPage = (surface: { priority: PdfRasterPriority }) => pool.schedule({
      pixels: width * height, priority: surface.priority, surface, signal: newSignal(),
      run: (_, retain) => retain(() => undefined),
    }).promise;
    const page = { priority: PdfRasterPriority.FocusedPage };
    await Promise.all([renderPage(page), renderPage({ priority: PdfRasterPriority.Visible })]);
    await renderPage(page);
    expect(pool.usage.retainedPixels).toBe(2 * width * height);
    expect(pool.usage.totalPixels).toBeLessThanOrEqual(8_000_000);
  });

  it('holds only background and thumbnail jobs without reserving pixels and wakes after cooldown', async () => {
    vi.useFakeTimers();
    const pool = new PdfRasterPool(2, 12, 4);
    const order: PdfRasterPriority[] = [];
    const enqueue = (priority: PdfRasterPriority) => pool.schedule({
      priority, pixels: 4, signal: newSignal(), run: () => order.push(priority),
    }).promise;
    enterWritingFreeze();
    const background = enqueue(PdfRasterPriority.Background);
    const thumbnail = enqueue(PdfRasterPriority.Thumbnail);
    const interactive = [PdfRasterPriority.Clip, PdfRasterPriority.FocusedPage, PdfRasterPriority.FocusedPane,
      PdfRasterPriority.Visible, PdfRasterPriority.Overscan, PdfRasterPriority.Detail];
    await Promise.all(interactive.map(enqueue));
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(499);
    expect(order).toEqual(interactive);
    expect(pool.usage).toMatchObject({ queued: 2, inFlight: 0, totalPixels: 0 });
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([background, thumbnail]);
    expect(order).toEqual([...interactive, PdfRasterPriority.Thumbnail, PdfRasterPriority.Background]);
  });

  it('rechecks effective priority, cancellation and refreeze before dispatch', async () => {
    const pool = new PdfRasterPool(1, 12, 4);
    const controller = new AbortController();
    const surface = { priority: PdfRasterPriority.Visible };
    const run = vi.fn();
    enterWritingFreeze();
    const promoted = pool.schedule({ priority: surface.priority, surface, pixels: 4, signal: newSignal(), run });
    pool.setPriority(surface, PdfRasterPriority.Thumbnail);
    const aborted = pool.schedule({ priority: PdfRasterPriority.Background, pixels: 4, signal: controller.signal, run });
    await tick();
    exitWritingFreeze(0);
    enterWritingFreeze();
    await tick();
    expect(run).not.toHaveBeenCalled();
    pool.setPriority(surface, PdfRasterPriority.Visible);
    await promoted.promise;
    controller.abort();
    await expect(aborted.promise).rejects.toBe(controller.signal.reason);
    exitWritingFreeze(0);
    await tick();
    expect(run).toHaveBeenCalledOnce();
    expect(pool.usage.queued).toBe(0);
  });

  it('bounds both active tasks and pixel reservations, including retained rasters', async () => {
    const pool = new PdfRasterPool(2, 12, 4);
    const surface = { priority: PdfRasterPriority.Visible };
    await pool.schedule({ pixels: 4, surface, priority: surface.priority, signal: newSignal(),
      run: (_, retain) => retain(() => undefined) }).promise;

    const first = deferred();
    const second = deferred();
    const third = deferred();
    const enqueue = (pixels: number, run: () => Promise<void>) =>
      pool.schedule({ pixels, priority: PdfRasterPriority.Visible, signal: newSignal(), run }).promise;
    const jobs = [enqueue(6, () => first.promise), enqueue(4, () => second.promise), enqueue(2, () => third.promise)];
    await tick();
    expect(pool.usage).toEqual({ inFlight: 2, queued: 1, retainedPixels: 4, inFlightPixels: 8, totalPixels: 12 });

    first.resolve();
    await jobs[0];
    await tick();
    expect(pool.usage).toMatchObject({ inFlight: 2, queued: 0, totalPixels: 10 });
    second.resolve();
    third.resolve();
    await Promise.all(jobs);
    pool.release(surface);
    expect(pool.usage).toEqual({ inFlight: 0, queued: 0, retainedPixels: 0, inFlightPixels: 0, totalPixels: 0 });
  });

  it('updates queued priorities and evicts retained offscreen pixels for visible work', async () => {
    const pool = new PdfRasterPool(1, 10, 2);
    const offscreen = { priority: PdfRasterPriority.Overscan };
    const order: string[] = [];
    await pool.schedule({ pixels: 6, surface: offscreen, priority: offscreen.priority, signal: newSignal(),
      run: (_, retain) => retain((evicted) => { if (evicted) order.push('evict'); }) }).promise;

    const backlog = ['overscan', 'visible', 'focus'].map((name) => {
      const surface = { priority: name === 'visible' ? PdfRasterPriority.Visible : PdfRasterPriority.Overscan };
      const { promise } = pool.schedule({ pixels: 4, surface, priority: surface.priority, signal: newSignal(),
        run: () => { order.push(name); } });
      if (name === 'focus') pool.setPriority(surface, PdfRasterPriority.FocusedPage);
      return promise;
    });
    await Promise.all(backlog);
    expect(order).toEqual(['evict', 'focus', 'visible', 'overscan']);
  });

  it.each([
    [PdfRasterPriority.Detail, PdfRasterPriority.Overscan],
    [PdfRasterPriority.Detail, PdfRasterPriority.Visible],
    [PdfRasterPriority.Detail, PdfRasterPriority.FocusedPane],
    [PdfRasterPriority.Detail, PdfRasterPriority.FocusedPage],
    [PdfRasterPriority.Clip, PdfRasterPriority.Visible],
    [PdfRasterPriority.Clip, PdfRasterPriority.FocusedPane],
    [PdfRasterPriority.Clip, PdfRasterPriority.FocusedPage],
  ])('blocks priority %s from evicting a priority %s base raster', async (priority, basePriority) => {
    const pool = new PdfRasterPool(1, 10, 2);
    const base = { priority: basePriority };
    const disposeBase = vi.fn();
    await pool.schedule({ pixels: 8, surface: base, priority: basePriority, signal: newSignal(),
      run: (_, retain) => retain(disposeBase) }).promise;

    const controller = new AbortController();
    const surface = priority === PdfRasterPriority.Detail ? { priority } : undefined;
    const run = vi.fn();
    const { promise } = pool.schedule({ pixels: 4, surface, priority, signal: controller.signal, run });
    await tick();
    expect(pool.usage).toMatchObject({ queued: 1, inFlight: 0, retainedPixels: 8 });
    expect(run).not.toHaveBeenCalled();
    expect(disposeBase).not.toHaveBeenCalled();

    controller.abort();
    await expect(promise).rejects.toBe(controller.signal.reason);
    pool.release(base);
  });

  it.each([PdfRasterPriority.Overscan, PdfRasterPriority.Visible, PdfRasterPriority.FocusedPage])(
    'evicts detail first and keeps the base raster visible while rendering its priority %s replacement', async (priority) => {
      const pool = new PdfRasterPool(2, 14, 4);
      const base = { priority };
      const overscan = { priority: PdfRasterPriority.Overscan };
      const detail = { priority: PdfRasterPriority.Detail };
      const disposeBase = vi.fn();
      const disposeOverscan = vi.fn();
      const disposeDetail = vi.fn();
      await pool.schedule({ pixels: 4, surface: base, priority, signal: newSignal(),
        run: (_, retain) => retain(disposeBase) }).promise;
      await pool.schedule({ pixels: 3, surface: overscan, priority: overscan.priority, signal: newSignal(),
        run: (_, retain) => retain(disposeOverscan) }).promise;
      await pool.schedule({ pixels: 3, surface: detail, priority: detail.priority, signal: newSignal(),
        run: (_, retain) => retain(disposeDetail) }).promise;

      const gate = deferred();
      const disposeReplacement = vi.fn();
      const { promise } = pool.schedule({ pixels: 7, surface: base, priority, signal: newSignal(),
        run: async (_, retain) => {
          await gate.promise;
          retain(disposeReplacement);
        } });
      await tick();
      expect(disposeDetail).toHaveBeenCalledExactlyOnceWith(true);
      expect(disposeBase).not.toHaveBeenCalled();
      expect(disposeOverscan).not.toHaveBeenCalled();
      expect(pool.usage).toMatchObject({ retainedPixels: 7, inFlightPixels: 7, totalPixels: 14 });

      gate.resolve();
      await promise;
      expect(disposeBase).toHaveBeenCalledExactlyOnceWith(false);
      expect(disposeReplacement).not.toHaveBeenCalled();
      expect(pool.usage).toMatchObject({ retainedPixels: 10, inFlightPixels: 0 });
    },
  );

  it('keeps an aborted task charged until settlement and drops canceled waiters immediately', async () => {
    const pool = new PdfRasterPool(1, 10, 2);
    const controller = new AbortController();
    const queuedController = new AbortController();
    const gate = deferred();
    const order: string[] = [];
    const active = pool.schedule({ pixels: 9, priority: PdfRasterPriority.Thumbnail, signal: controller.signal,
      run: async (signal) => {
        order.push('start');
        signal.addEventListener('abort', () => order.push('cancel'), { once: true });
        await gate.promise;
      } }).promise.catch((error) => error);
    await tick();
    const waiting = pool.schedule({ pixels: 7, priority: PdfRasterPriority.Visible, signal: newSignal(),
      run: () => { order.push('next'); } }).promise;
    const canceled = pool.schedule({ pixels: 1, priority: PdfRasterPriority.FocusedPage, signal: queuedController.signal,
      run: () => { order.push('unexpected'); } }).promise.catch((error) => error);
    controller.abort();
    queuedController.abort();
    expect(await canceled).toBe(queuedController.signal.reason);
    expect(order).toEqual(['start', 'cancel']);
    expect(pool.usage).toMatchObject({ inFlight: 1, queued: 1, totalPixels: 9 });

    gate.resolve();
    expect(await active).toBe(controller.signal.reason);
    await waiting;
    expect(order).toEqual(['start', 'cancel', 'next']);
    expect(pool.usage.totalPixels).toBe(0);
  });

  it.each([[800.5, 1132.1], [9000, 0.4], [6000, 6000]])('caps rounded raster dimensions for %s × %s', (width, height) => {
    const size = pdfRasterSize(width, height, 5);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_PDF_RASTER_PIXELS);
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(MAX_PDF_RASTER_EDGE);
    expect(size.width).toBeGreaterThanOrEqual(width * size.density - 1e-9);
    expect(size.height).toBeGreaterThanOrEqual(height * size.density - 1e-9);
  });

  it('transfers pixel ownership between surfaces without double counting or disposing the transferred raster', async () => {
    const pool = new PdfRasterPool(2, 12, 4);
    const mounted = { priority: PdfRasterPriority.Visible };
    const cached = { priority: PdfRasterPriority.CachedPreview };
    const mountedDispose = vi.fn();
    const cachedDispose = vi.fn();

    await pool.schedule({ pixels: 6, surface: mounted, priority: mounted.priority, signal: newSignal(),
      run: (_, retain) => retain(mountedDispose) }).promise;
    expect(pool.usage.retainedPixels).toBe(6);

    expect(pool.transfer(mounted, cached, cachedDispose)).toBe(true);
    expect(mountedDispose).not.toHaveBeenCalled();
    expect(pool.usage.retainedPixels).toBe(6);

    const remounted = { priority: PdfRasterPriority.FocusedPage };
    const remountedDispose = vi.fn();
    expect(pool.transfer(cached, remounted, remountedDispose)).toBe(true);
    expect(cachedDispose).not.toHaveBeenCalled();
    expect(pool.usage.retainedPixels).toBe(6);

    pool.release(remounted);
    expect(remountedDispose).toHaveBeenCalledExactlyOnceWith(false);
    expect(pool.usage.totalPixels).toBe(0);
  });

  it('evicts unmounted CachedPreview surfaces before Overscan surfaces regardless of insertion order', async () => {
    const pool = new PdfRasterPool(1, 16, 4);
    const overscan = { priority: PdfRasterPriority.Overscan };
    const cachedPreview = { priority: PdfRasterPriority.CachedPreview };
    const evicted: string[] = [];

    // Retain overscan BEFORE cachedPreview so map insertion order has overscan first.
    await pool.schedule({ pixels: 6, surface: overscan, priority: overscan.priority, signal: newSignal(),
      run: (_, retain) => retain((wasEvicted) => { if (wasEvicted) evicted.push('overscan'); }) }).promise;
    await pool.schedule({ pixels: 6, surface: cachedPreview, priority: PdfRasterPriority.Visible, signal: newSignal(),
      run: (_, retain) => retain((wasEvicted) => { if (wasEvicted) evicted.push('cachedPreview'); }) }).promise;
    expect(pool.usage.retainedPixels).toBe(12);

    const visible = { priority: PdfRasterPriority.Visible };
    await pool.schedule({ pixels: 6, surface: visible, priority: visible.priority, signal: newSignal(),
      run: (_, retain) => retain(() => undefined) }).promise;

    expect(evicted).toEqual(['cachedPreview']);
    expect(pool.usage.retainedPixels).toBe(12);

    pool.release(overscan);
    pool.release(visible);
    expect(pool.usage.totalPixels).toBe(0);
  });

  it('charges 8 bytes per pixel and trims offscreen rasters after retained growth and demotion', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const createRaster = (priority: PdfRasterPriority) => ({ surface: { priority }, dispose: vi.fn() });
    const pinned = [PdfRasterPriority.Visible, PdfRasterPriority.FocusedPane, PdfRasterPriority.FocusedPage,
      PdfRasterPriority.Clip].map(createRaster);
    const offscreen = [PdfRasterPriority.Overscan, PdfRasterPriority.Thumbnail, PdfRasterPriority.Background].map(createRaster);
    const rasters = [...pinned, ...offscreen];
    const poolBytes = () => canvasMemoryGovernor.snapshot().subsystems['pdf-raster-pool'].bytes;
    try {
      await Promise.all(rasters.map(({ surface, dispose }) => pdfRasterPool.schedule({
        pixels: 4_000_000, surface, priority: surface.priority, signal: newSignal(),
        run: (_, retain) => retain(dispose),
      }).promise));
      expect(poolBytes()).toBe(28_000_000 * 8);

      await vi.advanceTimersByTimeAsync(14_999);
      for (const raster of rasters) expect(raster.dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      for (const raster of offscreen) expect(raster.dispose).toHaveBeenCalledExactlyOnceWith(true);
      for (const raster of pinned) expect(raster.dispose).not.toHaveBeenCalled();
      expect(poolBytes()).toBe(16_000_000 * 8);

      pdfRasterPool.setPriority(pinned[0].surface, PdfRasterPriority.Overscan);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(pinned[0].dispose).toHaveBeenCalledExactlyOnceWith(true);
      for (const raster of pinned.slice(1)) expect(raster.dispose).not.toHaveBeenCalled();
      expect(poolBytes()).toBe(12_000_000 * 8);
    } finally {
      for (const raster of rasters) pdfRasterPool.release(raster.surface);
      canvasMemoryGovernor.trimIdleOffViewport();
    }
  });
});
