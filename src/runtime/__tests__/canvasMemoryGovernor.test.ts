import { describe, expect, it, vi } from 'vitest';
import { canvasBackingDpr, subscribeCanvasBackingDprPressure } from '../../canvas/canvasBackingDpr';
import { StrokeGeometryCache } from '../../canvas/strokeGeometryCache';
import { pdfRasterPool, PdfRasterPool, PdfRasterPriority, type PdfRasterSurface } from '../../pdf/pdfRasterPool';
import type { BrushPreset, Stroke } from '../../types/ink';
import { InkRasterCache } from '../../workers/inkRaster';
import { canvasMemoryGovernor, CanvasMemoryGovernor, type MemoryPressureLevel } from '../canvasMemoryGovernor';
import { strokeGeometryCache } from '../../canvas/strokeGeometryCache';
import { applyHostMemoryInfo, applyHostMemoryTier, getHostMemoryBudgets, getHostMemoryTier, resolveHostMemoryTier } from '../hostMemoryTier';
import { enterWritingFreeze, resetWritingFreezeForTest } from '../writingFreeze';

const BRUSH: BrushPreset = {
  id: 'ballpoint-gov',
  name: 'Ballpoint',
  kind: 'ballpoint',
  color: '#000000',
  size: 2,
  opacity: 1,
  smoothing: 0.3,
};

