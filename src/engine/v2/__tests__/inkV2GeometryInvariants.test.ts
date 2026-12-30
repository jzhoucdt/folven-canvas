import { describe, expect, it } from 'vitest';
import type { BrushPreset } from '../../../types/ink';
import { buildEllipticalNibOutline } from '../ellipticalNibOutline';
import { buildStrokeOutlineV2 } from '../index';
import { V2_BRUSH_PROFILES } from '../profiles';

declare const process: { env: { CI?: string } };

type Point = readonly [number, number];
type Sample = { x: number; y: number; radius: number };
type Fixture = {
  name: string;
  points: readonly Point[];
  holes?: readonly Point[];
  flick?: boolean;
};

const profile = V2_BRUSH_PROFILES.fountain;
const brushSize = 4;

function closedCurve(pointAt: (angle: number) => Point): Point[] {
  const points = Array.from({ length: 32 }, (_, index) => pointAt(index * Math.PI / 16));
  return [...points, points[0]];
}

function hairpin(angle: number): Point[] {
  const turn = angle * Math.PI / 180;
  return [[0, 0], [110, 0], [110 + Math.cos(turn) * 110, Math.sin(turn) * 110]];
}

const fixtures: Fixture[] = [
  {
    name: 'connected 我 (vertical hook, rising stroke, and slanted hook)',
    points: [[31, 5], [21, 12], [7, 16], [11, 29], [26, 31], [66, 23], [27, 35],
      [27, 64], [24, 70], [14, 63], [19, 58], [39, 49], [44, 37], [45, 11], [49, 32],
      [56, 52], [65, 67], [74, 71], [81, 60], [84, 52], [78, 40], [70, 36], [64, 48],
      [54, 59], [42, 65]],
    holes: [[23, 63], [73, 62]],
    flick: true,
  },
  {
    name: '永',
    points: [[25, 4], [34, 10], [38, 17], [19, 24], [37, 22], [39, 48], [39, 70],
      [34, 73], [24, 65], [12, 61], [24, 43], [29, 34], [9, 39], [35, 38], [55, 24],
      [59, 27], [45, 41], [48, 50], [62, 64], [73, 69]],
    flick: true,
  },
  {
    name: '飞',
    points: [[4, 17], [25, 16], [52, 12], [53, 23], [52, 40], [57, 55], [65, 65],
      [74, 67], [80, 55], [76, 35], [69, 26], [59, 36], [48, 41], [59, 38], [72, 43]],
    flick: true,
  },
  {
    name: '国',
    points: [[5, 65], [3, 5], [53, 3], [55, 66], [5, 65], [15, 56], [43, 55],
      [29, 55], [28, 17], [15, 18], [44, 17], [39, 32], [17, 33], [29, 34], [40, 45]],
  },
  { name: 'O', points: closedCurve((t) => [24 * Math.cos(t), 32 * Math.sin(t)]), holes: [[0, 0]] },
  { name: '△', points: [[0, 45], [30, 0], [60, 45], [0, 45]], holes: [[30, 30]] },
  {
    name: 'B',
    points: [[0, 64], [0, 0], [12, 0], [25, 4], [32, 12], [32, 22], [25, 28], [12, 31],
      [0, 31], [13, 31], [28, 34], [37, 42], [38, 54], [30, 61], [15, 64], [0, 64]],
    holes: [[13, 15], [16, 47]],
  },
  { name: '8', points: closedCurve((t) => [22 * Math.sin(2 * t), 35 * Math.sin(t)]), holes: [[0, -22], [0, 22]] },
  {
    name: '0',
    points: closedCurve((t) => [19 + 17 * Math.cos(t) + 10 * Math.sin(t), 28 + 28 * Math.sin(t)]),
    holes: [[19, 28]],
  },
  {
    name: 'α',
    points: [[49, 8], [41, 19], [38, 38], [33, 51], [21, 56], [8, 52], [1, 40], [3, 27],
      [13, 20], [23, 21], [33, 31], [41, 49], [49, 55], [56, 45]],
    holes: [[22, 38]],
  },
  {
    name: 'λ',
    points: [[9, 6], [20, 12], [29, 27], [39, 49], [53, 63], [62, 65], [68, 59], [62, 57],
      [49, 47], [39, 29], [32, 28], [23, 47], [11, 61]],
    flick: true,
  },
  { name: '170° hairpin', points: hairpin(170), holes: [[11, 8]] },
  { name: '178° hairpin', points: hairpin(178) },
];

function orientation(a: readonly number[], b: readonly number[], point: readonly number[]): number {
  return (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]);
}

