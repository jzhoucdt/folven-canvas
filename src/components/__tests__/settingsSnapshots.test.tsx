// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { listWorkspaceSnapshots, restoreWorkspaceSnapshot, type WorkspaceSnapshot } from '../../sync/workspaceSync';
import type { Stroke } from '../../types/ink';
import { SettingsModal } from '../SettingsModal';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../CloudStorageManager', () => ({ CloudStorageManager: () => null }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => null }));

const SERVER_URL = 'https://sync.example.test';
const DOC_ID = 'doc-version-history';

function makeStroke(id: string, color: string): Stroke {
  return {
    id,
    targetId: `board:${DOC_ID}`,
    layerId: 'layer-1',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color, size: 2, opacity: 1, smoothing: 0.5 },
    points: [
      { x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1000 },
      { x: 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1010 },
    ],
    bbox: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    cluster_id: null,
    dirty: false,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

beforeEach(async () => {
  await inkDb.open();
  useInkStore.setState(useInkStore.getInitialState(), true);
  const doc = { ...newDocument('board', 'Versioned Board', DOC_ID), syncState: 'synced' as const, updatedAt: 2000 };
  await inkDb.documents.put(doc);
  await inkDb.strokes.put(makeStroke('stroke-current', '#111111'));
  useInkStore.setState({
    hydrated: true,
    documents: [doc],
    activeTabId: DOC_ID,
    workspaceSettings: {
      ...defaultWorkspaceSettings,
      syncEnabled: true,
      syncMode: 'self-hosted',
      serverUrl: SERVER_URL,
      authToken: 'test-token',
    },
  });
});

afterEach(async () => {
  cleanup();
  await flushLibrary();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('loads metadata-only snapshots, saves without full reload, and fetches only the selected snapshot on restore', async () => {
  const historicalDoc = { ...newDocument('board', 'Historical Board', DOC_ID), updatedAt: 1000 };
  const historicalStroke = makeStroke('stroke-old', '#ff0000');
  const stored = new Map<string, WorkspaceSnapshot>([
    ['snap-old', {
      id: 'snap-old',
      createdAt: 1_700_000_001_000,
      state: {
        document: historicalDoc,
        strokes: [historicalStroke],
        notes: [],
        clips: [],
        images: [],
        docRefs: [],
        pageFrames: [],
      },
    }],
    ['snap-newer', {
      id: 'snap-newer',
      createdAt: 1_700_000_002_000,
      state: {
        document: { ...historicalDoc, title: 'Newer Board', updatedAt: 1500 },
        strokes: [makeStroke('stroke-newer', '#00ff00')],
        notes: [],
        clips: [],
        images: [],
        docRefs: [],
        pageFrames: [],
      },
    }],
  ]);

  const requests: Array<{ method: string; path: string; search: string }> = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/mcp/tokens') return Response.json({ tokens: [] });
    requests.push({ method, path: url.pathname, search: url.search });

    if (url.pathname === `/api/documents/${DOC_ID}/snapshots` && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as WorkspaceSnapshot;
      stored.set(body.id, body);
      return Response.json(body, { status: 201 });
    }
    if (url.pathname === '/api/snapshots' && method === 'GET') {
      expect(url.searchParams.get('docId')).toBe(DOC_ID);
      expect(url.searchParams.get('includePayload')).toBe('false');
      const metadata = [...stored.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(({ id, createdAt }) => ({
          id,
          workspaceId: DOC_ID,
          kind: 'manual',
          label: '',
          createdAt,
          summary: null,
          byteSize: 256,
          storageBacked: true,
        }));
      return Response.json({ snapshots: metadata });
    }
    if (url.pathname.startsWith('/api/snapshots/') && method === 'GET') {
      expect(url.searchParams.get('docId')).toBe(DOC_ID);
      const snapshotId = decodeURIComponent(url.pathname.slice('/api/snapshots/'.length));
      const found = stored.get(snapshotId);
      if (!found) return Response.json({ detail: 'Snapshot not found' }, { status: 404 });
      return Response.json({
        id: found.id,
        workspaceId: DOC_ID,
        kind: 'manual',
        label: '',
        createdAt: found.createdAt,
        summary: null,
        byteSize: 256,
        storageBacked: true,
        payload: found.state,
      });
    }
    throw new Error(`Unexpected request ${method} ${url.pathname}${url.search}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  render(<SettingsModal initialTab="storage" onClose={vi.fn()} />);

  fireEvent.click(screen.getByRole('button', { name: '加载版本历史' }));
  await waitFor(() => {
    expect(screen.getAllByRole('button', { name: '恢复' })).toHaveLength(2);
    expect(screen.queryByText('正在请求服务器…')).toBeNull();
  });

  // Never calls legacy full-payload GET /api/documents/{docId}/snapshots
  expect(requests.some((req) => req.method === 'GET' && req.path === `/api/documents/${DOC_ID}/snapshots`)).toBe(false);
  expect(requests.filter((req) => req.method === 'GET' && req.path === '/api/snapshots')).toHaveLength(1);

  // Manual save reloads metadata only
  fireEvent.click(screen.getByRole('button', { name: '保存当前版本' }));
  await waitFor(() => {
    expect(screen.getByText('已保存当前版本')).toBeTruthy();
    expect(screen.queryByText('正在请求服务器…')).toBeNull();
  });
  expect(screen.getAllByRole('button', { name: '恢复' })).toHaveLength(3);
  expect(requests.some((req) => req.method === 'GET' && req.path.startsWith('/api/snapshots/'))).toBe(false);

  // Restore the oldest snapshot (last button in descending timestamp order)
  const restoreButtons = screen.getAllByRole('button', { name: '恢复' });
  fireEvent.click(restoreButtons[restoreButtons.length - 1]);
  await waitFor(() => {
    expect(screen.getByText('已恢复所选版本，恢复前的内容已保存在版本历史中')).toBeTruthy();
  });

  // Only the single selected snapshot payload was fetched
  const singleFetches = requests.filter((req) => req.method === 'GET' && req.path.startsWith('/api/snapshots/'));
  expect(singleFetches).toEqual([{ method: 'GET', path: '/api/snapshots/snap-old', search: `?docId=${DOC_ID}` }]);
  expect(requests.some((req) => req.method === 'GET' && req.path === `/api/documents/${DOC_ID}/snapshots`)).toBe(false);

  // Restored document state and strokes match the historical snapshot
  const restoredDoc = await inkDb.documents.get(DOC_ID);
  expect(restoredDoc?.title).toBe('Historical Board');
  const restoredStrokes = await inkDb.strokes.where('targetId').equals(`board:${DOC_ID}`).toArray();
  expect(restoredStrokes.map((s) => s.id)).toEqual(['stroke-old']);
});

it('shows a clear error message when the selected snapshot returns 404 during restore', async () => {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/mcp/tokens') return Response.json({ tokens: [] });
    if (url.pathname === `/api/documents/${DOC_ID}/snapshots` && method === 'POST') {
      return Response.json(JSON.parse(String(init?.body)), { status: 201 });
    }
    if (url.pathname === '/api/snapshots' && method === 'GET') {
      return Response.json({
        snapshots: [{
          id: 'snap-deleted',
          workspaceId: DOC_ID,
          kind: 'manual',
          label: '',
          createdAt: 1_700_000_001_000,
          summary: null,
          byteSize: 128,
          storageBacked: true,
        }],
      });
    }
    if (url.pathname === '/api/snapshots/snap-deleted' && method === 'GET') {
      return Response.json({ detail: 'Snapshot not found' }, { status: 404 });
    }
    throw new Error(`Unexpected request ${method} ${url.pathname}${url.search}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  render(<SettingsModal initialTab="storage" onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '加载版本历史' }));
  await waitFor(() => {
    expect(screen.getByRole('button', { name: '恢复' })).toBeTruthy();
    expect(screen.queryByText('正在请求服务器…')).toBeNull();
  });

  fireEvent.click(screen.getByRole('button', { name: '恢复' }));
  await waitFor(() => {
    expect(screen.getByText('所选快照不存在或已被删除，请刷新版本历史后重试')).toBeTruthy();
  });
});

it('supports restoring directly by snapshot ID via workspaceSync helpers', async () => {
  const historicalDoc = { ...newDocument('board', 'By ID Restored', DOC_ID), updatedAt: 1000 };
  const fetchMock = vi.fn(async (input: string): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname === '/api/snapshots') {
      return Response.json({
        snapshots: [{
          id: 'snap-by-id',
          workspaceId: DOC_ID,
          kind: 'manual',
          label: '',
          createdAt: 1_700_000_001_000,
        }],
      });
    }
    if (url.pathname === '/api/snapshots/snap-by-id') {
      return Response.json({
        id: 'snap-by-id',
        workspaceId: DOC_ID,
        kind: 'manual',
        label: '',
        createdAt: 1_700_000_001_000,
        payload: {
          document: historicalDoc,
          strokes: [],
          notes: [],
          clips: [],
          images: [],
          docRefs: [],
          pageFrames: [],
        },
      });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  const config = { serverUrl: SERVER_URL, authToken: 'test-token' };
  const list = await listWorkspaceSnapshots(config, DOC_ID);
  expect(list).toHaveLength(1);
  expect('state' in list[0]).toBe(false);
  expect('payload' in list[0]).toBe(false);

  await restoreWorkspaceSnapshot(config, DOC_ID, list[0].id);
  expect((await inkDb.documents.get(DOC_ID))?.title).toBe('By ID Restored');
});
