import { describe, expect, it } from 'vitest';
import type { BBox, CanvasTargetId } from '../../types/ink';
import { assignDirtyClusters, normalizeInkColor } from '../cluster';

type TestStroke = {
  id: string;
  targetId: CanvasTargetId;
  bbox: BBox;
  cluster_id: string | null;
  dirty: boolean;
  brush?: { color?: string };
  points?: { x: number; y: number }[];
  createdAt?: number;
};

function ink(
  id: string, bbox: BBox, color = '#111111', options: Partial<TestStroke> = {},
): TestStroke {
  return { id, targetId: 'board:cluster-v21', bbox, brush: { color }, cluster_id: null, dirty: true, ...options };
}

function idGroups(strokes: readonly TestStroke[]): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const stroke of strokes) {
    const ids = result.get(stroke.cluster_id!) ?? new Set<string>();
    ids.add(stroke.id);
    result.set(stroke.cluster_id!, ids);
  }
  return result;
}

describe('v2.1 adaptive clustering', () => {
  it('normalizes vivid ink colors and common dark ink variants', () => {
    expect(normalizeInkColor('#f00')).toBe('red');
    expect(normalizeInkColor('#dc2626')).toBe('red');
    expect(normalizeInkColor('rgb(37, 99, 235)')).toBe('blue');
    expect(normalizeInkColor('#16a34a')).toBe('green');
    expect(normalizeInkColor('#111')).toBe('dark');
    expect(normalizeInkColor('#1e293b')).toBe('dark');
    expect(normalizeInkColor(undefined)).toBe('dark');
  });

  it('does not let a cross-color annotation bridge two separate dark rows', () => {
    const strokes = [
      ink('black-top-a', { minX: 0, minY: 0, maxX: 20, maxY: 20 }),
      ink('black-top-b', { minX: 25, minY: 0, maxX: 45, maxY: 20 }),
      ink('black-bottom-a', { minX: 0, minY: 80, maxX: 20, maxY: 100 }),
      ink('black-bottom-b', { minX: 25, minY: 80, maxX: 45, maxY: 100 }),
      ink('red-annotation', { minX: 5, minY: 33, maxX: 40, maxY: 67 }, '#dc2626'),
    ];
    const output = assignDirtyClusters(strokes);
    expect(output[0].cluster_id).toBe(output[1].cluster_id);
    expect(output[2].cluster_id).toBe(output[3].cluster_id);
    expect(output[0].cluster_id).not.toBe(output[2].cluster_id);
  });

  it('attaches an overlapping red annotation to one dark host without merging another row', () => {
    const strokes = [
      ink('top', { minX: 0, minY: 0, maxX: 40, maxY: 20 }),
      ink('bottom', { minX: 0, minY: 80, maxX: 40, maxY: 100 }),
      ink('annotation', { minX: 20, minY: 8, maxX: 30, maxY: 14 }, '#dc2626'),
    ];
    const output = assignDirtyClusters(strokes);
    expect(output[2].cluster_id).toBe(output[0].cluster_id);
    expect(output[2].cluster_id).not.toBe(output[1].cluster_id);
  });

  it('pairs a wide matrix panel and keeps an aligned leading arrow with it', () => {
    const left = ink('left-paren', { minX: 100, minY: 0, maxX: 120, maxY: 100 }, '#111111', {
      points: [{ x: 110, y: 0 }, { x: 100, y: 50 }, { x: 110, y: 100 }],
    });
    const right = ink('right-paren', { minX: 800, minY: 0, maxX: 820, maxY: 100 }, '#111111', {
      points: [{ x: 810, y: 0 }, { x: 820, y: 50 }, { x: 810, y: 100 }],
    });
    const matrix = [240, 350, 460, 570, 680].map((x, index) =>
      ink(`matrix-${index}`, { minX: x, minY: 42, maxX: x + 18, maxY: 58 }));
    const arrow = ink('arrow', { minX: 55, minY: 43, maxX: 78, maxY: 57 });
    const output = assignDirtyClusters([arrow, left, ...matrix, right]);
    expect(new Set(output.map(({ cluster_id }) => cluster_id))).toHaveLength(1);
  });

  it('retains relation operator continuity between same-line expression groups', () => {
    const strokes = [
      ink('lhs', { minX: 0, minY: 40, maxX: 20, maxY: 60 }),
      ink('equals-top', { minX: 64, minY: 46, maxX: 74, maxY: 48 }),
      ink('equals-bottom', { minX: 64, minY: 52, maxX: 74, maxY: 54 }),
      ink('rhs', { minX: 118, minY: 40, maxX: 138, maxY: 60 }),
    ];
    const output = assignDirtyClusters(strokes);
    expect(new Set(output.map(({ cluster_id }) => cluster_id))).toHaveLength(1);
  });

  it('absorbs a temporally adjacent compact orphan into a same-color phrase', () => {
    const phrase = Array.from({ length: 4 }, (_, index) =>
      ink(`phrase-${index}`, { minX: 100 + 10 * index, minY: 40, maxX: 110 + 10 * index, maxY: 60 }, '#111111',
        { createdAt: 20_000 }));
    const orphan = ink('一', { minX: 30, minY: 40, maxX: 50, maxY: 60 }, '#111111', { createdAt: 21_000 });
    const output = assignDirtyClusters([...phrase, orphan]);
    expect(new Set(output.map(({ cluster_id }) => cluster_id))).toHaveLength(1);
  });

  it('splits a tall multi-line component at low-density whitespace and leaves an intact long equation whole', () => {
    const lines = Array.from({ length: 5 }, (_, row) => Array.from({ length: 26 }, (_, column) =>
      ink(`line-${row}-${column}`, {
        minX: column * 8, minY: row * 80, maxX: column * 8 + 10, maxY: row * 80 + 20,
      }))).flat();
    const connectors = Array.from({ length: 4 }, (_, row) => ink(`connector-${row}`, {
      minX: 92, minY: row * 80 + 10, maxX: 102, maxY: row * 80 + 80,
    }));
    const split = assignDirtyClusters([...lines, ...connectors]);
    expect(new Set(split.map(({ cluster_id }) => cluster_id)).size).toBeGreaterThan(1);

    const equation = Array.from({ length: 150 }, (_, index) => ink(`equation-${index}`, {
      minX: index * 8, minY: 500, maxX: index * 8 + 10, maxY: 520,
    }));
    expect(new Set(assignDirtyClusters(equation).map(({ cluster_id }) => cluster_id))).toHaveLength(1);
  });

  it('uses explicit proximity thresholds for legacy callers and returns unchanged objects by reference', () => {
    const first = ink('first', { minX: 0, minY: 0, maxX: 10, maxY: 10 });
    const second = ink('second', { minX: 30, minY: 0, maxX: 40, maxY: 10 }, '#2563eb');
    const legacy = assignDirtyClusters([first, second], 9);
    expect(legacy[0].cluster_id).not.toBe(legacy[1].cluster_id);
    const clean = legacy.map((stroke) => ({ ...stroke, dirty: false }));
    expect(assignDirtyClusters(clean, 9)).toEqual(clean);
    expect(assignDirtyClusters(clean, 9)[0]).toBe(clean[0]);
  });

  it('keeps strokes on different targets apart and handles objects without optional metadata', () => {
    const first = ink('pdf-a', { minX: 0, minY: 0, maxX: 20, maxY: 20 });
    const second = { ...first, id: 'pdf-b', targetId: 'pdf-page:book:1' as const };
    const output = assignDirtyClusters([first, second]);
    expect(output[0].cluster_id).not.toBe(output[1].cluster_id);
    expect(output.every(({ dirty }) => dirty)).toBe(true);
  });
});
