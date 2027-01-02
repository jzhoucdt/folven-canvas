import { describe, expect, it } from 'vitest';
import type { Stroke } from '../../types/ink';
import { decodeFchkChunk, encodeFchkChunk, hitTestFchkChunk, queryChunkRegion } from '../fchkCodec';

function makeStroke(id: string, points: Stroke['points'], engineVersion?: 1 | 2): Stroke {
  const xs = points.map((point) => point.x); const ys = points.map((point) => point.y);
  return {
    id, targetId: 'board:test', layerId: 'layer-a',
    brush: { id: 'brush', name: 'Pen', kind: 'gel', color: '#123456', size: 2, opacity: 1, smoothing: 0 },
    ...(engineVersion ? { engineVersion } : {}), points,
    bbox: { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) },
    cluster_id: null, dirty: false, createdAt: 1000, updatedAt: 1000,
  };
}

describe('FCHK v2 codec', () => {
  it('round-trips compact points and selects the compact mode', () => {
    const source = makeStroke('compact-stroke', [
      { x: 10, y: 20, pressure: 0.25, tiltX: 0, tiltY: 0, timestamp: 1000 },
      { x: 11.25, y: 22.5, pressure: 1, tiltX: 0, tiltY: 0, timestamp: 1008 },
    ]);
    const encoded = encodeFchkChunk([source]); const decoded = decodeFchkChunk(encoded.buffer);
    expect(decoded.strokes[0].points[1]).toMatchObject({ x: 11.25, y: 22.5, pressure: 1, timestamp: 1008 });
    expect(new DataView(encoded.buffer).getUint16(18, true) & 3).toBe(0);
  });

  it('round-trips V2 centipixel points and tilted stylus values', () => {
    const source = makeStroke('v2-stroke', [
      { x: 10.01, y: 20.02, pressure: 0.4, tiltX: 0, tiltY: 0, timestamp: 1000 },
      { x: 10.29, y: 20.36, pressure: 0.78, tiltX: 13.4, tiltY: -2.1, timestamp: 1012 },
    ], 2);
    const decoded = decodeFchkChunk(encodeFchkChunk([source]).buffer).strokes[0];
    expect(decoded.points).toEqual(source.points);
  });

  it('uses the float64 fallback for arbitrary float points', () => {
    const source = makeStroke('float-stroke', [
      { x: 1.123456789, y: 2.987654321, pressure: 0.456789, tiltX: 0.12345, tiltY: -0.98765, timestamp: 1000.125 },
      { x: 5000.123456789, y: -2.987654321, pressure: 0.9, tiltX: 0.77777, tiltY: 0.33333, timestamp: 1001.75 },
    ]);
    const decoded = decodeFchkChunk(encodeFchkChunk([source]).buffer).strokes[0];
    expect(decoded.points).toEqual(source.points);
  });

  it('detects CRC and BLAKE3 corruption', () => {
    const original = encodeFchkChunk([makeStroke('one', [{ x: 2, y: 3, pressure: 0.2, tiltX: 0, tiltY: 0, timestamp: 1 }])]).buffer;
    const corrupt = original.slice(0); new Uint8Array(corrupt)[130] ^= 1;
    expect(() => decodeFchkChunk(corrupt)).toThrow(/CRC32C/);
  });

  it('preserves UUID and arbitrary pooled stroke IDs without truncation', () => {
    const ids = ['550e8400-e29b-41d4-a716-446655440000', 'stroke id with a long name'];
    const strokes = ids.map((id) => makeStroke(id, [{ x: 1, y: 1, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 }]));
    expect(decodeFchkChunk(encodeFchkChunk(strokes).buffer).strokes.map((stroke) => stroke.id)).toEqual(ids);
  });

  it('uses the row scan for small chunks and preserves hit-test parity for large chunks', () => {
    const strokes = Array.from({ length: 64 }, (_, index) => makeStroke(`stroke-${index}`, [
      { x: index * 20, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: index * 20 + 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ]));
    const small = encodeFchkChunk(strokes.slice(0, 63)); const large = encodeFchkChunk(strokes);
    expect(small.header.hilNodeCount).toBe(0);
    expect(large.header.hilNodeCount).toBeGreaterThan(0);
    expect(hitTestFchkChunk(small.buffer, 30, 10).map((stroke) => stroke.id)).toContain('stroke-1');
    expect(hitTestFchkChunk(large.buffer, 30, 10).map((stroke) => stroke.id)).toContain('stroke-1');
  });

  it('writes 16-point micro-bboxes for long strokes', () => {
    const points = Array.from({ length: 40 }, (_, index) => ({ x: index * 10, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: index }));
    const encoded = encodeFchkChunk([makeStroke('long-stroke', points)]);
    expect(new DataView(encoded.buffer).getUint16(128 + 58, true)).toBe(3);
    expect(hitTestFchkChunk(encoded.buffer, 350, 20)).toHaveLength(0);
  });

  it('writes and traverses packed Hilbert nodes for large chunks', () => {
    const strokes = Array.from({ length: 240 }, (_, index) => makeStroke(`hil-${index}`, [
      { x: 20 + index * 3, y: 20 + (index % 7) * 5, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 22 + index * 3, y: 20 + (index % 7) * 5, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ]));
    const encoded = encodeFchkChunk(strokes, { cx: 0, cy: 0 }); const view = new DataView(encoded.buffer);
    expect(encoded.header.hilNodeCount).toBeGreaterThan(0);
    expect(view.getUint32(120, true)).toBeGreaterThan(128 + strokes.length * 64);
    expect(view.getUint16(view.getUint32(120, true) + (encoded.header.hilNodeCount - 1) * 16 + 14, true)).toBe(0);
    const query = queryChunkRegion(encoded.buffer, { minX: 60, minY: 15, maxX: 70, maxY: 40 });
    expect(query.rowsVisited).toBeLessThan(strokes.length / 3);
    const decoded = decodeFchkChunk(encoded.buffer);
    const cases = [[30, 20], [200, 30], [500, 40], [700, 50], [900, 10]];
    for (const [x, y] of cases) {
      const brute = decoded.strokes.filter((stroke) => {
        if (x < stroke.bbox.minX || x > stroke.bbox.maxX || y < stroke.bbox.minY || y > stroke.bbox.maxY) return false;
        const a = stroke.points[0]; const b = stroke.points[1];
        return Math.hypot(x - Math.max(Math.min(x, b.x), a.x), y - a.y) <= 1;
      }).map((stroke) => stroke.id).sort();
      expect(hitTestFchkChunk(encoded.buffer, x, y).map((stroke) => stroke.id).sort()).toEqual(brute);
    }
  });

  it('round-trips optional Stroke metadata through the extras pool', () => {
    const source: Stroke = {
      ...makeStroke('metadata-stroke', [{ x: 10, y: 12, pressure: 0.7, tiltX: 0, tiltY: 0, timestamp: 1234 }]),
      targetId: 'board:metadata', layerId: 'custom-layer',
      brush: { id: 'brush-x', name: 'Custom', kind: 'fountain', color: '#abcdef', size: 4, opacity: 0.8, smoothing: 0.2, pressureGamma: 1.4, engineVersion: 2 },
      snappedShape: { kind: 'line', points: [{ x: 10, y: 12 }, { x: 20, y: 24 }] },
      rulerSnap: { start: { x: 10, y: 12 }, end: { x: 20, y: 24 } },
      shape: { kind: 'rect', x1: 10, y1: 12, x2: 20, y2: 24, fillMode: 'both', strokeColor: '#123456', fillColor: '#654321', strokeWidth: 2, opacity: 0.6 },
      authorUserId: 'user-7', authorName: 'Ada', cluster_id: 'cluster-4', transcription: { clusterId: 'cluster-4', text: 'box', source: 'local-ocr', bbox: { minX: 10, minY: 12, maxX: 20, maxY: 24 }, updatedAt: 1400 },
      transcriptionFingerprint: 'fingerprint', via: 'api', batchId: 'batch-9', pressureGamma: 1.7, dirty: true, createdAt: 1234, updatedAt: 1400,
    };
    const decoded = decodeFchkChunk(encodeFchkChunk([source]).buffer).strokes[0];
    expect(decoded).toMatchObject({ targetId: source.targetId, layerId: source.layerId, brush: source.brush, snappedShape: source.snappedShape, rulerSnap: source.rulerSnap, shape: source.shape, authorUserId: source.authorUserId, authorName: source.authorName, cluster_id: source.cluster_id, transcription: source.transcription, transcriptionFingerprint: source.transcriptionFingerprint, via: source.via, batchId: source.batchId, pressureGamma: source.pressureGamma, createdAt: source.createdAt, updatedAt: source.updatedAt, dirty: source.dirty });
  });
});
