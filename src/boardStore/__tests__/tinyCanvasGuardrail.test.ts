import { describe, expect, it } from 'vitest';
import type { Stroke } from '../../types/ink';
import { ChunkStoreEngine } from '../chunkStoreEngine';
import { encodeFchkChunk } from '../fchkCodec';

function stroke(index: number): Stroke {
  const x = 100 + index * 3;
  return {
    id: `tiny-${index}`, targetId: 'board:tiny', layerId: 'ink', brush: { id: 'pen', name: 'Pen', kind: 'gel', color: '#222222', size: 2, opacity: 1, smoothing: 0 },
    points: [{ x, y: 100, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: index }, { x: x + 5, y: 105, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: index + 1 }],
    bbox: { minX: x, minY: 100, maxX: x + 5, maxY: 105 }, cluster_id: null, dirty: true, createdAt: index + 1, updatedAt: index + 1,
  };
}

describe('tiny canvas guardrail', () => {
  it('keeps a 50-stroke chunk small and uses row scan on cold hit-test', async () => {
    const strokes = Array.from({ length: 50 }, (_, index) => stroke(index));
    const encoded = encodeFchkChunk(strokes, { cx: 0, cy: 0 });
    expect(encoded.buffer.byteLength).toBeLessThan(32 * 1024);
    expect(encoded.header.hilNodeCount).toBe(0);
    const store = new ChunkStoreEngine({ targetId: 'board:tiny' });
    for (const item of strokes) await store.createStroke(item);
    store.evictAllBuffers();
    const started = performance.now();
    expect(store.hitTestPoint(100, 100, 4).map((item) => item.id)).toContain('tiny-0');
    expect(performance.now() - started).toBeLessThan(500);
  });
});
