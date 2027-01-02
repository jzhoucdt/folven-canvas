import { describe, expect, it } from 'vitest';
import type { StrokePoint } from '../../types/ink';
import { compactStrokePoints, getCompactPointsBacking } from '../compactStrokeStore';
import { decimatePointsForZoom } from '../lod';

const sample = (x: number, y: number, timestamp: number, tilted = false): StrokePoint => ({
  x, y, timestamp, pressure: .125 * (timestamp % 5), tiltX: tilted ? 12 : 0, tiltY: tilted ? -17 : 0,
});

describe('compact point level of detail', () => {
  it.each([false, true])('keeps precisely the same RDP samples and attributes with tilt=%s', (tilted) => {
    const baseTime = Number.MAX_SAFE_INTEGER - 1000;
    const points = Array.from({ length: 129 }, (_, index) => sample(index, (index % 32) / 4, baseTime + index, tilted));
    points.push(sample(0, 0, baseTime + 129, tilted));
    const compact = compactStrokePoints(points);
    expect(getCompactPointsBacking(compact)?.stride).toBe(tilted ? 6 : 4);
    expect(getCompactPointsBacking(compact)?.data).toBeInstanceOf(Float32Array);

    for (const zoom of [.08, .249, .25, .6]) {
      const reduced = decimatePointsForZoom(points, zoom);
      expect(reduced.length).toBeLessThan(points.length);
      expect(decimatePointsForZoom(compact, zoom)).toStrictEqual(reduced);
      expect(reduced[0]).toBe(points[0]);
      expect(reduced.at(-1)).toBe(points.at(-1));
    }
  });

  it('reuses the input when all points are kept and preserves precise values when reducing', () => {
    const points = [sample(0.1, 0, 1), sample(20.1, 30, 2, true), sample(40.1, 0, 3), sample(60.1, 30, 4)];
    const compact = compactStrokePoints(points);
    expect(getCompactPointsBacking(compact)?.data).toBeInstanceOf(Float64Array);
    expect(decimatePointsForZoom(compact, .24)).toBe(compact);
    expect(decimatePointsForZoom(points, .24)).toBe(points);
    expect(decimatePointsForZoom(compact, .75)).toBe(compact);
    const reduced = decimatePointsForZoom(points, .01);
    expect(reduced).toEqual([points[0], points[3]]);
    expect(decimatePointsForZoom(compact, .01)).toStrictEqual(reduced);
  });
});
