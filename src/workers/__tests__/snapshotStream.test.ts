import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { decodeStoredWorkspaceSnapshot, encodeStoredWorkspaceSnapshot, snapshotContentHash } from '../../store/snapshotMedia';
import {
  ensurePreCloudMergeSafetySnapshot, getLocalSafetySnapshot, restoreLocalSafetySnapshot, verifyPreCloudMergeSafetySnapshot,
} from '../../sync/localSafetySnapshot';
import { sha256Text } from '../../utils/sha256';
import {
  SNAPSHOT_NDJSON_FORMAT, streamDecodeWorkspaceSnapshotChunks, streamEncodeWorkspaceSnapshotPayload,
  streamHashWorkspaceSnapshotPayload,
} from '../snapshotStream';
import type { BrushPreset, CanvasTargetId, Stroke, WorkspaceSnapshot, WorkspaceSnapshotPayload } from '../../types/ink';

const brush: BrushPreset = { id: 'gel', name: 'Gel', kind: 'gel', color: '#000000', size: 2, opacity: 1, smoothing: 0.4 };
const bbox = { minX: 0, minY: 0, maxX: 10, maxY: 10 };

function makeStroke(id: string, targetId: CanvasTargetId): Stroke {
  return {
    id,
    targetId,
    layerId: 'main',
    brush,
    bbox,
    points: [
      { x: 1, y: 2, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 9, y: 8, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    cluster_id: null,
    dirty: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('snapshotStream worker & chunked snapshots', () => {
  beforeEach(async () => {
    await inkDb.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await inkDb.delete();
  });

  it('round-trips chunked NDJSON-gzip Time Machine snapshots with deterministic streaming SHA-256', async () => {
    const root = newDocument('board', 'Stream Test', 'ws-stream');
    const targetId: CanvasTargetId = `board:${root.id}`;
    const payload: WorkspaceSnapshotPayload = {
      rootDoc: { id: root.id, title: root.title },
      childDocs: [],
      strokesByTarget: {
        [targetId]: Array.from({ length: 1_500 }, (_, i) => makeStroke(`st-${i}`, targetId)),
      },
      notesByTarget: {},
      clipsByTarget: {},
      imagesByTarget: {},
      spatialLinks: [],
    };

    const snapshot: WorkspaceSnapshot = {
      id: 'snap-1',
      workspaceId: root.id,
      kind: 'auto',
      label: '自动快照',
      createdAt: 1000,
      summary: { strokesDelta: 1500, notesDelta: 0, clipsDelta: 0, linksDelta: 0, totalStrokes: 1500, totalNotes: 0, totalClips: 0, totalLinks: 0 },
      payload,
    };

    const hashA = await snapshotContentHash(payload);
    const hashB = await streamHashWorkspaceSnapshotPayload(payload);
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);

    const encoded = await encodeStoredWorkspaceSnapshot(snapshot);
    expect('payloadChunks' in encoded).toBe(true);
    if ('payloadChunks' in encoded) {
      expect(encoded.payloadFormat).toBe(SNAPSHOT_NDJSON_FORMAT);
      expect(encoded.payloadChunks.length).toBeGreaterThanOrEqual(1);
    }

    const decoded = await decodeStoredWorkspaceSnapshot(encoded as Exclude<typeof encoded, { cloudOnly: true }>);
    expect(decoded.payload.rootDoc).toEqual(payload.rootDoc);
    expect(decoded.payload.strokesByTarget[targetId]).toHaveLength(1_500);
    expect(decoded.payload.strokesByTarget[targetId][1499].id).toBe('st-1499');
  });

  it('streams, hashes, compresses, and decodes 300k synthetic strokes without monolithic JSON.stringify or RangeError', async () => {
    const root = newDocument('board', '300k Scale', 'ws-300k');
    const targetId: CanvasTargetId = `board:${root.id}`;
    const sharedPoints = [
      { x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 5, y: 5, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ];
    const strokes = new Array<Stroke>(300_000);
    for (let i = 0; i < 300_000; i += 1) {
      strokes[i] = {
        id: `s-${i}`,
        targetId,
        layerId: 'main',
        brush,
        bbox,
        points: sharedPoints,
        cluster_id: null,
        dirty: false,
        createdAt: 1,
        updatedAt: 1,
      };
    }

    const payload: WorkspaceSnapshotPayload = {
      rootDoc: { id: root.id, title: root.title },
      childDocs: [],
      strokesByTarget: { [targetId]: strokes },
      notesByTarget: {},
      clipsByTarget: {},
      imagesByTarget: {},
      spatialLinks: [],
    };

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const encoded = await streamEncodeWorkspaceSnapshotPayload(payload, { collectChunks: true, yieldBetweenChunks: false });
    expect(encoded.chunks.length).toBeGreaterThan(100);
    expect(encoded.contentHash).toMatch(/^[0-9a-f]{64}$/);
    // Verify JSON.stringify was never called on the full payload object or full strokes array.
    for (const [arg] of stringifySpy.mock.calls) {
      expect(arg).not.toBe(payload);
      expect(arg).not.toBe(strokes);
    }

    const decoded = await streamDecodeWorkspaceSnapshotChunks(encoded.chunks, { yieldBetweenChunks: false });
    expect(decoded.strokesByTarget[targetId]).toHaveLength(300_000);
    expect(decoded.strokesByTarget[targetId][0].id).toBe('s-0');
    expect(decoded.strokesByTarget[targetId][299_999].id).toBe('s-299999');
  }, 60_000);

  it('preserves backward-compatible verification and restore for legacy inline LocalSafetySnapshot rows', async () => {
    const doc = newDocument('board', 'Legacy Safety Doc', 'legacy-safety-ws');
    const records = {
      blobs: [], clips: [], docRefs: [], documents: [doc], folders: [],
      images: [], notes: [], pageFrames: [], spatialLinks: [], strokes: [], toolSets: [],
    };
    const canonical = JSON.stringify(Object.fromEntries(Object.entries(records).sort(([a], [b]) => a.localeCompare(b))));
    const checksum = await sha256Text(`1\n${canonical}`);
    const config = { serverUrl: 'https://sync.example.test', accountId: 'legacy-acct' };
    const transitionKey = await sha256Text(`${config.serverUrl}\n${config.accountId}`);
    const legacyId = 'legacy-safety-id';

    await inkDb.kv.put({
      key: `local-safety-snapshots:record:${legacyId}`,
      value: { id: legacyId, createdAt: 12345, transitionKey, workspaceCount: 1, checksum, records },
    });
    await inkDb.kv.put({
      key: 'local-safety-snapshots:index',
      value: [{ id: legacyId, createdAt: 12345, transitionKey }],
    });

    await expect(verifyPreCloudMergeSafetySnapshot(config)).resolves.toBeUndefined();
    const loaded = await getLocalSafetySnapshot(legacyId);
    expect(loaded?.id).toBe(legacyId);
    expect(loaded?.records.documents).toEqual([doc]);

    await inkDb.documents.clear();
    await restoreLocalSafetySnapshot(legacyId);
    expect(await inkDb.documents.get(doc.id)).toEqual(doc);
  });

  it('creates, verifies, and restores a chunked pre-cloud safety checkpoint without monolithic JSON.stringify', async () => {
    const doc = newDocument('board', 'Chunked Safety Doc', 'chunked-safety-ws');
    const targetId: CanvasTargetId = `board:${doc.id}`;
    await inkDb.documents.put(doc);
    await inkDb.strokes.bulkPut(Array.from({ length: 1_200 }, (_, i) => makeStroke(`cs-${i}`, targetId)));

    const config = { serverUrl: 'https://sync.example.test', accountId: 'chunked-acct' };
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const checkpoint = await ensurePreCloudMergeSafetySnapshot(config);
    expect(checkpoint).toBeDefined();
    expect(checkpoint!.workspaceCount).toBe(1);
    expect(checkpoint!.records.strokes).toHaveLength(1_200);

    // Ensure no monolithic JSON.stringify was called on a full records map containing strokes.
    for (const [arg] of stringifySpy.mock.calls) {
      if (arg && typeof arg === 'object' && 'strokes' in arg) {
        throw new Error('Unexpected monolithic JSON.stringify on full safety records');
      }
    }

    await inkDb.documents.clear();
    await inkDb.strokes.clear();
    await restoreLocalSafetySnapshot(checkpoint!.id);
    expect(await inkDb.documents.get(doc.id)).toEqual(doc);
    expect(await inkDb.strokes.count()).toBe(1_200);
  });
});
