import type { LaserToolConfig } from '../types/ink';
import type { Point } from './geometry';

interface TrailPoint extends Point { timestamp: number }
export interface LaserTrail { id?: string; config: LaserToolConfig; points: TrailPoint[] }

export const LASER_TRAIL_DURATION = 1800;
export const LASER_TRAIL_BUCKETS = 12;

interface SegmentRun {
  start: number;
  end: number;
  alpha: number;
  width: number;
}

export function appendLaserPoint(trails: LaserTrail[], trail: LaserTrail, point: Point, timestamp: number): void {
  const last = trail.points.at(-1);
  if (last && (timestamp < last.timestamp || Math.hypot(point.x - last.x, point.y - last.y) < .01)) return;
  if (!trail.points.length) trails.push(trail);
  trail.points.push({ ...point, timestamp });
}

export function paintLaserTrails(ctx: CanvasRenderingContext2D | null, trails: LaserTrail[], now: number, _deviceScale: number): void {
  for (let index = trails.length - 1; index >= 0; index--) {
    const { points } = trails[index];
    let expired = 0;
    while (expired < points.length && now - points[expired].timestamp >= LASER_TRAIL_DURATION) expired++;
    if (expired) points.splice(0, expired);
    if (!points.length) trails.splice(index, 1);
  }
  if (!ctx || !trails.length) return;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const { points, config: { color, size } } of trails) {
    let maxAlpha = 0;
    const profile = points.map(({ timestamp }, index) => {
      const age = Math.max(0, now - timestamp) / LASER_TRAIL_DURATION;
      const fresh = 1 - age;
      const taper = points.length === 1 ? 1 : .12 + .88 * Math.sqrt(index / (points.length - 1));
      const alpha = fresh ** 1.6 * taper;
      if (alpha > maxAlpha) maxAlpha = alpha;
      return { alpha, width: size * taper * Math.sqrt(fresh) };
    });

    const runs: SegmentRun[] = [];
    if (points.length > 1) {
      const scale = maxAlpha > 0 ? LASER_TRAIL_BUCKETS / maxAlpha : 0;
      let activeBucket = -1;
      let runStart = 0;
      let runEnd = 0;
      let alphaSum = 0;
      let widthSum = 0;
      let count = 0;
      for (let index = 1; index < points.length; index++) {
        const a = profile[index - 1], b = profile[index];
        const segAlpha = (a.alpha + b.alpha) / 2;
        const segWidth = (a.width + b.width) / 2;
        const bucket = Math.min(LASER_TRAIL_BUCKETS - 1, Math.floor(segAlpha * scale));
        if (bucket === activeBucket) {
          runEnd = index;
          alphaSum += segAlpha;
          widthSum += segWidth;
          count++;
        } else {
          if (count > 0) {
            runs.push({ start: runStart, end: runEnd, alpha: alphaSum / count, width: widthSum / count });
          }
          activeBucket = bucket;
          runStart = index - 1;
          runEnd = index;
          alphaSum = segAlpha;
          widthSum = segWidth;
          count = 1;
        }
      }
      if (count > 0) {
        runs.push({ start: runStart, end: runEnd, alpha: alphaSum / count, width: widthSum / count });
      }
    }

    const layers = [
      { color, width: 2.6, alpha: .26 },
      { color, width: 1.25, alpha: .88 },
      { color: '#FFFFFF', width: .36, alpha: .96 },
    ];
    const head = points.at(-1)!;
    const headProfile = profile.at(-1)!;
    for (const layer of layers) {
      ctx.strokeStyle = ctx.fillStyle = layer.color;
      for (const run of runs) {
        ctx.beginPath();
        ctx.moveTo(points[run.start].x, points[run.start].y);
        for (let index = run.start + 1; index <= run.end; index++) {
          ctx.lineTo(points[index].x, points[index].y);
        }
        ctx.lineWidth = layer.width * run.width;
        ctx.globalAlpha = layer.alpha * run.alpha;
        ctx.stroke();
      }
      ctx.globalAlpha = layer.alpha * headProfile.alpha;
      ctx.beginPath();
      ctx.arc(head.x, head.y, layer.width * headProfile.width / 2, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
  ctx.restore();
}
