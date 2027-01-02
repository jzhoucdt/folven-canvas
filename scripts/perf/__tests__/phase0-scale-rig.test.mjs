import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  BASE_EPOCH, BRUSHES, LAYERS, corpusLayout, corpusStrokeBounds, estimateCorpusBudget,
  generateCorpusReport, materializeCorpusStroke, streamCorpusBatches, streamCorpusMedia,
} from '../phase0/corpus-generator.mjs';
import { parseCdpArgs } from '../phase0/cdp-benchmark.mjs';
import { parseEvictionFuzzArgs, runEvictionFuzz } from '../phase0/eviction-fuzz.mjs';
import { parseOpfsChaosArgs } from '../phase0/opfs-chaos-harness.mjs';
import { crc32c, runQuotaFallbackChaos } from '../phase0/storage-adapter-chaos.mjs';

const exec = promisify(execFile);
const runCli = (module, ...args) =>
  exec(process.execPath, [fileURLToPath(new URL(`../phase0/${module}.mjs`, import.meta.url)), ...args]);
const sum = (values) => values.reduce((total, n) => total + n, 0);

describe('Phase 0 corpus', () => {
  it.each([['18.5k', 18_500], ['100k', 100_000]])('streams %s with bounded batches and mixed content', (preset, count) => {
    let streamed = 0;
    for (const { firstStrokeIndex, strokeCount, records } of streamCorpusBatches({ preset, seed: 42 })) {
      assert.equal(firstStrokeIndex, streamed);
      assert(strokeCount > 0 && strokeCount <= 4096);
      assert.equal(records.length, strokeCount * 5);
      streamed += strokeCount;
    }
    const report = generateCorpusReport({ preset, seed: 42 });
    expect(streamed).toBe(count);
    expect(report.strokeCount).toBe(count);
    expect(report.pointCount).toBeGreaterThan(count * 15);
    expect(report.chunkCount).toBeGreaterThan(6);
    expect(report.board.subjects).toEqual(['linear-algebra', 'math-1']);
    expect(Object.keys(report.layerHistogram)).toEqual(LAYERS);
    expect(Object.keys(report.brushHistogram)).toEqual(BRUSHES);
    for (const histogram of [report.layerHistogram, report.brushHistogram]) {
      const counts = Object.values(histogram);
      expect(Math.min(...counts)).toBeGreaterThan(count * 0.025);
      expect(sum(counts)).toBe(count);
    }
    expect(report.oversizedRatio).toBeGreaterThan(0.045);
    expect(report.oversizedRatio).toBeLessThan(0.055);
    expect(report.oversizedCount / count).toBe(report.oversizedRatio);
    expect(report.mixedMediaCounts.pageFrame).toBe(report.board.pageCount);
    expect(Object.keys(report.mixedMediaCounts)).toEqual(['pageFrame', 'clip', 'image', 'spatialLink', 'note']);
    expect(Math.min(...Object.values(report.mixedMediaCounts))).toBeGreaterThan(0);
  });

  it('matches compact geometry and keeps the digest stable across batch sizes and modes', () => {
    const options = { count: 559, seed: 228, batchSize: 71 };
    const layout = corpusLayout(options);
    const { chunkSize, wordsPerStroke } = layout;
    const full = streamCorpusBatches({ ...options, mode: 'full' });
    let longHighlighters = 0;
    for (const { firstStrokeIndex, records } of streamCorpusBatches(options)) {
      const batch = full.next().value;
      for (const [index, stroke] of batch.entries()) {
        const ordinal = firstStrokeIndex + index;
        const cursor = index * wordsPerStroke;
        const { minX, minY, maxX, maxY } = stroke.paddedBbox;
        const [start] = stroke.points;
        assert.equal(stroke.createdAt, BASE_EPOCH + ordinal);
        assert.equal(stroke.cx, Math.floor(start.x / chunkSize));
        assert.equal(stroke.cy, Math.floor(start.y / chunkSize));
        assert.equal(stroke.pointCount, stroke.points.length);
        assert(stroke.points.every(({ x, y, pressure, tiltX, tiltY }) =>
          x >= minX && x <= maxX && y >= minY && y <= maxY &&
          pressure > 0 && pressure <= 1 && Number.isFinite(tiltX) && Number.isFinite(tiltY)));
        const oversized = minX < stroke.cx * chunkSize - 64 || maxX > (stroke.cx + 1) * chunkSize + 64 ||
          minY < stroke.cy * chunkSize - 64 || maxY > (stroke.cy + 1) * chunkSize + 64;
        assert.equal(stroke.oversized, oversized);
        assert.deepEqual(corpusStrokeBounds(records, cursor, layout), stroke.paddedBbox);
        assert.deepEqual(materializeCorpusStroke(ordinal, records, cursor, layout), stroke);
        if (oversized && stroke.brush === 'highlighter' && maxX - minX > chunkSize) longHighlighters += 1;
      }
    }
    expect(full.next().done).toBe(true);
    expect(longHighlighters).toBeGreaterThan(0);
    for (const { x, y, cx, cy } of streamCorpusMedia(options)) {
      assert.equal(cx, Math.floor(x / chunkSize));
      assert.equal(cy, Math.floor(y / chunkSize));
    }
    const report = generateCorpusReport(options);
    expect(report.digest).toMatch(/^[a-f\d]{64}$/);
    expect(generateCorpusReport({ ...options, batchSize: 128, mode: 'full' })).toEqual(report);
    expect(generateCorpusReport({ ...options, seed: 229 }).digest).not.toBe(report.digest);
  });

  it.each([
    [1_000_000, 23_464_742, 5004, 298_717_936, 486_435_872, 320_256],
    [10_000_000, 234_480_518, 50_004, 2_985_844_144, 4_861_688_288, 3_200_256],
  ])('computes exact FCHK budgets for %i strokes', (strokes, points, chunks, mode0, mode1, chunkHeaderBytes) => {
    expect(estimateCorpusBudget(strokes, points, chunks)).toEqual({ diskBytes: { mode0, mode1 }, chunkHeaderBytes });
  });
});

