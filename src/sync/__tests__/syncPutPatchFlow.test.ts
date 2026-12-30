import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { decodeStrokeFromWire } from '../strokeCompactCodec';
import { defaultWorkspaceSettings, initialLibrary } from '../../store/libraryState';
import { useTransferStore } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import { putCoalescedSyncOps } from '../pendingSyncOps';
import { createSyncOperation, createSyncPatchOperation, type RemoteOperation, type SyncOperation } from '../syncClient';
import { syncWorkspace } from '../workspaceSync';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };

function createMockCloud() {
  const operations: RemoteOperation[] = [];
  const pushed: SyncOperation[] = [];

  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
    if (url.pathname === '/api/sync/cursor-window') {
      return Response.json({ oldestRetainedCursor: operations[0]?.cursor ?? 0, headCursor: operations.at(-1)?.cursor ?? 0 });
    }
    if (url.pathname === '/api/sync/ops' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { operations: SyncOperation[] };
      pushed.push(...body.operations);
      const cursors: number[] = [];
      for (const op of body.operations) {
        operations.push({ ...op, cursor: operations.length + 1 });
        cursors.push(operations.length);
      }
      return Response.json({ cursors });
    }
    if (url.pathname === '/api/sync/ops') {
      const since = Number(url.searchParams.get('since'));
      const delta = operations.filter((op) => op.cursor > since);
      return Response.json({ operations: delta, cursor: delta.at(-1)?.cursor ?? since, hasMore: false });
    }
    if (url.pathname === '/api/sync/session') return new Response(null, { status: 404 });
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    pushed,
    remote(...entries: SyncOperation[]) {
      for (const entry of entries) operations.push({ ...entry, cursor: operations.length + 1 });
    },
  };
}

function makeStroke(id: string, docId: string, x: number, y: number, updatedAt: number) {
  return {
    id,
    targetId: `board:${docId}` as const,
    tool: 'pen' as const,
    color: '#111111',
    size: 2,
    opacity: 1,
    points: [{ x, y, pressure: 0.5, timestamp: updatedAt }, { x: x + 10, y: y + 10, pressure: 0.5, timestamp: updatedAt + 10 }],
    createdAt: 100,
    updatedAt,
  };
}

describe('syncWorkspace put + patch end-to-end preservation (P0 regression)', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...initialLibrary, workspaceSettings: defaultWorkspaceSettings, persistenceError: null });
    useTransferStore.getState().resetTransferStore();
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await inkDb.delete();
  });

  it('re-queues moved stroke puts after overflow eviction even when newer OCR patches are pending', async () => {
    const cloud = createMockCloud();
    const docId = 'doc-linear-algebra';
    await inkDb.documents.put({
      id: docId,
      title: '线性代数',
      type: 'board',
      folderId: null,
      createdAt: 100,
      updatedAt: 100,
      trashedAt: null,
      coverDataUrl: null,
      ownerAccountId: config.accountId,
    } as never);
    // Initial sync establishes scope + acknowledged versions at ts=100
    const initialStrokes = [
      makeStroke('s-1', docId, 0, 0, 100),
      makeStroke('s-2', docId, 10, 10, 100),
      makeStroke('s-3', docId, 20, 20, 100),
    ];
    await inkDb.strokes.bulkPut(initialStrokes as never[]);
    await syncWorkspace(config);
    cloud.pushed.length = 0;

    // Simulate a bulk lasso move (+260, -3570) in local DB whose queued puts were evicted by overflow
    // (seeded: false), followed 60s later by local OCR enqueueing metadata-only patch ops.
    const movedStrokes = [
      makeStroke('s-1', docId, 260, -3570, 200),
      makeStroke('s-2', docId, 270, -3560, 200),
      makeStroke('s-3', docId, 280, -3550, 200),
    ];
    await inkDb.strokes.bulkPut(movedStrokes as never[]);
    const [stateRow] = await inkDb.kv.where('key').startsWith('workspace-sync:').toArray();
    await inkDb.kv.put({
      key: stateRow.key,
      value: { ...(stateRow.value as Record<string, unknown>), seeded: false },
    });
    await putCoalescedSyncOps(movedStrokes.map((stroke) => createSyncPatchOperation('strokes', docId, stroke.id, {
      id: stroke.id,
      targetId: stroke.targetId,
      cluster_id: `cluster-${stroke.id}`,
      transcription: { text: `ocr-${stroke.id}` },
      updatedAt: 300,
    }, 300)), inkDb.syncOps);

    await syncWorkspace(config);

    const pushedStrokes = cloud.pushed.filter((op) => op.collection === 'strokes');
    expect(pushedStrokes).toHaveLength(3);
    for (const [index, stroke] of movedStrokes.entries()) {
      const pushed = pushedStrokes.find((op) => op.entityId === stroke.id);
      expect(pushed).toBeDefined();
      expect(pushed?.action).toBe('put');
      const decoded = decodeStrokeFromWire(pushed!.value as Record<string, unknown>);
      expect(decoded.points?.[0]?.x).toBeCloseTo(260 + index * 10, 0);
      expect(decoded.points?.[0]?.y).toBeCloseTo(-3570 + index * 10, 0);
      expect((pushed!.value as Record<string, unknown>).cluster_id).toBe(`cluster-${stroke.id}`);
      expect((pushed!.value as Record<string, unknown>).transcription).toEqual({ text: `ocr-${stroke.id}` });
    }
  });

  it('preserves a local unsent moved stroke put when a newer remote OCR patch arrives during pull', async () => {
    const cloud = createMockCloud();
    const docId = 'doc-remote-patch';
    await inkDb.documents.put({
      id: docId,
      title: '远程Patch测试',
      type: 'board',
      folderId: null,
      createdAt: 100,
      updatedAt: 100,
      trashedAt: null,
      coverDataUrl: null,
      ownerAccountId: config.accountId,
    } as never);
    await inkDb.strokes.put(makeStroke('s-r1', docId, 0, 0, 100) as never);
    await syncWorkspace(config);
    cloud.pushed.length = 0;

    // Local device moves the stroke (unsent put at ts=200)
    const moved = makeStroke('s-r1', docId, 260, -3570, 200);
    await inkDb.strokes.put(moved as never);
    await putCoalescedSyncOps([createSyncOperation('strokes', docId, 's-r1', moved, 200)], inkDb.syncOps);

    // Another device pushed a newer OCR patch at ts=300
    cloud.remote(createSyncPatchOperation('strokes', docId, 's-r1', {
      id: 's-r1',
      targetId: `board:${docId}`,
      cluster_id: 'remote-cluster',
      transcription: { text: 'remote-ocr' },
      updatedAt: 300,
    }, 300));

    await syncWorkspace(config);

    const pushed = cloud.pushed.find((op) => op.collection === 'strokes' && op.entityId === 's-r1');
    expect(pushed).toBeDefined();
    expect(pushed?.action).toBe('put');
    expect(pushed!.timestamp).toBeGreaterThan(300);
    const decoded = decodeStrokeFromWire(pushed!.value as Record<string, unknown>);
    expect(decoded.points?.[0]?.x).toBeCloseTo(260, 0);
    expect(decoded.points?.[0]?.y).toBeCloseTo(-3570, 0);
    expect((pushed!.value as Record<string, unknown>).cluster_id).toBe('remote-cluster');
    expect((pushed!.value as Record<string, unknown>).transcription).toEqual({ text: 'remote-ocr' });
  });
});