function nonzeroWindingNumber(point: readonly number[], subpaths: number[][][]): number {
  let winding = 0;
  for (const ring of subpaths) {
    for (let index = 0; index < ring.length; index++) {
      const start = ring[index];
      const end = ring[(index + 1) % ring.length];
      if (start[1] <= point[1] && point[1] < end[1] && orientation(start, end, point) > 0) winding++;
      if (end[1] <= point[1] && point[1] < start[1] && orientation(start, end, point) < 0) winding--;
    }
  }
  return winding;
}

function expectStrictConvexity(ring: number[][]): void {
  expect(ring.length).toBeGreaterThanOrEqual(3);
  expect(ring.flat().every(Number.isFinite)).toBe(true);
  let signedArea = 0;
  let minOrientation = Infinity;
  for (let index = 0; index < ring.length; index++) {
    const next = (index + 1) % ring.length;
    signedArea += orientation(ring[0], ring[index], ring[next]) / 2;
    // Every non-incident vertex must be strictly left of each directed edge.
    for (let other = 0; other < ring.length; other++) {
      if (other !== index && other !== next) {
        minOrientation = Math.min(minOrientation, orientation(ring[index], ring[next], ring[other]));
      }
    }
  }
  expect(signedArea).toBeGreaterThan(0);
  expect(minOrientation).toBeGreaterThan(0);
}

function distanceToCenterlineSquared(point: readonly number[], centerline: readonly Point[]): number {
  let nearest = Infinity;
  for (let index = 1; index < centerline.length; index++) {
    const [x, y] = centerline[index - 1];
    const [endX, endY] = centerline[index];
    const dx = endX - x;
    const dy = endY - y;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((point[0] - x) * dx + (point[1] - y) * dy) / lengthSquared));
    nearest = Math.min(nearest, (point[0] - x - t * dx) ** 2 + (point[1] - y - t * dy) ** 2);
  }
  return nearest;
}

