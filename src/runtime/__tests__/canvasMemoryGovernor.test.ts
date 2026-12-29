import { describe, expect, it, vi } from 'vitest';
import { canvasBackingDpr } from '../../canvas/canvasBackingDpr';
import { PdfRasterPool, PdfRasterPriority, type PdfRasterSurface } from '../../pdf/pdfRasterPool';
import type { BrushPreset, Stroke } from '../../types/ink';
import { InkRasterCache } from '../../workers/inkRaster';
import { CanvasMemoryGovernor, type MemoryPressureLevel } from '../canvasMemoryGovernor';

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
  it('evicts subsystems in strict tier order (Tier 1 -> Tier 2 -> Tier 3) and notifies pressure listeners', () => {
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

    // Total = 200 > hardBudget(150) -> critical pressure, target = 85 -> reduction = 115
    const freed = governor.enforceBudget();
    expect(freed).toBe(115);
    expect(order).toEqual(['tier-1', 'tier-2']);
    expect(tier1Bytes).toBe(0);
    expect(tier2Bytes).toBe(45);
    expect(tier3Bytes).toBe(40);
    expect(pressures).toContain('critical');

    // Triggering critical pressure to 0 bytes reaches Tier 3.
    order.length = 0;
    const freedCritical = governor.triggerPressure('critical', 0);
    expect(freedCritical).toBe(85);
    expect(order).toEqual(['tier-2', 'tier-3']);
    expect(governor.totalBytes()).toBe(0);
    unsub();
  });

  it('tightens canvasBackingDpr under high and critical memory pressure', () => {
    const normal = canvasBackingDpr(1400, 900, 2, false, 1, 'normal');
    const high = canvasBackingDpr(1400, 900, 2, false, 1, 'high');
    const critical = canvasBackingDpr(1400, 900, 2, false, 1, 'critical');

    expect(high).toBeLessThanOrEqual(normal);
    expect(critical).toBeLessThanOrEqual(high);
    expect(critical).toBeLessThanOrEqual(1);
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
});
