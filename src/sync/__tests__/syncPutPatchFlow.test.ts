import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptySelection, transformSelection, translate } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { decodeStrokeFromWire } from '../strokeCompactCodec';
import { newDocument } from '../../store/library';
import { defaultWorkspaceSettings, initialLibrary } from '../../store/libraryState';
import { createClipSpatialLink, createDocRefSpatialLink } from '../../store/spatialLinks';
import { defaultBrushes } from '../../store/toolSets';
import { useTransferStore } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import type { InkSelection, Stroke } from '../../types/ink';
import { MAX_PENDING_SYNC_OPS, putCoalescedSyncOps } from '../pendingSyncOps';
import { createSyncOperation, createSyncPatchOperation, type RemoteOperation, type SyncOperation } from '../syncClient';
import { restoreWorkspaceSnapshot, syncWorkspace } from '../workspaceSync';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };

function createMockCloud() {
  const operations: RemoteOperation[] = [];
  const pushed: SyncOperation[] = [];
  const heads = new Map<string, SyncOperation>();

  function append(op: SyncOperation) {
    operations.push({ ...op, cursor: operations.length + 1 });
    const key = `${op.collection}:${op.entityId}`;
    const head = heads.get(key);
    if (op.action !== 'patch' && (!head || op.timestamp > head.timestamp ||
      (op.timestamp === head.timestamp && op.opId > head.opId))) heads.set(key, op);
    return operations.length;
  }

  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
    if (url.pathname === '/api/sync/cursor-window') {
      return Response.json({ oldestRetainedCursor: operations[0]?.cursor ?? 0, headCursor: operations.at(-1)?.cursor ?? 0 });
    }
    if (url.pathname === '/api/sync/ops' && init?.method === 'POST') {
      const response = new Response(init.body);
      const body = new Headers(init.headers).get('Content-Encoding') === 'gzip'
        ? new Response(response.body!.pipeThrough(new DecompressionStream('gzip')))
        : response;
      const { operations } = await body.json() as { operations: SyncOperation[] };
      pushed.push(...operations);
      const cursors: number[] = [];
      for (const op of operations) cursors.push(append(op));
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
    heads,
    remote(...entries: SyncOperation[]) {
      for (const entry of entries) append(entry);
    },
  };
}

