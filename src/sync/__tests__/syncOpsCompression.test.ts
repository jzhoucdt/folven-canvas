import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSyncClient,
  encodeSyncOpsBody,
  SYNC_OPS_GZIP_MIN_BYTES,
  type SyncOperation,
} from '../syncClient';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };

function makeStrokeOps(count: number): SyncOperation[] {
  return Array.from({ length: count }, (_, index) => ({
    opId: `op-${index}`,
    documentId: 'board-1',
    collection: 'strokes',
    entityId: `stroke-${index}`,
    action: 'put',
    timestamp: 1_700_000_000_000 + index,
    value: {
      id: `stroke-${index}`,
      targetId: 'board:board-1',
      points: Array.from({ length: 12 }, (_, p) => ({ x: index + p, y: p * 2, pressure: 0.7 })),
    },
  }));
}

describe('POST /api/sync/ops gzip compression', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('compresses sync ops payloads above 4 KB with Content-Encoding: gzip', async () => {
    const ops = makeStrokeOps(25);
    const payload = { operations: ops };
    const rawLength = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
    expect(rawLength).toBeGreaterThan(SYNC_OPS_GZIP_MIN_BYTES);

    const encoded = await encodeSyncOpsBody(payload);
    expect(encoded.compressed).toBe(true);
    expect(encoded.headers.get('Content-Type')).toBe('application/json');
    expect(encoded.headers.get('Content-Encoding')).toBe('gzip');
    expect(encoded.bytes).toBeLessThan(rawLength);

    const compressedBuf = await new Response(encoded.body).arrayBuffer();
    const decompressed = await new Response(
      new Blob([compressedBuf]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).text();
    expect(JSON.parse(decompressed)).toEqual(payload);
  });

  it('keeps sync ops payloads at or below 4 KB as plain JSON', async () => {
    const ops = makeStrokeOps(1);
    const payload = { operations: ops };
    expect(new TextEncoder().encode(JSON.stringify(payload)).byteLength).toBeLessThanOrEqual(SYNC_OPS_GZIP_MIN_BYTES);

    const encoded = await encodeSyncOpsBody(payload);
    expect(encoded.compressed).toBe(false);
    expect(encoded.headers.get('Content-Type')).toBe('application/json');
    expect(encoded.headers.get('Content-Encoding')).toBeNull();
    expect(typeof encoded.body).toBe('string');
    expect(JSON.parse(encoded.body as string)).toEqual(payload);
  });

  it('falls back to plain JSON when CompressionStream is unavailable or throws', async () => {
    const ops = makeStrokeOps(25);
    const payload = { operations: ops };

    vi.stubGlobal('CompressionStream', undefined);
    const withoutCtor = await encodeSyncOpsBody(payload);
    expect(withoutCtor.compressed).toBe(false);
    expect(withoutCtor.headers.get('Content-Encoding')).toBeNull();
    expect(JSON.parse(withoutCtor.body as string)).toEqual(payload);

    vi.stubGlobal('CompressionStream', class BrokenCompressionStream {
      constructor() {
        throw new Error('compression unsupported');
      }
    });
    const broken = await encodeSyncOpsBody(payload);
    expect(broken.compressed).toBe(false);
    expect(broken.headers.get('Content-Encoding')).toBeNull();
    expect(JSON.parse(broken.body as string)).toEqual(payload);
  });

  it('pushOperations sends gzipped body above 4 KB and plain JSON below 4 KB', async () => {
    const captured: Array<{ headers: Headers; body: BodyInit | null | undefined }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      captured.push({ headers: new Headers(init?.headers), body: init?.body });
      return Response.json({ cursors: [1] });
    }));

    const client = createSyncClient(config);

    await client.pushOperations(makeStrokeOps(1));
    expect(captured[0].headers.get('Content-Encoding')).toBeNull();
    expect(captured[0].headers.get('Content-Type')).toBe('application/json');
    expect(typeof captured[0].body).toBe('string');

    const largeOps = makeStrokeOps(25);
    await client.pushOperations(largeOps);
    expect(captured[1].headers.get('Content-Encoding')).toBe('gzip');
    expect(captured[1].headers.get('Content-Type')).toBe('application/json');
    const compressedBuf = await new Response(captured[1].body).arrayBuffer();
    const decompressed = await new Response(
      new Blob([compressedBuf]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).text();
    expect(JSON.parse(decompressed)).toEqual({ operations: largeOps });
  });
});
