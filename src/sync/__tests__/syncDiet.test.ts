import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { resetDiskSnapshotSyncThrottleForTest, syncWorkspaceDiskSnapshots } from '../../store/timeMachine';
import { useInkStore } from '../../store/useInkStore';
import { createSyncOperation, type MetadataBootstrapResponse, type SyncOperation } from '../syncClient';
import { ownerRoomVersionScope, syncWorkspace } from '../workspaceSync';

const config = { serverUrl: 'https://sync-diet.example.test', authToken: 'test-token', accountId: 'test-account' };
const bootstrap: MetadataBootstrapResponse = { cursor: 12, folders: [], documents: [], toolPresets: [], sessionState: null };

describe('routine workspace sync request diet', () => {
  let scope: string;
  let stateKey: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getInitialState().workspaceSettings, ...config } });
    await inkDb.open();
    scope = await ownerRoomVersionScope(config);
    stateKey = `workspace-sync:${scope}`;
    resetDiskSnapshotSyncThrottleForTest();
    fetchMock = vi.fn(async (input: string, request?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
      if (url.pathname === '/api/sync/ops' && request?.method === 'POST') {
        const { operations } = JSON.parse(String(request.body)) as { operations: SyncOperation[] };
        return Response.json({ cursors: operations.map((_, index) => 6 + index) });
      }
      if (url.pathname === '/api/sync/ops') return Response.json({ operations: [], cursor: 5, hasMore: false, sessionState: null });
      if (url.pathname === '/api/snapshots') return Response.json({ snapshots: [] });
      if (url.pathname === '/api/sync/session') return new Response(null, { status: 404 });
      throw new Error(`Unexpected request ${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const doc = newDocument('board', 'Routine', 'routine');
    await inkDb.documents.put(doc);
    await inkDb.kv.put({ key: stateKey, value: {
      cursor: 5, seeded: true, metadataBootstrapped: true, metadataReconcileVersion: 1,
      dirtySnapshots: {}, snapshotDates: {}, remoteHydratedWorkspaces: {},
    } });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetDiskSnapshotSyncThrottleForTest();
    await inkDb.delete();
  });

  async function warmSnapshotThrottle() {
    await syncWorkspaceDiskSnapshots(config, undefined, true);
    fetchMock.mockClear();
  }

  async function addEdit() {
    const operation = createSyncOperation('notes', 'routine', 'note-1', {
      id: 'note-1', targetId: 'board:routine', content: 'edit', x: 0, y: 0, width: 10, height: 10,
      collapsed: false, createdAt: 1, updatedAt: 2,
    }, 2);
    await inkDb.syncOps.put(operation);
  }

  it('uses at most one pull and one push on a routine single-user edit tick', async () => {
    await warmSnapshotThrottle();
    await addEdit();
    await syncWorkspace(config);
    const routes = fetchMock.mock.calls.map(([input, request]) => `${request?.method ?? 'GET'} ${new URL(input).pathname}`);
    expect(routes).toEqual(['GET /api/sync/ops', 'POST /api/sync/ops']);
  });

  it('pulls catch-up ops when a push acknowledgment has a concurrent cursor gap', async () => {
    await warmSnapshotThrottle();
    await addEdit();
    fetchMock.mockImplementation(async (input: string, request?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/sync/ops' && request?.method === 'POST') return Response.json({ cursors: [7] });
      if (url.pathname === '/api/sync/ops') return Response.json({ operations: [], cursor: 7, hasMore: false, sessionState: null });
      throw new Error(`Unexpected request ${url.pathname}`);
    });
    await syncWorkspace(config);
    expect(fetchMock.mock.calls.map(([input, request]) => `${request?.method ?? 'GET'} ${new URL(input).pathname}`))
      .toEqual(['GET /api/sync/ops', 'POST /api/sync/ops', 'GET /api/sync/ops']);
    expect(Number(new URL(String(fetchMock.mock.calls.at(-1)?.[0])).searchParams.get('since'))).toBeGreaterThan(5);
  });

  it.each(['cursor_expired', 'cursor_ahead'] as const)('bootstraps after GET /api/sync/ops returns 409 %s', async (code) => {
    await warmSnapshotThrottle();
    fetchMock.mockImplementation(async (input: string, request?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/sync/ops') return Response.json({ detail: { code, oldestRetainedCursor: 10, headCursor: 12 } }, { status: 409 });
      if (url.pathname === '/api/sync/bootstrap-metadata') return Response.json(bootstrap);
      if (url.pathname === '/api/snapshots') return Response.json({ snapshots: [] });
      if (url.pathname === '/api/sync/session') return new Response(null, { status: 404 });
      throw new Error(`Unexpected request ${url.pathname} ${request?.method}`);
    });
    await syncWorkspace(config);
    expect(fetchMock.mock.calls.some(([input]) => new URL(input).pathname === '/api/sync/bootstrap-metadata')).toBe(true);
    expect((await inkDb.kv.get(stateKey))?.value).toMatchObject({ cursor: 12, metadataBootstrapped: true });
  });

  it('throttles routine snapshot lists for five minutes and permits forced refreshes', async () => {
    await syncWorkspaceDiskSnapshots(config, undefined, true);
    fetchMock.mockClear();
    await syncWorkspaceDiskSnapshots(config);
    expect(fetchMock).not.toHaveBeenCalled();
    await syncWorkspaceDiskSnapshots(config, undefined, true);
    expect(fetchMock.mock.calls.filter(([input]) => new URL(input).pathname === '/api/snapshots')).toHaveLength(1);
  });
});