function midpoint(a: readonly number[], b: readonly number[]): Point {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

function rasterizedAreas(samples: Sample[], subpaths: number[][][]) {
  // Measure on a 0.3 px grid in T-space. Both areas share the same world-area scale.
  const angle = profile.nibAngleDeg * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const toT = ([x, y]: readonly number[]) => [cos * x + sin * y, (-sin * x + cos * y) / profile.aspect];
  const centers = samples.map(({ x, y }) => toT([x, y]));
  const maxRadius = Math.max(...samples.map(({ radius }) => radius));
  const rings = subpaths.map((ring) => {
    const vertices = ring.map(toT);
    const xs = vertices.map(([x]) => x);
    const ys = vertices.map(([, y]) => y);
    return { subpaths: [vertices], minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  });
  const minX = Math.min(Math.min(...centers.map(([x]) => x)) - maxRadius, ...rings.map((ring) => ring.minX));
  const maxX = Math.max(Math.max(...centers.map(([x]) => x)) + maxRadius, ...rings.map((ring) => ring.maxX));
  const minY = Math.min(Math.min(...centers.map(([, y]) => y)) - maxRadius, ...rings.map((ring) => ring.minY));
  const maxY = Math.max(Math.max(...centers.map(([, y]) => y)) + maxRadius, ...rings.map((ring) => ring.maxY));
  const sweeps = centers.slice(1).map(([bx, by], index) => {
    const [ax, ay] = centers[index];
    const r0 = samples[index].radius;
    const r1 = samples[index + 1].radius;
    const dx = bx - ax;
    const dy = by - ay;
    const dr = r1 - r0;
    return { ax, ay, dx, dy, r0, dr, curvature: dx * dx + dy * dy - dr * dr,
      minX: Math.min(ax - r0, bx - r1), maxX: Math.max(ax + r0, bx + r1),
      minY: Math.min(ay - r0, by - r1), maxY: Math.max(ay + r0, by + r1) };
  });

  const step = 0.3;
  let polygonCells = 0;
  let capsuleCells = 0;
  for (let y = minY + step / 2; y < maxY; y += step) {
    const rowRings = rings.filter((ring) => ring.minY <= y && y <= ring.maxY);
    const rowSweeps = sweeps.filter((sweep) => sweep.minY <= y && y <= sweep.maxY);
    for (let x = minX + step / 2; x < maxX; x += step) {
      let winding = 0;
      for (const ring of rowRings) {
        if (ring.minX <= x && x <= ring.maxX) winding += nonzeroWindingNumber([x, y], ring.subpaths);
      }
      if (winding !== 0) polygonCells++;
      for (const { ax, ay, dx, dy, r0, dr, curvature, minX, maxX } of rowSweeps) {
        if (x < minX || x > maxX) continue;
        const px = x - ax;
        const py = y - ay;
        // Minimize |point - center(t)|² - radius(t)² over the interpolated disks.
        const valueAt = (t: number) => (px - t * dx) ** 2 + (py - t * dy) ** 2 - (r0 + t * dr) ** 2;
        const value = curvature > 0
          ? valueAt(Math.max(0, Math.min(1, (px * dx + py * dy + r0 * dr) / curvature)))
          : Math.min(valueAt(0), valueAt(1));
        if (value <= 0) {
          capsuleCells++;
          break;
        }
      }
    }
  }
  const cellArea = step * step * profile.aspect;
  return { filledArea: polygonCells * cellArea, theoreticalCapsuleUnionArea: capsuleCells * cellArea };
}

describe('ink v2 capsule geometry invariants', () => {
  it.each(fixtures)('preserves local ink coverage for $name', ({ points, holes = [], flick = false }) => {
    const samples = points.map(([x, y], index) => ({
      x, y, radius: flick && index === points.length - 1 ? 0.6 : 1.8 + 0.3 * Math.sin(index * 0.85),
    }));
    const { outline, outlineSubpaths = [] } = buildEllipticalNibOutline(samples, profile, brushSize, Number(flick));
    expect(outlineSubpaths).toHaveLength(points.length - 1);
    expect(outline).toBe(outlineSubpaths[0]);
    const maxDistanceSquared = (1.15 * Math.max(...samples.map(({ radius }) => radius))) ** 2;
    let furthest = 0;
    for (const ring of outlineSubpaths) {
      expectStrictConvexity(ring);
      for (let index = 0; index < ring.length; index++) {
        const vertex = ring[index];
        const edgeMidpoint = midpoint(vertex, ring[(index + 1) % ring.length]);
        furthest = Math.max(furthest, distanceToCenterlineSquared(vertex, points), distanceToCenterlineSquared(edgeMidpoint, points));
      }
    }
    expect(furthest).toBeLessThanOrEqual(maxDistanceSquared);
    for (let index = 1; index < points.length; index++) {
      expect(nonzeroWindingNumber(midpoint(points[index - 1], points[index]), outlineSubpaths)).toBeGreaterThan(0);
    }
    expect(nonzeroWindingNumber(points[1], outlineSubpaths)).toBeGreaterThanOrEqual(2);
    for (const hole of holes) {
      expect(nonzeroWindingNumber(hole, outlineSubpaths), `interior at (${hole.join(', ')})`).toBe(0);
    }
    const { filledArea, theoreticalCapsuleUnionArea } = rasterizedAreas(samples, outlineSubpaths);
    expect(filledArea).toBeGreaterThan(0);
    expect(filledArea).toBeLessThanOrEqual(1.10 * theoreticalCapsuleUnionArea);
  });

  it('uses the same strict winding for single, coincident, and contained circles', () => {
    const larger = { x: -18, y: 29, radius: 2.4 };
    const smaller = { ...larger, radius: 0.4 };
    const contained = { ...smaller, x: -17.9 };
    const far = { x: -1, y: 13, radius: 1.6 };
    for (const samples of [[larger], [larger, smaller], [smaller, larger, far], [larger, contained, far]]) {
      const { outlineSubpaths = [] } = buildEllipticalNibOutline(samples, profile, brushSize, 0);
      expect(outlineSubpaths).toHaveLength(Math.max(1, samples.length - 1));
      for (const ring of outlineSubpaths) expectStrictConvexity(ring);
      expect(nonzeroWindingNumber([larger.x, larger.y], outlineSubpaths)).toBeGreaterThan(0);
    }
    expect(buildEllipticalNibOutline([], profile, brushSize, 0)).toEqual({
      outline: [], outlineSubpaths: [], outlineMode: 'polyline',
    });
  });

  it('builds a 500-point, self-crossing fountain stroke within the performance budget', () => {
    const budgetMs = process.env.CI ? 100 : 25;
    const brush: BrushPreset = {
      id: 'fountain', name: 'Fountain', kind: 'fountain', color: '#000', size: brushSize, opacity: 1, smoothing: 0.28,
    };
    const points = Array.from({ length: 500 }, (_, index) => {
      const t = index * 2 * Math.PI / 499;
      return { x: 95 * Math.sin(3 * t), y: 65 * Math.sin(4 * t + 0.4), pressure: 0.5 + 0.42 * Math.sin(13 * t),
        tiltX: 0, tiltY: 0, timestamp: index * 5 };
    });
    const build = () => buildStrokeOutlineV2(points, brush, 1, { isFinal: true, pointerType: 'pen' });
    const result = build();
    expect(result.outlineSubpaths?.length).toBeGreaterThanOrEqual(499);
    build();
    build();
    const durations = Array.from({ length: 5 }, () => {
      const start = performance.now();
      build();
      return performance.now() - start;
    }).sort((a, b) => a - b);
    expect(durations[2]).toBeLessThan(budgetMs);
  });
});