function makeStroke(id: string, docId: string, x: number, y: number, updatedAt: number): Stroke {
  return {
    id,
    targetId: `board:${docId}` as const,
    layerId: 'tool:gel',
    brush: defaultBrushes[0],
    bbox: { minX: x, minY: y, maxX: x + 10, maxY: y + 10 },
    cluster_id: null,
    dirty: true,
    points: [
      { x, y, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: updatedAt },
      { x: x + 10, y: y + 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: updatedAt + 10 },
    ],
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
    useInkStore.setState(useInkStore.getInitialState(), true);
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
      expect((await inkDb.strokes.get(stroke.id))?.updatedAt).toBe(pushed!.timestamp);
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
    expect(decoded.updatedAt).toBe(pushed!.timestamp);
    expect((await inkDb.strokes.get('s-r1'))?.updatedAt).toBe(pushed!.timestamp);
  });

  it('keeps acknowledged timestamps on legacy rows materialized from remote puts and patches', async () => {
    const cloud = createMockCloud();
    const docId = 'legacy-board';
    const targetId = `board:${docId}` as const;
    const stroke = makeStroke('legacy-stroke', docId, 10, 20, 100);
    const image = { id: 'legacy-image', targetId, x: 20, y: 30, width: 60, height: 50, imageDataUrl: '', createdAt: 100 };
    const card = {
      id: 'legacy-ref', targetId, docId: 'reference', titleSnapshot: 'Reference',
      x: 20, y: 30, width: 240, height: 144, createdAt: 100, updatedAt: 100,
    };
    const { updatedAt: _updatedAt, ...link } = createDocRefSpatialLink(docId, card);
    cloud.remote(
      createSyncOperation('strokes', docId, stroke.id, stroke, 200),
      createSyncOperation('images', docId, image.id, image, 200),
      createSyncOperation('spatialLinks', docId, link.id, link, 200),
    );
    await syncWorkspace(config);
    expect(await inkDb.images.get(image.id)).toEqual({ ...image, updatedAt: 200 });
    expect(await inkDb.spatialLinks.get(link.id)).toEqual({ ...link, updatedAt: 200 });
    expect(await inkDb.strokes.get(stroke.id)).toMatchObject({ updatedAt: 200 });

    cloud.remote(createSyncPatchOperation('strokes', docId, stroke.id, {
      id: stroke.id, targetId, updatedAt: 100, cluster_id: 'legacy-cluster',
    }, 300));
    await syncWorkspace(config);
    expect(await inkDb.strokes.get(stroke.id)).toMatchObject({ updatedAt: 300, cluster_id: 'legacy-cluster' });
  });

  it('stamps restored snapshot geometry above the current row and queued operation', async () => {
    createMockCloud();
    const docId = 'restored-board';
    const targetId = `board:${docId}` as const;
    const document = { ...newDocument('board', 'Restored board', docId), createdAt: 100, updatedAt: 100 };
    const image = { id: 'restored-image', targetId, x: 20, y: 30, width: 60, height: 50, imageDataUrl: '', createdAt: 100 };
    await inkDb.documents.put(document);
    await inkDb.images.put(image);
    await syncWorkspace(config);

    const current = { ...image, x: 120, updatedAt: 200 };
    await inkDb.images.put(current);
    await putCoalescedSyncOps([createSyncOperation('images', docId, image.id, current, 250)]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      await restoreWorkspaceSnapshot(config, docId, {
        id: 'snapshot', createdAt: 100, state: { ...emptySelection, document, images: [image] },
      });
    } finally {
      clock.mockRestore();
    }
    const restored = { ...image, updatedAt: 251 };
    expect(await inkDb.images.get(image.id)).toEqual(restored);
    expect(await inkDb.syncOps.where('[collection+entityId]').equals(['images', image.id]).toArray())
      .toMatchObject([{ action: 'put', timestamp: restored.updatedAt, value: restored }]);
  });

  it('re-seeds every evicted entity of a mixed board after a lasso move over the pending limit', async () => {
    const cloud = createMockCloud();
    const docId = 'mixed-board';
    const sourceDocId = 'source-pdf';
    const targetId = `board:${docId}` as const;
    const createdAt = 100;
    const documents = [
      newDocument('board', 'Mixed board', docId),
      newDocument('pdf', 'Source PDF', sourceDocId),
    ].map((doc) => ({ ...doc, createdAt, updatedAt: createdAt, ownerAccountId: config.accountId }));
    const positions = [0, 1, 2].map((index) => ({
      targetId, x: index * 100, y: index * 120, createdAt,
    }));
    const original = {
      strokes: Array.from({ length: MAX_PENDING_SYNC_OPS + 1 }, (_, index) =>
        makeStroke(`stroke-${index}`, docId, index, 10, 200)),
      notes: positions.map((position, index) => ({
        ...position, id: `note-${index}`, width: 180, height: 100, content: 'Note', collapsed: false, updatedAt: createdAt,
      })),
      clips: positions.map((position, index) => ({
        ...position, id: `clip-${index}`, sourceDocId, sourcePage: index + 1,
        sourceRect: { minX: 2, minY: 3, maxX: 52, maxY: 63 }, imageDataUrl: '', width: 50, height: 60,
      })),
      images: positions.map((position, index) => ({
        ...position, id: `image-${index}`, width: 50, height: 60, imageDataUrl: '',
      })),
      docRefs: positions.map((position, index) => ({
        ...position, id: `doc-ref-${index}`, docId: sourceDocId,
        titleSnapshot: 'Source PDF', width: 240, height: 144, updatedAt: createdAt,
      })),
      pageFrames: positions.map((position, index) => ({
        ...position, id: `frame-${index}`, docId: sourceDocId, page: index + 1, w: 200, h: 300, z: index,
      })),
    } satisfies InkSelection;
    const spatialLinks = [
      ...original.clips.map((clip) => createClipSpatialLink(docId, clip, docId)),
      ...original.docRefs.map((card) => createDocRefSpatialLink(docId, card)),
    ].map(({ updatedAt: _updatedAt, ...legacyLink }) => legacyLink);
    await Promise.all([
      inkDb.documents.bulkPut(documents),
      inkDb.spatialLinks.bulkPut(spatialLinks),
      inkDb.strokes.bulkPut(original.strokes),
      inkDb.notes.bulkPut(original.notes),
      inkDb.clips.bulkPut(original.clips),
      inkDb.images.bulkPut(original.images),
      inkDb.docRefs.bulkPut(original.docRefs),
      inkDb.pageFrames.bulkPut(original.pageFrames),
    ]);
    await syncWorkspace(config);
    const previousHeads = new Map(cloud.heads);
    cloud.pushed.length = 0;

    useInkStore.setState({
      hydrated: true, documents, spatialLinks,
      strokesByTarget: { [targetId]: original.strokes },
      notesByTarget: { [targetId]: original.notes },
      clipsByTarget: { [targetId]: original.clips },
      imagesByTarget: { [targetId]: original.images },
      docRefsByTarget: { [targetId]: original.docRefs },
      pageFramesByTarget: { [targetId]: original.pageFrames },
    });
    const dx = 260;
    const dy = -3570;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(createdAt);
    try {
      useInkStore.getState().transformSelection(targetId, transformSelection(original, translate(dx, dy)));
      await useInkStore.getState().flushPersistence();
    } finally {
      clock.mockRestore();
    }

    const edits = await inkDb.syncOps.where('documentId').equals(docId).toArray();
    expect(edits.length).toBeGreaterThan(MAX_PENDING_SYNC_OPS);
    const movedRows = {
      strokes: await inkDb.strokes.toArray(),
      notes: await inkDb.notes.toArray(),
      clips: await inkDb.clips.toArray(),
      images: await inkDb.images.toArray(),
      docRefs: await inkDb.docRefs.toArray(),
      pageFrames: await inkDb.pageFrames.toArray(),
      spatialLinks: await inkDb.spatialLinks.toArray(),
    };
    const rowsByKey = new Map<string, { updatedAt?: number }>(Object.entries(movedRows).flatMap(([collection, rows]) =>
      rows.map((row) => [`${collection}:${row.id}`, row] as const)));
    const entityKey = ({ collection, entityId }: SyncOperation) => `${collection}:${entityId}`;
    for (const edit of edits) {
      const key = entityKey(edit);
      if (edit.collection === 'documents') continue;
      expect(rowsByKey.get(key)?.updatedAt, key).toBeGreaterThanOrEqual(edit.timestamp);
      expect(edit.timestamp, key).toBeGreaterThan(previousHeads.get(key)!.timestamp);
    }

    const [scope] = await inkDb.kv.where('key').startsWith('workspace-sync:').toArray();
    const deletes = vi.spyOn(inkDb.syncOps, 'bulkDelete');
    let evicted: Set<string> | undefined;
    try {
      await syncWorkspace(config, undefined, { onProgress: ({ stage }) => {
        if (stage === 'pull') evicted ??= new Set(deletes.mock.calls.flatMap(([opIds]) => opIds));
      } });
    } finally {
      deletes.mockRestore();
    }
    expect(evicted?.size).toBe(edits.length - MAX_PENDING_SYNC_OPS);
    for (const edit of edits.filter(({ collection }) => collection !== 'strokes')) {
      expect(evicted?.has(edit.opId), entityKey(edit)).toBe(true);
      expect(cloud.heads.get(entityKey(edit))?.opId).not.toBe(edit.opId);
    }

    const pushedKeys = new Set(cloud.pushed.filter(({ action }) => action === 'put').map(entityKey));
    for (const [collection, rows] of Object.entries(movedRows)) {
      for (const row of rows) {
        const key = `${collection}:${row.id}`;
        const head = cloud.heads.get(key);
        const previous = previousHeads.get(key)!;
        expect(pushedKeys.has(key), key).toBe(true);
        expect(head!.timestamp, key).toBeGreaterThan(previous.timestamp);
        if (collection === 'strokes') {
          const current = decodeStrokeFromWire(head!.value as Record<string, unknown>);
          const before = decodeStrokeFromWire(previous.value as Record<string, unknown>);
          expect(current.points[0]?.x).toBeCloseTo(before.points[0].x + dx, 1);
          expect(current.points[0]?.y).toBeCloseTo(before.points[0].y + dy, 1);
        } else if (collection === 'spatialLinks') {
          const current = head!.value as typeof spatialLinks[number];
          const before = previous.value as typeof spatialLinks[number];
          const movedAnchor = current.from.targetId === targetId ? 'from' : 'to';
          expect(current[movedAnchor].bbox).toEqual({
            minX: before[movedAnchor].bbox.minX + dx, minY: before[movedAnchor].bbox.minY + dy,
            maxX: before[movedAnchor].bbox.maxX + dx, maxY: before[movedAnchor].bbox.maxY + dy,
          });
        } else {
          const before = previous.value as typeof positions[number];
          expect(head!.value).toMatchObject({ x: before.x + dx, y: before.y + dy, updatedAt: head!.timestamp });
        }
      }
    }
    expect(await inkDb.syncOps.count()).toBe(0);
    expect((await inkDb.kv.get(scope.key))?.value).not.toHaveProperty('needsReplay');
  }, 60_000);
});
