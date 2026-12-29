import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument, flushLibrary } from '../../store/library';
import { defaultWorkspaceSettings, initialLibrary } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { useTransferStore } from '../../store/transferStore';
import type { WorkspaceResource } from '../../types/ink';
import type { SyncConfig } from '../syncClient';
import { ownerRoomVersionScope, syncWorkspace } from '../workspaceSync';

const config: SyncConfig = {
  serverUrl: 'https://repair.example.test',
  authToken: 'repair-session',
  accountId: 'repair-account',
};
const hash = (digit: string) => digit.repeat(64);

function installServer(missing: Set<string>) {
  const checks: string[][] = [];
  const uploads: string[] = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname === '/api/sync/bootstrap-metadata' || url.pathname === '/api/sync/cursor-window' ||
        url.pathname === '/api/sync/session') return new Response(null, { status: 404 });
    if (url.pathname === '/api/sync/ops') {
      if (init?.method === 'POST') return Response.json({ cursors: [] });
      const since = Number(url.searchParams.get('since'));
      return Response.json({ operations: [], cursor: since, hasMore: false });
    }
    if (url.pathname === '/api/blobs/check') {
      const body = JSON.parse(String(init?.body)) as { hashes: string[] };
      checks.push(body.hashes);
      return Response.json({ present: body.hashes.filter((item) => !missing.has(item)),
        missing: body.hashes.filter((item) => missing.has(item)) });
    }
    if (url.pathname === '/api/snapshots') return Response.json({ snapshots: [] });
    if (url.pathname.startsWith('/api/snapshots/')) return new Response(null, { status: 404 });
    if (init?.method === 'HEAD') return new Response(null, { status: 404 });
    if (url.pathname.endsWith('/presign-upload')) return Response.json({ direct: false });
    if (url.pathname.startsWith('/api/blobs/') && init?.method === 'PUT') {
      const blobHash = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      uploads.push(blobHash);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { checks, uploads, fetchMock };
}

async function prepareWorkspace(docs: ReturnType<typeof newDocument>[]) {
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, ...config, syncEnabled: true } });
  await inkDb.documents.bulkPut(docs);
  const scope = await ownerRoomVersionScope(config);
  await inkDb.kv.put({ key: `workspace-sync:${scope}`, value: {
    cursor: 4, dirtySnapshots: {}, snapshotDates: {}, metadataBootstrapped: true,
  } });
}

async function cacheBlob(sha256: string) {
  await inkDb.blobs.put({ sha256, blob: new Blob([`cached ${sha256}`], { type: 'application/pdf' }) });
}

