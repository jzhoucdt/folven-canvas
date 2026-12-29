import { describe, expect, it } from 'vitest';
import { hashClusterGeometry } from '../transcriptionFingerprint';
import type { Stroke } from '../../types/ink';

const targetId = 'board:fingerprint' as const;
function makeStroke(id: string, points: Array<[number, number]>): Stroke {
  const samples = points.map(([x, y], timestamp) => ({ x, y, timestamp, pressure: .5, tiltX: 0, tiltY: 0 }));
  return { id, targetId, layerId: 'main', points: samples,
    bbox: { minX: Math.min(...points.map(([x]) => x)), minY: Math.min(...points.map(([, y]) => y)),
      maxX: Math.max(...points.map(([x]) => x)), maxY: Math.max(...points.map(([, y]) => y)) },
    brush: { id: 'gel', name: 'Gel', kind: 'gel', size: 1, color: '#000', opacity: 1, smoothing: 0 },
    cluster_id: 'cluster', dirty: false, createdAt: 0, updatedAt: 0 };
}

const original = [makeStroke('a', [[0, 0], [4, 10], [8, 0]]), makeStroke('b', [[15, 0], [18, 10], [21, 0]])];
function transformed(strokes: Stroke[], fn: (x: number, y: number) => [number, number]): Stroke[] {
  return strokes.map((stroke) => makeStroke(stroke.id, stroke.points.map(({ x, y }) => fn(x, y))));
}

describe('hashClusterGeometry', () => {
  it('ignores translation and positive uniform scale', () => {
    const expected = hashClusterGeometry(original);
    expect(hashClusterGeometry(transformed(original, (x, y) => [x + 125, y - 73]))).toBe(expected);
    expect(hashClusterGeometry(transformed(original, (x, y) => [x * 2.7 + 125, y * 2.7 - 73]))).toBe(expected);
  });

  it.each([
    ['digit reordering', () => [makeStroke('a', [[0, 0], [4, 10], [8, 0]]), makeStroke('b', [[-15, 0], [-12, 10], [-9, 0]])]],
    ['merge', () => [...original, makeStroke('c', [[25, 0], [29, 10]])]],
    ['split', () => [original[0]]],
    ['add a stroke', () => [...original, makeStroke('c', [[25, 0], [29, 10]])]],
    ['delete a stroke', () => [original[0]]],
    ['rotation', () => transformed(original, (x, y) => [-y, x])],
    ['non-uniform scale', () => transformed(original, (x, y) => [x * 2, y * 3])],
    ['relative movement', () => [original[0], ...transformed([original[1]], (x, y) => [x + 4, y])]],
  ])('detects %s', (_name, mutate) => {
    expect(hashClusterGeometry(mutate())).not.toBe(hashClusterGeometry(original));
  });
});
