import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_LASER_CONFIG } from '../../store/toolSets';
import {
  appendLaserPoint,
  LASER_TRAIL_BUCKETS,
  LASER_TRAIL_DURATION,
  type LaserTrail,
  paintLaserTrails,
} from '../laserTrail';

interface MockContext {
  save: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  beginPath: ReturnType<typeof vi.fn>;
  moveTo: ReturnType<typeof vi.fn>;
  lineTo: ReturnType<typeof vi.fn>;
  stroke: ReturnType<typeof vi.fn>;
  arc: ReturnType<typeof vi.fn>;
  fill: ReturnType<typeof vi.fn>;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  lineWidth: number;
  globalAlpha: number;
  strokeStyle: string;
  fillStyle: string;
  shadowBlur: number;
  shadowColor: string;
  strokeSnapshots: Array<{
    strokeStyle: string;
    lineWidth: number;
    globalAlpha: number;
    shadowBlur: number;
    lineCap: CanvasLineCap;
    lineJoin: CanvasLineJoin;
    path: Array<[number, number]>;
  }>;
}

function createMockCtx(): MockContext {
  let currentPath: Array<[number, number]> = [];
  const ctx: MockContext = {
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(() => {
      currentPath = [];
    }),
    moveTo: vi.fn((x: number, y: number) => {
      currentPath.push([x, y]);
    }),
    lineTo: vi.fn((x: number, y: number) => {
      currentPath.push([x, y]);
    }),
    stroke: vi.fn(() => {
      ctx.strokeSnapshots.push({
        strokeStyle: ctx.strokeStyle,
        lineWidth: ctx.lineWidth,
        globalAlpha: ctx.globalAlpha,
        shadowBlur: ctx.shadowBlur,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
        path: [...currentPath],
      });
    }),
    arc: vi.fn(),
    fill: vi.fn(),
    lineCap: 'butt',
    lineJoin: 'miter',
    lineWidth: 1,
    globalAlpha: 1,
    strokeStyle: '',
    fillStyle: '',
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    strokeSnapshots: [],
  };
  return ctx;
}

function makeTrail(pointCount: number, startTime = 0, stepMs = 4, offsetY = 0): LaserTrail {
  const trail: LaserTrail = { config: { ...DEFAULT_LASER_CONFIG }, points: [] };
  const trails: LaserTrail[] = [];
  for (let i = 0; i < pointCount; i++) {
    appendLaserPoint(
      trails,
      trail,
      { x: 20 + i * 3, y: 100 + offsetY + Math.sin(i * 0.15) * 30 },
      startTime + i * stepMs,
    );
  }
  return trail;
}