it('preserves IDs and exact state through 200 forced evictions, transforms and history operations', () => {
  const options = { ops: 200, seed: 42, evictAfterEveryOp: true, initialStrokes: 8 };
  const report = runEvictionFuzz(options);
  expect(report).toMatchObject({
    zeroDataLoss: true, zeroIdDrift: true, forcedEvictions: 200, invariantChecks: 200,
  });
  expect(report.emptyChunkChecks).toBeGreaterThan(0);
  expect(report.unloadedChunkChecks).toBeGreaterThan(0);
  expect(report.selectionTransitions.normalToOversized).toBeGreaterThan(0);
  expect(report.selectionTransitions.oversizedToNormal).toBeGreaterThan(0);
  expect(report.selectionTransitions.homesChanged).toBeGreaterThan(0);
  expect(report.historyApplied.undo).toBeGreaterThan(0);
  expect(report.historyApplied.redo).toBeGreaterThan(0);
  expect(report.tombstonesReclaimed).toBeGreaterThan(0);
  expect(Math.min(...Object.values(report.operationCounts))).toBeGreaterThan(0);
  expect(report.finalDigest).toMatch(/^[a-f\d]{64}$/);
  expect(runEvictionFuzz(options)).toEqual(report);
});

it('recovers quota by evicting mipmaps, preserves fallback bytes, and truncates torn and corrupt tails', async () => {
  expect(crc32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283);
  const report = await runQuotaFallbackChaos();
  expect(report).toMatchObject({
    passed: true,
    quotaRecovered: {
      backend: 'opfs', mipmapPacksEvicted: 1, roundTripIntegrity: true, committedFrames: 3,
      attempts: ['QuotaExceededError', 'evict_mipmap_packs', 'opfs_write', 'opfs_write'],
    },
    quotaFallback: {
      backend: 'idb', mipmapPacksEvicted: 1, roundTripIntegrity: true, committedFrames: 3,
      attempts: ['QuotaExceededError', 'evict_mipmap_packs', 'QuotaExceededError'],
    },
    noModificationFallback: { backend: 'idb', mipmapPacksEvicted: 0, roundTripIntegrity: true },
    invalidStateFallback: { backend: 'idb', mipmapPacksEvicted: 0, roundTripIntegrity: true },
    tornTail: { committedFrames: 2, roundTripIntegrity: true },
    corruptTail: { committedFrames: 2, roundTripIntegrity: true },
  });
  expect(report.tornTail.truncatedBytes).toBeGreaterThan(0);
  expect(report.corruptTail.truncatedBytes).toBeGreaterThan(report.tornTail.truncatedBytes);
});

it('prints CLI help and validates arguments without starting Chromium', async () => {
  const { stdout, stderr } = await runCli('corpus-generator', '--help');
  expect(stdout).toContain('Usage: node scripts/perf/phase0/corpus-generator.mjs');
  expect(stderr).toBe('');
  for (const parse of [parseCdpArgs, parseEvictionFuzzArgs, parseOpfsChaosArgs]) {
    expect(parse(['--help'])).toMatchObject({ help: true });
  }
  expect(parseCdpArgs(['--sizes', '18.5k,100k', '--budget-sizes=1m,10m'])).toMatchObject({
    sizes: [18_500, 100_000], budgetSizes: [1_000_000, 10_000_000], soak: false,
  });
  expect(() => parseCdpArgs(['--sizes', '1m'])).toThrow('--soak');
  expect(parseCdpArgs(['--sizes', '1m', '--soak']).sizes).toEqual([1_000_000]);
  expect(parseEvictionFuzzArgs(['--ops', '200', '--seed=42', '--evict-after-every-op'])).toMatchObject({
    ops: 200, seed: 42, evictAfterEveryOp: true,
  });
  expect(parseOpfsChaosArgs(['--frames=9', '--require-browser'])).toMatchObject({ frames: 9, requireBrowser: true });
});