function makeStroke(id: string): Stroke {
  return {
    id,
    targetId: 'board:gov',
    layerId: 'layer:0',
    brush: BRUSH,
    points: [
      { x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1000 },
      { x: 20, y: 20, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1016 },
    ],
    bbox: { minX: 0, minY: 0, maxX: 20, maxY: 20 },
    cluster_id: null,
    dirty: false,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('CanvasMemoryGovernor', () => {
  it('scales desktop budgets down on low-memory devices', () => {
    const previous = getHostMemoryTier();
    try {
      applyHostMemoryTier('standard');
      expect(new CanvasMemoryGovernor().snapshot()).toMatchObject({
        softBudgetBytes: 640 * 1024 ** 2, hardBudgetBytes: 896 * 1024 ** 2,
      });
      applyHostMemoryInfo({ totalBytes: 5.86 * 1024 ** 3, availableBytes: 512 * 1024 ** 2 });
      expect(canvasMemoryGovernor.snapshot()).toMatchObject({
        softBudgetBytes: 220 * 1024 ** 2, hardBudgetBytes: 320 * 1024 ** 2,
      });
      expect(strokeGeometryCache.stats().maxBytes).toBe(48 * 1024 ** 2);
      expect(pdfRasterPool.maxPixels).toBe(16_000_000);
      expect(getHostMemoryBudgets()).toMatchObject({
        tilePixels: 12_000_000, globalTilePixels: 16_000_000, idleTilePixels: 6_000_000,
        idlePdfPixels: 6_000_000, workerStrokes: 16_384, workerGeometry: 1_024,
      });
      applyHostMemoryInfo({ totalBytes: 32 * 1024 ** 3, availableBytes: 512 * 1024 ** 2 });
      expect(canvasMemoryGovernor.snapshot()).toMatchObject({
        softBudgetBytes: 640 * 1024 ** 2, hardBudgetBytes: 896 * 1024 ** 2,
      });
      expect(strokeGeometryCache.stats().maxBytes).toBe(192 * 1024 ** 2);
      expect(pdfRasterPool.maxPixels).toBe(48_000_000);
    } finally {
      applyHostMemoryTier(previous);
    }
  });

  it('uses inclusive physical memory thresholds and a capped browser estimate', () => {
    const GiB = 1024 ** 3;
    expect(resolveHostMemoryTier(undefined, 4)).toBe('compact');
    expect(resolveHostMemoryTier(undefined, 8)).toBe('standard');
    expect(resolveHostMemoryTier()).toBe('standard');
    expect(resolveHostMemoryTier(8.5 * GiB, 8)).toBe('compact');
    expect(resolveHostMemoryTier(8.5 * GiB + 1, 2)).toBe('standard');
    expect(resolveHostMemoryTier(16.5 * GiB)).toBe('standard');
    expect(resolveHostMemoryTier(16.5 * GiB + 1)).toBe('high');
  });

  it('evicts subsystems in tier order before publishing pressure', ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const governor = new CanvasMemoryGovernor({
      softBudgetBytes: 100,
      hardBudgetBytes: 150,
    });
    const order: string[] = [];
    const pressures: MemoryPressureLevel[] = [];
    const unsub = governor.subscribePressure((level) => pressures.push(level));

    let tier1Bytes = 80;
    let tier2Bytes = 80;
    let tier3Bytes = 40;

    governor.register({
      id: 'tier-3',
      tier: 3,
      getBytes: () => tier3Bytes,
      evict: (target) => {
        order.push('tier-3');
        const freed = Math.min(tier3Bytes, target);
        tier3Bytes -= freed;
        return freed;
      },
    });
    governor.register({
      id: 'tier-2',
      tier: 2,
      getBytes: () => tier2Bytes,
      evict: (target) => {
        order.push('tier-2');
        const freed = Math.min(tier2Bytes, target);
        tier2Bytes -= freed;
        return freed;
      },
    });
    governor.register({
      id: 'tier-1',
      tier: 1,
      getBytes: () => tier1Bytes,
      evict: (target) => {
        order.push('tier-1');
        const freed = Math.min(tier1Bytes, target);
        tier1Bytes -= freed;
        return freed;
      },
    });

    // Reclaim 115 bytes from 200 before evaluating pressure against the 150-byte hard budget.
    const freed = governor.enforceBudget(0);
    expect(freed).toBe(115);
    expect(order).toEqual(['tier-1', 'tier-2']);
    expect(tier1Bytes).toBe(0);
    expect(tier2Bytes).toBe(45);
    expect(tier3Bytes).toBe(40);
    expect(governor.getPressure()).toBe('normal');
    expect(pressures).toEqual([]);
    governor.enforceBudget(250);
    expect(pressures).toEqual(['moderate']);

    // Triggering critical pressure to 0 bytes reaches Tier 3.
    order.length = 0;
    const freedCritical = governor.triggerPressure('critical', 0, 251);
    expect(freedCritical).toBe(85);
    expect(order).toEqual(['tier-2', 'tier-3']);
    expect(governor.totalBytes()).toBe(0);
    expect(pressures).toEqual(['moderate', 'critical', 'moderate']);
    unsub();
  });

  it('debounces soft threshold crossings and keeps every pressure level through its hysteresis band', () => {
    const governor = new CanvasMemoryGovernor({ softBudgetBytes: 100, hardBudgetBytes: 150 });
    const pressures: MemoryPressureLevel[] = [];
    governor.subscribePressure((level) => pressures.push(level));
    let bytes = 0;
    governor.register({ id: 'resident', tier: 1, getBytes: () => bytes, evict: () => 0 });
    const sample = (total: number, now: number) => {
      bytes = total;
      governor.enforceBudget(now);
    };

    for (let frame = 0; frame < 100; frame++) sample(frame % 2 ? 75 : 74, frame * 8);
    expect(pressures).toEqual([]);
    sample(75, 1050);
    for (let frame = 0; frame < 100; frame++) sample(frame % 2 ? 100 : 99, 1100 + frame * 8);
    expect(pressures).toEqual(['moderate']);
    sample(100, 2150);
    for (let frame = 0; frame < 100; frame++) sample(frame % 2 ? 100 : 99, 2200 + frame * 8);
    expect(pressures).toEqual(['moderate', 'high']);
    sample(150, 3100);
    for (let frame = 0; frame < 100; frame++) sample(frame % 2 ? 150 : 149, 3200 + frame * 8);
    sample(127.5, 4100);
    expect(pressures).toEqual(['moderate', 'high', 'critical']);

    sample(127, 4200);
    sample(127.5, 5199);
    sample(127, 5200);
    sample(127, 6199);
    expect(governor.getPressure()).toBe('critical');
    sample(127, 6200);
    sample(75, 6300);
    sample(75, 7300);
    expect(governor.getPressure()).toBe('high');
    sample(74, 7400);
    sample(74, 8400);
    sample(56.25, 8500);
    sample(56.25, 9500);
    expect(governor.getPressure()).toBe('moderate');
    sample(56, 9600);
    sample(56, 10600);
    expect(pressures).toEqual(['moderate', 'high', 'critical', 'high', 'moderate', 'normal']);
  });

  it('skips tier 1 and tier 2 eviction during writing below the hard budget', () => {
    const governor = new CanvasMemoryGovernor({ softBudgetBytes: 100, hardBudgetBytes: 150 });
    const evictGeometry = vi.fn(() => 0);
    const evictRaster = vi.fn(() => 0);
    let geometryBytes = 109;
    governor.register({ id: 'geometry', tier: 1, getBytes: () => geometryBytes, evict: evictGeometry });
    governor.register({ id: 'raster', tier: 2, getBytes: () => 40, evict: evictRaster });
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      enterWritingFreeze();
      governor.enforceBudget(0);
      governor.triggerPressure('critical', undefined, 1);
      expect(evictGeometry).not.toHaveBeenCalled();
      expect(evictRaster).not.toHaveBeenCalled();
      geometryBytes = 110;
      governor.enforceBudget(2);
      expect(evictGeometry).toHaveBeenCalledOnce();
      expect(evictRaster).toHaveBeenCalledOnce();
      expect(governor.getPressure()).toBe('critical');
    } finally {
      resetWritingFreezeForTest();
      vi.useRealTimers();
    }
  });

  it('debounces growth into one idle off-viewport trim without changing pressure or DPR', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const governor = new CanvasMemoryGovernor({ softBudgetBytes: 100, hardBudgetBytes: 150 });
    const geometry = new StrokeGeometryCache(1600, 2, () => governor.scheduleIdleTrim());
    const evict = vi.fn(() => 0);
    const pressureChanged = vi.fn();
    const backingDprChanged = vi.fn();
    const unsubscribeDpr = subscribeCanvasBackingDprPressure(backingDprChanged, governor, { allowDesktopReduction: true });
    governor.subscribePressure(pressureChanged);
    governor.register({
      id: 'geometry', tier: 1, getBytes: () => geometry.bytes, evict,
      idleTrim: { targetBytes: geometry.idleTargetBytes, evictToBytes: (target, deadline) => geometry.evictOffViewportToBytes(target, deadline) },
    });
    let rasterBytes = 0;
    const trimRaster = vi.fn((target: number) => {
      const freed = rasterBytes - target;
      rasterBytes = target;
      return freed;
    });
    governor.register({
      id: 'raster', tier: 2, getBytes: () => rasterBytes, evict,
      idleTrim: { targetBytes: 100, evictToBytes: trimRaster },
    });
    const visible = makeStroke('visible');
    const offscreen = makeStroke('outside');
    const path = {} as Path2D;
    geometry.registerViewport((id) => id === visible.id);

    try {
      geometry.setPath(visible, path);
      expect(vi.getTimerCount()).toBe(0);
      geometry.setPath(offscreen, {} as Path2D);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10_000);
      rasterBytes = 200;
      governor.scheduleIdleTrim();
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(14_999);
      expect(geometry.getPath(offscreen)).toBeDefined();
      expect(trimRaster).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(geometry.getPath(offscreen)).toBeUndefined();
      expect(geometry.getPath(visible)).toBe(path);
      expect(trimRaster).toHaveBeenCalledOnce();
      expect(rasterBytes).toBe(100);
      expect(vi.getTimerCount()).toBe(0);
      expect(evict).not.toHaveBeenCalled();
      expect(pressureChanged).not.toHaveBeenCalled();
      expect(backingDprChanged).not.toHaveBeenCalled();
      expect(canvasBackingDpr(1920, 1080, 2, false, 5, governor.getPressure())).toBe(2);
    } finally {
      unsubscribeDpr();
      vi.useRealTimers();
    }
  });

  it('skips an idle trim during writing without retrying after the freeze', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const governor = new CanvasMemoryGovernor();
    const trim = vi.fn(() => 0);
    governor.register({
      id: 'cache', tier: 1, getBytes: () => 200, evict: () => 0,
      idleTrim: { targetBytes: 100, evictToBytes: trim },
    });

    try {
      governor.scheduleIdleTrim();
      enterWritingFreeze();
      vi.advanceTimersByTime(15_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(governor.trimIdleOffViewport()).toBe(0);
      resetWritingFreezeForTest();
      vi.advanceTimersByTime(60_000);
      expect(trim).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      resetWritingFreezeForTest();
      vi.useRealTimers();
    }
  });

  it('trims after 15 seconds hidden even if allocations move the regular idle deadline', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const governor = new CanvasMemoryGovernor();
    const pageWindow = new EventTarget();
    const pageDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const stop = governor.observePageLifecycle(pageWindow as unknown as Window, pageDocument as unknown as Document);
    const trim = vi.fn(() => 0);
    governor.register({
      id: 'cache', tier: 1, getBytes: () => 200, evict: () => 0,
      idleTrim: { targetBytes: 0, evictToBytes: trim },
    });
    try {
      pageDocument.visibilityState = 'hidden';
      pageDocument.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(10_000);
      governor.scheduleIdleTrim();
      vi.advanceTimersByTime(4999);
      expect(trim).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(trim).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it('trims after 60 seconds of continuous blur and cancels on focus, visibility restore, or teardown', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const governor = new CanvasMemoryGovernor();
    const pageWindow = new EventTarget();
    const pageDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const stop = governor.observePageLifecycle(pageWindow as unknown as Window, pageDocument as unknown as Document);
    const trim = vi.fn(() => 0);
    governor.register({
      id: 'cache', tier: 1, getBytes: () => 200, evict: () => 0,
      idleTrim: { targetBytes: 0, evictToBytes: trim },
    });
    try {
      pageWindow.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(59_999);
      expect(trim).not.toHaveBeenCalled();
      pageWindow.dispatchEvent(new Event('focus'));
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(trim).not.toHaveBeenCalled();

      pageWindow.dispatchEvent(new Event('blur'));
      pageDocument.visibilityState = 'hidden';
      pageDocument.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(10_000);
      pageDocument.visibilityState = 'visible';
      pageDocument.dispatchEvent(new Event('visibilitychange'));
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(trim).not.toHaveBeenCalled();

      pageWindow.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(59_999);
      pageWindow.dispatchEvent(new Event('blur'));
      expect(trim).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(trim).toHaveBeenCalledOnce();

      pageWindow.dispatchEvent(new Event('blur'));
      stop();
      pageWindow.dispatchEvent(new Event('blur'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it('recovers from critical pressure after the final allocation without another caller tick', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const governor = new CanvasMemoryGovernor({ softBudgetBytes: 100, hardBudgetBytes: 150 });
      const pressures: MemoryPressureLevel[] = [];
      governor.subscribePressure((level) => pressures.push(level));
      let bytes = 150;
      governor.register({ id: 'resident', tier: 1, getBytes: () => bytes, evict: () => 0 });
      governor.enforceBudget();
      bytes = 0;
      vi.advanceTimersByTime(1999);
      expect(pressures).toEqual(['critical']);
      vi.advanceTimersByTime(1);
      expect(pressures).toEqual(['critical', 'normal']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks critical pressure once per change in resident bytes', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const governor = new CanvasMemoryGovernor({ softBudgetBytes: 640 * 1024 ** 2, hardBudgetBytes: 896 * 1024 ** 2 });
      let bytes = 940 * 1024 ** 2;
      const evict = vi.fn(() => 0);
      governor.register({ id: 'resident', tier: 1, getBytes: () => bytes, evict });
      governor.enforceBudget();
      expect(governor.getPressure()).toBe('critical');
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(12_000);
      expect(evict).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);

      governor.enforceBudget();
      expect(vi.getTimerCount()).toBe(0);
      bytes++;
      governor.enforceBudget();
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(12_000);
      expect(governor.getPressure()).toBe('critical');
      expect(evict).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pins visible PDF raster surfaces while evicting background/overscan surfaces', async () => {
    const pool = new PdfRasterPool(2, 10_000, 2_000);
    const visible: PdfRasterSurface = { priority: PdfRasterPriority.Visible };
    const overscan: PdfRasterSurface = { priority: PdfRasterPriority.Overscan };
    const background: PdfRasterSurface = { priority: PdfRasterPriority.Background };
    const disposeVisible = vi.fn();
    const disposeOverscan = vi.fn();
    const disposeBackground = vi.fn();

    const ac = new AbortController();
    await Promise.all([
      pool.schedule({
        pixels: 1000,
        priority: PdfRasterPriority.Visible,
        surface: visible,
        signal: ac.signal,
        run: (_s, retain) => { retain(disposeVisible); },
      }).promise,
      pool.schedule({
        pixels: 1000,
        priority: PdfRasterPriority.Overscan,
        surface: overscan,
        signal: ac.signal,
        run: (_s, retain) => { retain(disposeOverscan); },
      }).promise,
      pool.schedule({
        pixels: 1000,
        priority: PdfRasterPriority.Background,
        surface: background,
        signal: ac.signal,
        run: (_s, retain) => { retain(disposeBackground); },
      }).promise,
    ]);

    expect(pool.usage.retainedPixels).toBe(3000);
    const freed = pool.evictToBytes(0);
    // Background and Overscan (2000 px * 4 bytes = 8000 bytes) evicted; Visible remains pinned.
    expect(freed).toBe(8000);
    expect(disposeBackground).toHaveBeenCalledWith(true);
    expect(disposeOverscan).toHaveBeenCalledWith(true);
    expect(disposeVisible).not.toHaveBeenCalled();
    expect(pool.usage.retainedPixels).toBe(1000);
  });

  it('trims InkRasterCache entries while respecting protected stroke IDs', () => {
    const cache = new InkRasterCache();
    const s1 = makeStroke('r1');
    const s2 = makeStroke('r2');
    const s3 = makeStroke('r3');
    // Populate internal cache via private apply-equivalent path using trim on empty & populated state.
    const internal = cache as unknown as {
      strokes: Map<string, { stroke: Stroke }>;
    };
    internal.strokes.set(s1.id, { stroke: s1 });
    internal.strokes.set(s2.id, { stroke: s2 });
    internal.strokes.set(s3.id, { stroke: s3 });

    cache.trim(1, 0, new Set(['r1']));
    expect(internal.strokes.has('r1')).toBe(true);
    expect(internal.strokes.size).toBe(1);
  });

  it('cools down repeated non-emergency 0-byte eviction passes when all entries are pinned', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const governor = new CanvasMemoryGovernor({ softBudgetBytes: 100 * 1024 * 1024, hardBudgetBytes: 200 * 1024 * 1024 });
      let bytes = 110 * 1024 * 1024;
      const evict = vi.fn(() => 0);
      governor.register({ id: 'pinned', tier: 2, getBytes: () => bytes, evict });

      governor.enforceBudget();
      governor.enforceBudget();
      governor.enforceBudget();
      expect(evict).toHaveBeenCalledTimes(1);

      // Significant growth (> 4 MiB) bypasses cooldown immediately.
      bytes += 5 * 1024 * 1024;
      governor.enforceBudget();
      expect(evict).toHaveBeenCalledTimes(2);

      // Explicit pressure trigger bypasses cooldown immediately.
      governor.triggerPressure('high');
      expect(evict).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