describe('missing cloud blob repair', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...initialLibrary, workspaceSettings: defaultWorkspaceSettings, persistenceError: null });
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await flushLibrary();
    await inkDb.delete();
  });

  it('repairs a cached child PDF blob with an empty sync queue', async () => {
    const childHash = hash('a');
    const workspace = { ...newDocument('board', 'Workspace', 'workspace'), syncState: 'synced' as const };
    const child = { ...newDocument('pdf', 'Child PDF', 'child'), parentWorkspaceId: workspace.id,
      sourceSha256: childHash, syncState: 'synced' as const };
    const server = installServer(new Set([childHash]));
    await prepareWorkspace([workspace, child]);
    await cacheBlob(childHash);

    const result = await syncWorkspace(config, undefined, { forceBlobReconcile: true });

    expect(result.repairedBlobs).toBe(1);
    expect(await inkDb.syncOps.count()).toBe(0);
    expect(server.checks).toEqual([[childHash]]);
    expect(server.uploads).toEqual([childHash]);
    expect(Object.values(useTransferStore.getState().items)).toContainEqual(expect.objectContaining({
      sha256: childHash, workspaceId: workspace.id, documentId: child.id, name: child.title,
    }));
  });

  it('checks only locally cached eligible candidates and repairs workspace and image references', async () => {
    const resourceHash = hash('b');
    const imageHash = hash('c');
    const cloudOnlyHash = hash('d');
    const resource: WorkspaceResource = { id: 'resource', kind: 'image', label: 'Photo', blobId: resourceHash, createdAt: 1 };
    const workspace = { ...newDocument('board', 'Workspace', 'workspace'), syncState: 'synced' as const,
      workspace: { version: 1 as const, isStudyWorkspace: true as const, layout: 'single' as const,
        ratios: { 'split-2': [1, 1] as [number, number], 'split-3-t': { leftWidth: 1, leftTopHeight: 1 },
          'split-3-col': [1, 1, 1] as [number, number, number] }, panes: [], focusedPaneId: '', focusedDocId: null,
        resources: [resource] } };
    const child = { ...newDocument('pdf', 'Cloud only child', 'cloud-child'), parentWorkspaceId: workspace.id,
      sourceSha256: cloudOnlyHash, syncState: 'cloud-only' as const };
    const server = installServer(new Set([resourceHash, imageHash, cloudOnlyHash, hash('5')]));
    await prepareWorkspace([workspace, child]);
    await cacheBlob(resourceHash);
    await cacheBlob(imageHash);
    await cacheBlob(hash('5'));
    await inkDb.images.put({ id: 'image', targetId: 'board:workspace', x: 0, y: 0, width: 1, height: 1,
      createdAt: 1, imageSha256: imageHash, imageDataUrl: '' });
    await inkDb.clips.put({ id: 'clip', targetId: 'board:workspace', x: 0, y: 0, width: 1, height: 1,
      createdAt: 1, imageBlobHash: hash('5'), imageDataUrl: '', sourceDocId: 'cloud-child', sourcePage: 1,
      sourceRect: { minX: 0, minY: 0, maxX: 1, maxY: 1 } });

    await syncWorkspace(config);

    expect(server.checks.flat()).toEqual(expect.arrayContaining([resourceHash, imageHash, hash('5')]));
    expect(server.checks.flat()).not.toContain(cloudOnlyHash);
    expect(server.uploads.sort()).toEqual([imageHash, resourceHash, hash('5')].sort());
  });

  it('does not check or upload local-only, trashed, or locally sourced references', async () => {
    const blockedHashes = new Set([hash('e'), hash('f'), hash('1'), hash('2'), hash('3'), hash('4')]);
    const local = { ...newDocument('board', 'Local only', 'local'), syncState: 'local-only' as const };
    const localChild = { ...newDocument('pdf', 'Local child', 'local-child'), parentWorkspaceId: local.id,
      sourceSha256: hash('e'), syncState: 'synced' as const };
    const trashed = { ...newDocument('board', 'Trashed', 'trashed'), syncState: 'synced' as const, trashedAt: 2 };
    const trashedChild = { ...newDocument('pdf', 'Trashed child', 'trashed-child'), parentWorkspaceId: trashed.id,
      sourceSha256: hash('f'), syncState: 'synced' as const };
    const sourced = { ...newDocument('board', 'Sourced', 'sourced'), syncState: 'synced' as const,
      sourceLocalOnly: true, sourceSha256: hash('1'), coverBlobSha256: hash('2'),
      workspace: { version: 1 as const, isStudyWorkspace: true as const, layout: 'single' as const,
        ratios: { 'split-2': [1, 1] as [number, number], 'split-3-t': { leftWidth: 1, leftTopHeight: 1 },
          'split-3-col': [1, 1, 1] as [number, number, number] }, panes: [], focusedPaneId: '', focusedDocId: null,
        resources: [{ id: 'local-resource', kind: 'pdf' as const, label: 'Local', blobId: hash('3'),
          sourceLocalOnly: true, createdAt: 1 }, { id: 'external', kind: 'pdf' as const, label: 'External',
          blobId: hash('4'), externalSource: { provider: 'baidu' as const, path: '/x' }, createdAt: 1 }] } };
    const server = installServer(blockedHashes);
    await prepareWorkspace([local, localChild, trashed, trashedChild, sourced]);
    for (const item of blockedHashes) await cacheBlob(item);

    await syncWorkspace(config, undefined, { forceBlobReconcile: true });

    expect(server.checks).toEqual([]);
    expect(server.uploads).toEqual([]);
  });

  it('throttles rapid background syncs within cooldown and forces reconciliation on manual sync', async () => {
    const childHash = hash('9');
    const workspace = { ...newDocument('board', 'Workspace', 'workspace'), syncState: 'synced' as const };
    const child = { ...newDocument('pdf', 'Child PDF', 'child'), parentWorkspaceId: workspace.id,
      sourceSha256: childHash, syncState: 'synced' as const };
    const server = installServer(new Set([childHash]));
    await prepareWorkspace([workspace, child]);
    await cacheBlob(childHash);

    await syncWorkspace(config);
    expect(server.checks).toHaveLength(1);
    expect(server.uploads).toEqual([childHash]);

    await syncWorkspace(config);
    expect(server.checks).toHaveLength(1);

    await syncWorkspace(config, undefined, { forceBlobReconcile: true });
    expect(server.checks).toHaveLength(2);
  });

  it('retries background reconciliation after a transient checkBlobs error without advancing cooldown', async () => {
    const childHash = hash('6');
    const workspace = { ...newDocument('board', 'Workspace', 'workspace'), syncState: 'synced' as const };
    const child = { ...newDocument('pdf', 'Child PDF', 'child'), parentWorkspaceId: workspace.id,
      sourceSha256: childHash, syncState: 'synced' as const };
    const server = installServer(new Set([childHash]));
    await prepareWorkspace([workspace, child]);
    await cacheBlob(childHash);
    const defaultImpl = server.fetchMock.getMockImplementation()!;
    let failCheckOnce = true;
    server.fetchMock.mockImplementation(async (input, init) => {
      if (failCheckOnce && new URL(input).pathname === '/api/blobs/check') {
        failCheckOnce = false;
        throw new TypeError('Network unavailable');
      }
      return await defaultImpl(input, init);
    });

    await expect(syncWorkspace(config)).resolves.toBeDefined();
    expect(failCheckOnce).toBe(false);
    expect(server.checks).toHaveLength(0);
    expect(server.uploads).toEqual([]);

    await syncWorkspace(config);
    expect(server.checks).toHaveLength(1);
    expect(server.uploads).toEqual([childHash]);

    await syncWorkspace(config);
    expect(server.checks).toHaveLength(1);
  });

  it('aborts before reconciliation requests when the signal is aborted', async () => {
    const childHash = hash('8');
    const workspace = { ...newDocument('board', 'Workspace', 'workspace'), syncState: 'synced' as const };
    const child = { ...newDocument('pdf', 'Child PDF', 'child'), parentWorkspaceId: workspace.id,
      sourceSha256: childHash, syncState: 'synced' as const };
    const server = installServer(new Set([childHash]));
    await prepareWorkspace([workspace, child]);
    await cacheBlob(childHash);
    const controller = new AbortController();
    controller.abort();

    await expect(syncWorkspace(config, undefined, { signal: controller.signal, forceBlobReconcile: true }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(server.checks).toEqual([]);
  });

  it('makes no check request when no candidate blob is cached locally', async () => {
    const cloudHash = hash('7');
    const workspace = { ...newDocument('board', 'Workspace', 'workspace'), syncState: 'synced' as const };
    const child = { ...newDocument('pdf', 'Cloud only child', 'cloud-child'), parentWorkspaceId: workspace.id,
      sourceSha256: cloudHash, syncState: 'cloud-only' as const };
    const server = installServer(new Set([cloudHash]));
    await prepareWorkspace([workspace, child]);

    await syncWorkspace(config, undefined, { forceBlobReconcile: true });

    expect(server.checks).toEqual([]);
    expect(server.uploads).toEqual([]);
  });
});