describe('paintLaserTrails', () => {
  it('bounds stroke calls on 200-point and 400-point trails and keeps shadowBlur at 0', () => {
    for (const pointCount of [200, 400]) {
      const ctx = createMockCtx();
      const trail = makeTrail(pointCount, 1000, 3);
      const now = 1000 + (pointCount - 1) * 3 + 16;

      paintLaserTrails(ctx as unknown as CanvasRenderingContext2D, [trail], now, 2);

      expect(ctx.stroke).toHaveBeenCalled();
      expect(ctx.stroke.mock.calls.length).toBeLessThanOrEqual(3 * LASER_TRAIL_BUCKETS);
      expect(ctx.fill).toHaveBeenCalledTimes(3);
      expect(ctx.lineCap).toBe('round');
      expect(ctx.lineJoin).toBe('round');
      expect(ctx.shadowBlur).toBe(0);
      expect(ctx.shadowColor).toBe('rgba(0, 0, 0, 0)');
      for (const snap of ctx.strokeSnapshots) {
        expect(snap.shadowBlur).toBe(0);
        expect(snap.lineCap).toBe('round');
        expect(snap.lineJoin).toBe('round');
        expect(snap.path.length).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('bounds total stroke calls for three concurrent 200-point trails', () => {
    const ctx = createMockCtx();
    const trails = [
      makeTrail(200, 1000, 3, 0),
      makeTrail(200, 1050, 3, 80),
      makeTrail(200, 1100, 3, 160),
    ];
    const now = 1750;

    paintLaserTrails(ctx as unknown as CanvasRenderingContext2D, trails, now, 2);

    expect(ctx.stroke.mock.calls.length).toBeLessThanOrEqual(3 * 3 * LASER_TRAIL_BUCKETS);
    expect(ctx.fill).toHaveBeenCalledTimes(9);
    expect(ctx.shadowBlur).toBe(0);
  });

  it('connects adjacent quantized polyline buckets continuously with tapering widths across all 3 layers', () => {
    const ctx = createMockCtx();
    const trail = makeTrail(100, 0, 5);
    const now = 520;

    paintLaserTrails(ctx as unknown as CanvasRenderingContext2D, [trail], now, 2);

    const perLayer = ctx.strokeSnapshots.length / 3;
    expect(Number.isInteger(perLayer)).toBe(true);
    expect(perLayer).toBeGreaterThan(1);
    expect(perLayer).toBeLessThanOrEqual(LASER_TRAIL_BUCKETS);

    // Check continuity and monotonic width growth within each layer
    for (let layerIdx = 0; layerIdx < 3; layerIdx++) {
      const layerSnaps = ctx.strokeSnapshots.slice(layerIdx * perLayer, (layerIdx + 1) * perLayer);
      expect(layerSnaps[0].path[0]).toEqual([trail.points[0].x, trail.points[0].y]);
      expect(layerSnaps.at(-1)!.path.at(-1)).toEqual([
        trail.points.at(-1)!.x,
        trail.points.at(-1)!.y,
      ]);
      for (let i = 1; i < layerSnaps.length; i++) {
        expect(layerSnaps[i].path[0]).toEqual(layerSnaps[i - 1].path.at(-1));
        expect(layerSnaps[i].lineWidth).toBeGreaterThan(layerSnaps[i - 1].lineWidth);
      }
    }

    // Concentric glow layers: outer glow > mid body > white inner core
    const outer = ctx.strokeSnapshots[perLayer - 1];
    const mid = ctx.strokeSnapshots[2 * perLayer - 1];
    const core = ctx.strokeSnapshots[3 * perLayer - 1];
    expect(outer.strokeStyle).toBe(DEFAULT_LASER_CONFIG.color);
    expect(mid.strokeStyle).toBe(DEFAULT_LASER_CONFIG.color);
    expect(core.strokeStyle).toBe('#FFFFFF');
    expect(outer.lineWidth).toBeGreaterThan(mid.lineWidth);
    expect(mid.lineWidth).toBeGreaterThan(core.lineWidth);
    expect(outer.globalAlpha).toBeLessThan(mid.globalAlpha);
  });

  it('issues 0 strokes and 3 head fills for single-point trails, and 3 strokes and 3 fills for two-point trails', () => {
    const singleCtx = createMockCtx();
    const single = makeTrail(1, 100);
    paintLaserTrails(singleCtx as unknown as CanvasRenderingContext2D, [single], 120, 2);
    expect(singleCtx.stroke).toHaveBeenCalledTimes(0);
    expect(singleCtx.fill).toHaveBeenCalledTimes(3);
    expect(singleCtx.arc).toHaveBeenCalledTimes(3);

    const twoCtx = createMockCtx();
    const two = makeTrail(2, 100, 20);
    paintLaserTrails(twoCtx as unknown as CanvasRenderingContext2D, [two], 140, 2);
    expect(twoCtx.stroke).toHaveBeenCalledTimes(3);
    expect(twoCtx.fill).toHaveBeenCalledTimes(3);
    expect(twoCtx.arc).toHaveBeenCalledTimes(3);
  });

  it('prunes expired points and removes empty trails when ctx is null', () => {
    const activeTrail = makeTrail(5, 0, 500);
    const expiredTrail = makeTrail(3, 0, 100);
    const trails: LaserTrail[] = [expiredTrail, activeTrail];

    // At now = 1800 + 250 = 2050, timestamps <= 250 are expired (all of expiredTrail, first point of activeTrail)
    paintLaserTrails(null, trails, LASER_TRAIL_DURATION + 250, 1);

    expect(trails).toHaveLength(1);
    expect(trails[0]).toBe(activeTrail);
    expect(activeTrail.points.map((p) => p.timestamp)).toEqual([500, 1000, 1500, 2000]);

    // At now = 2000 + LASER_TRAIL_DURATION, all remaining points expire
    paintLaserTrails(null, trails, 2000 + LASER_TRAIL_DURATION, 1);
    expect(trails).toHaveLength(0);
  });
});
