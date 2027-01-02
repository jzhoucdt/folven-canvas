import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../inkDb';
import { accountOwnerScope } from '../../sync/accountOwnerScope';
import { classifyAuthRevocation, classifyRevocationDisposition, filterAccountDocuments, filterAccountFolders, finishAccountLogin, getAccountGuardState,
  installAccountSessionGuard, isAccountRecordVisible, prepareAccountCache, restoreAccountSessionGuard, revokeAccountSession, signOutAccount } from '../accountSessionGuard';
import { initializeLibrary, newDocument, openTab, refreshLibrary } from '../../store/library';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { createSyncClient, createSyncOperation, subscribeAuthenticatedSyncError, SyncHttpError } from '../../sync/syncClient';
import { countPendingAccountSyncOps, readAccountSyncOperations } from '../../sync/workspaceSync';

const serverUrl = 'https://sync.example.test';
const sessionA = { ...defaultWorkspaceSettings, authToken: 'test-a', accountId: 'account-a', serverUrl };
const sessionB = { ...defaultWorkspaceSettings, authToken: 'test-b', accountId: 'account-b', serverUrl };
const target = 'board:private' as const;
const note = { id: 'private-note', targetId: target, content: 'Private notebook' };
const source = 'a'.repeat(64);

async function seed(ownerAccountId?: string) {
  const document = { ...newDocument('board', 'Private canvas', 'private'), sourceSha256: source,
    syncState: 'synced' as const, folderId: 'private-folder', ownerAccountId };
  await Promise.all([
    inkDb.documents.bulkPut([document, { ...newDocument('board', 'Device canvas', 'device'), syncState: 'local-only', ownerAccountId: undefined }]),
    inkDb.folders.put({ id: 'private-folder', name: 'Private folder', parentId: null, createdAt: 1, updatedAt: 2, ownerAccountId }),
    inkDb.notes.put(note as never),
    inkDb.syncOps.put(createSyncOperation('notes', document.id, note.id, note)),
    inkDb.blobs.put({ sha256: source, blob: new Blob(['private PDF']) }),
    inkDb.blob_chunks.put({ sha256: source, chunkIndex: 0, cachedAt: 1, lastAccessedAt: 1, totalLength: 4, data: new Blob(['page']) }),
    inkDb.thumbnails.put({ key: 'preview-1', sha256: source, page: 1, dataUrl: 'data:image/png;base64,AAAA' }),
    inkDb.workspaceSnapshots.put({ id: 'snapshot', workspaceId: document.id, createdAt: 1, kind: 'manual', label: 'Private',
      storageSource: 'cloud', cloudOnly: true }),
    inkDb.kv.bulkPut([
      { key: 'workspace-sync:scope-a', value: { cursor: 9, remoteHydratedWorkspaces: { [document.id]: 9 } } },
      { key: 'workspace-sync-owner:scope-a', value: sessionA.accountId },
      { key: 'workspace-snapshot-meta:v1:snapshot', value: { workspaceId: document.id, label: 'Private' } },
    ]),
  ]);
  return document;
}

describe('account session guard', () => {
  const local = new Map<string, string>();
  const cacheDelete = vi.fn(async () => true);
  beforeEach(async () => {
    local.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => local.set(key, value),
      removeItem: (key: string) => local.delete(key),
    });
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('caches', { keys: async () => ['inkos-private-cache'], delete: cacheDelete });
    cacheDelete.mockClear();
    finishAccountLogin();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.unstubAllGlobals();
  });

  it('keeps A locked when logged out and when B signs in, then reuses A’s cached annotations', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    const document = await seed();
    await initializeLibrary();
    const expectedOwner = accountOwnerScope(sessionA.serverUrl, sessionA.accountId);
    expect(await inkDb.documents.get(document.id)).toMatchObject({ ownerAccountId: expectedOwner });
    expect(await inkDb.folders.get('private-folder')).toMatchObject({ ownerAccountId: expectedOwner });
    openTab(document.id);
    await useInkStore.getState().hydrateWorkspace(document.id);
    expect(useInkStore.getState().notesByTarget[target]).toHaveLength(1);

    await signOutAccount('keep-locked');
    expect(useInkStore.getState()).toMatchObject({ activeTabId: null, notesByTarget: {}, openTabIds: [] });
    expect((await inkDb.blobs.get(source))?.blob).toBeDefined();
    await initializeLibrary();
    openTab(document.id);
    await useInkStore.getState().hydrateWorkspace(document.id);
    expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['device']);
    expect(useInkStore.getState().folders).toEqual([]);
    expect(useInkStore.getState().notesByTarget).toEqual({});

    useInkStore.setState({ workspaceSettings: sessionB });
    await prepareAccountCache(sessionB);
    await refreshLibrary();
    expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['device']);
    expect(await countPendingAccountSyncOps(sessionB)).toBe(0);

    useInkStore.setState({ workspaceSettings: sessionA });
    await prepareAccountCache(sessionA);
    await refreshLibrary();
    openTab(document.id);
    await useInkStore.getState().hydrateWorkspace(document.id);
    expect(useInkStore.getState().notesByTarget[target]?.[0]).toMatchObject(note);
    expect(await countPendingAccountSyncOps(sessionA)).toBe(1);
  });

  it('purges abandoned legacy account rows before a tokenless library can display them', async () => {
    await seed();
    useInkStore.setState({ hydrated: true });
    await initializeLibrary();
    expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['device']);
    expect(await inkDb.notes.count()).toBe(0);
    expect(await inkDb.blobs.count()).toBe(0);
    expect(await inkDb.folders.count()).toBe(0);
  });

  it('wipes cached sources, snapshots, metadata and queued operations and preserves device workspaces', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    await seed(sessionA.accountId);
    await inkDb.chunkBlobs.bulkPut(['chunk-snapshot:private:content', 'chunk-snapshot:device:content', 'migration-content']
      .map((contentHash) => ({ contentHash, createdAt: 1, data: new ArrayBuffer(0) })));
    await initializeLibrary();
    await signOutAccount('wipe');
    expect(await inkDb.documents.toCollection().primaryKeys()).toEqual(['device']);
    expect(await inkDb.chunkBlobs.toCollection().primaryKeys()).toEqual(['chunk-snapshot:device:content', 'migration-content']);
    for (const table of [inkDb.folders, inkDb.notes, inkDb.blobs, inkDb.blob_chunks, inkDb.thumbnails,
      inkDb.syncOps, inkDb.workspaceSnapshots]) expect(await table.count()).toBe(0);
    expect(await inkDb.kv.get('workspace-sync:scope-a')).toBeUndefined();
    expect(await inkDb.kv.get('workspace-snapshot-meta:v1:snapshot')).toBeUndefined();
    expect(cacheDelete).toHaveBeenCalledWith('inkos-private-cache');
    expect(useInkStore.getState().documents).toEqual([]);
    expect(useInkStore.getState().workspaceSettings.authToken).toBe('');
    expect(local.get('inkos:session-guard:token-refresh')).toBeUndefined();
  });

  it('keeps editing on a transient error and immediately locks on an authenticated 401', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    await seed(sessionA.accountId);
    await initializeLibrary();
    openTab('private');
    const unsubscribe = subscribeAuthenticatedSyncError((error, config) => { revokeAccountSession(error, config); });
    const fetch = vi.fn(async () => Response.json({}, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(createSyncClient(sessionA).getMe()).rejects.toMatchObject({ status: 503 });
      expect(useInkStore.getState().activeTabId).toBe('private');
      expect(await inkDb.notes.count()).toBe(1);
      fetch.mockImplementation(async () => Response.json({}, { status: 401 }));
      await expect(createSyncClient(sessionA).getMe()).rejects.toMatchObject({ status: 401 });
      expect(getAccountGuardState()).toBe('revoked');
      expect(useInkStore.getState()).toMatchObject({ documents: [], activeTabId: null, notesByTarget: {} });
      await restoreAccountSessionGuard();
      expect(useInkStore.getState().workspaceSettings).toMatchObject({ authToken: '', accountId: undefined });
      expect((await inkDb.kv.get('settings'))?.value).toMatchObject({ workspaceSettings: { authToken: '', accountId: undefined } });
      expect(await inkDb.documents.get('private')).toMatchObject({ ownerAccountId: accountOwnerScope(sessionA.serverUrl, sessionA.accountId) });
      expect((await inkDb.kv.get('account-session:locked-accounts'))?.value).toMatchObject({
        [accountOwnerScope(sessionA.serverUrl, sessionA.accountId)!]: true,
      });
      expect(await inkDb.blobs.count()).toBe(1);
      expect(await inkDb.notes.count()).toBe(1);
      await initializeLibrary();
      expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['device']);
    } finally { unsubscribe(); }
  });

  describe('authenticated cursor refresh', () => {
    const accountProfile = { name: 'Test User', username: 'test-user', avatarUrl: `${serverUrl}/avatar` };
    const session = { ...sessionA, accountId: '11111111-2222-4333-8444-555555555555', refreshToken: 'refresh-a', accountProfile };
    const cursorUrl = `${serverUrl}/api/sync/cursor-window`;
    const refreshUrl = `${serverUrl}/api/id/refresh`;
    const cursor = { oldestRetainedCursor: 1, headCursor: 9 };
    const initialGet = ['GET', cursorUrl, `Bearer ${session.authToken}`];
    const refreshPost = ['POST', refreshUrl, null];
    const refresh = vi.fn<() => Promise<Response>>();
    const rawFetch = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input) === refreshUrl) return refresh();
      if (String(input) === cursorUrl && new Headers(init?.headers).get('Authorization') === 'Bearer rotated-a') {
        return Response.json(cursor);
      }
      return Response.json({}, { status: 401 });
    });
    let cleanup: () => void;

    function requests() {
      return rawFetch.mock.calls.map(([input, init]) => [init?.method, String(input), new Headers(init?.headers).get('Authorization')]);
    }

    beforeEach(() => {
      useInkStore.setState({ workspaceSettings: session, hydrated: true });
      refresh.mockReset().mockResolvedValue(Response.json({}, { status: 401 }));
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('fetch', rawFetch.mockClear());
      const uninstall = installAccountSessionGuard();
      const unsubscribe = subscribeAuthenticatedSyncError((error, config) => { revokeAccountSession(error, config); });
      cleanup = () => { unsubscribe(); uninstall(); };
    });

    afterEach(async () => {
      cleanup();
      await restoreAccountSessionGuard();
    });

    it('rotates both tokens for a UUID account and retries with a live signal without losing the profile', async () => {
      refresh.mockResolvedValueOnce(Response.json({ access_token: 'rotated-a', refresh_token: 'rotated-refresh-a' }));
      await expect(createSyncClient(session).cursorWindow()).resolves.toEqual(cursor);
      expect(requests()).toEqual([initialGet, refreshPost, ['GET', cursorUrl, 'Bearer rotated-a']]);
      const [initial, post, retry] = rawFetch.mock.calls;
      expect(JSON.parse(String(post[1]?.body))).toEqual({ refresh_token: session.refreshToken });
      expect(initial[1]?.signal?.aborted).toBe(false);
      expect(retry[1]?.signal?.aborted).toBe(false);
      expect(useInkStore.getState().workspaceSettings).toMatchObject({
        accountId: session.accountId, authToken: 'rotated-a', refreshToken: 'rotated-refresh-a', accountProfile,
      });
      expect(getAccountGuardState()).toBe('ready');
      expect((await inkDb.kv.get('settings'))?.value).toMatchObject({ workspaceSettings: {
        authToken: 'rotated-a', refreshToken: 'rotated-refresh-a', accountId: session.accountId,
      } });
      expect(local.get('inkos:session-guard:token-refresh')).toContain('rotated-a');
    });

    it('re-reads IndexedDB tokens under the cross-window lock before refreshing a stale request', async () => {
      const requestedLocks: string[] = [];
      vi.stubGlobal('navigator', { onLine: true, locks: { request: vi.fn(async (name: string, callback: () => Promise<unknown>) => {
        requestedLocks.push(name);
        return callback();
      }) } });
      await inkDb.kv.put({ key: 'settings', value: { workspaceSettings: {
        ...session, authToken: 'rotated-from-db', refreshToken: 'fresh-refresh',
      } } });
      rawFetch.mockImplementation(async (input, init) => {
        if (String(input) === refreshUrl) return refresh();
        if (new Headers(init?.headers).get('Authorization') === 'Bearer rotated-from-db') return Response.json(cursor);
        return Response.json({}, { status: 401 });
      });
      await expect(createSyncClient(session).cursorWindow()).resolves.toEqual(cursor);
      expect(requestedLocks).toContain('inkos:id-refresh');
      expect(refresh).not.toHaveBeenCalled();
      expect(requests()).toEqual([initialGet, ['GET', cursorUrl, 'Bearer rotated-from-db']]);
      expect(useInkStore.getState().workspaceSettings).toMatchObject({ authToken: 'rotated-from-db', refreshToken: 'fresh-refresh' });
    });

    it('uses a newer localStorage token snapshot and does not post the stale refresh token', async () => {
      const requestedLocks: string[] = [];
      vi.stubGlobal('navigator', { onLine: true, locks: { request: vi.fn(async (name: string, callback: () => Promise<unknown>) => {
        requestedLocks.push(name);
        return callback();
      }) } });
      local.set('inkos:session-guard:token-refresh', JSON.stringify({
        type: 'token-refreshed', accountId: session.accountId, serverUrl, authToken: 'rotated-from-snapshot',
        refreshToken: 'fresh-refresh', rotatedAt: Date.now(),
      }));
      rawFetch.mockImplementation(async (input, init) => {
        if (String(input) === refreshUrl) return refresh();
        if (new Headers(init?.headers).get('Authorization') === 'Bearer rotated-from-snapshot') return Response.json(cursor);
        return Response.json({}, { status: 401 });
      });
      await expect(createSyncClient(session).cursorWindow()).resolves.toEqual(cursor);
      expect(requestedLocks).toContain('inkos:id-refresh');
      expect(refresh).not.toHaveBeenCalled();
      expect(requests()).toEqual([initialGet, ['GET', cursorUrl, 'Bearer rotated-from-snapshot']]);
      expect(useInkStore.getState().workspaceSettings.authToken).toBe('rotated-from-snapshot');
    });

    it('shares one refresh across blob HEAD, URL and presign requests', async () => {
      rawFetch.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === refreshUrl) return refresh();
        if (new Headers(init?.headers).get('Authorization') !== 'Bearer rotated-a') {
          return Response.json({}, { status: 401 });
        }
        if (url.endsWith('/api/blobs/hash') && init?.method === 'HEAD') {
          return new Response(null, { status: 200, headers: { 'Content-Length': '4', 'Accept-Ranges': 'bytes' } });
        }
        if (url.endsWith('/api/blobs/hash/url?ttl=1800&purpose=export')) {
          return Response.json({ direct: true, url: 'https://cdn.example.test/hash', expires_at: Math.ceil(Date.now() / 1000) + 600,
            supports_range: true, size: 4 });
        }
        if (url.endsWith('/api/blobs/hash/presign-upload')) return Response.json({ already_exists: true });
        return Response.json({}, { status: 404 });
      });
      refresh.mockResolvedValueOnce(Response.json({ access_token: 'rotated-a', refresh_token: 'rotated-refresh-a' }));
      const client = createSyncClient(session);
      const [head, url, plan] = await Promise.all([
        client.headBlob('hash'), client.getBlobUrl('hash', 'export'),
        client.presignBlobUpload('hash', { size: 4, content_type: 'application/pdf', multipart_threshold: 1 }),
      ]);
      expect(head).toMatchObject({ exists: true, contentLength: 4, acceptRanges: true });
      expect(url?.size).toBe(4);
      expect(plan).toEqual({ already_exists: true });
      expect(refresh).toHaveBeenCalledOnce();
      expect(rawFetch.mock.calls.filter(([input]) => String(input) === refreshUrl)).toHaveLength(1);
      expect(rawFetch.mock.calls.filter(([input, init]) => String(input).includes('/api/blobs/') &&
        new Headers(init?.headers).get('Authorization') === 'Bearer rotated-a')).toHaveLength(3);
    });

    it('retries an in-flight blob 401 with the already-rotated token without re-refreshing', async () => {
      let releaseSlowBlob401!: () => void;
      const slowBlob401 = new Promise<void>((resolve) => { releaseSlowBlob401 = resolve; });
      rawFetch.mockImplementation(async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get('Authorization');
        if (url === refreshUrl) return refresh();
        if (url.endsWith('/api/blobs/slow-hash') && init?.method === 'HEAD' && auth !== 'Bearer rotated-a') {
          await slowBlob401;
          return Response.json({}, { status: 401 });
        }
        if (auth !== 'Bearer rotated-a') return Response.json({}, { status: 401 });
        if (url.endsWith('/api/blobs/slow-hash') && init?.method === 'HEAD') {
          return new Response(null, { status: 200, headers: { 'Content-Length': '8', 'Accept-Ranges': 'bytes' } });
        }
        return Response.json({ ok: true });
      });
      refresh.mockResolvedValueOnce(Response.json({ access_token: 'rotated-a', refresh_token: 'rotated-refresh-a' }));
      const client = createSyncClient(session);
      const slowHead = client.headBlob('slow-hash');
      await fetch(`${session.serverUrl}/api/sync/pull`, { headers: { Authorization: `Bearer ${session.authToken}` } });
      expect(useInkStore.getState().workspaceSettings.authToken).toBe('rotated-a');
      releaseSlowBlob401();
      await expect(slowHead).resolves.toMatchObject({ exists: true, contentLength: 8, acceptRanges: true });
      expect(refresh).toHaveBeenCalledOnce();
      expect(getAccountGuardState()).toBe('ready');
    });

    it.each(['HTTP 500', 'network error'])('shares a deferred refresh on %s without retrying or revoking either request', async (failure) => {
      let started!: () => void;
      let release!: () => void;
      const refreshing = new Promise<void>((resolve) => { started = resolve; });
      const deferred = new Promise<void>((resolve) => { release = resolve; });
      refresh.mockImplementation(async () => {
        started();
        await deferred;
        if (failure === 'network error') throw new TypeError('Failed to fetch');
        return Response.json({}, { status: 500 });
      });
      const client = createSyncClient(session);
      const pending = Promise.allSettled([client.cursorWindow(), client.cursorWindow()]);
      await Promise.race([refreshing, pending]);
      release();
      const results = await pending;
      expect(requests()).toEqual([initialGet, initialGet, refreshPost]);
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: expect.any(SyncHttpError) });
        expect(result).toMatchObject({ reason: { status: 401 } });
      }
      expect(getAccountGuardState()).toBe('ready');
      expect(useInkStore.getState().workspaceSettings).toMatchObject({
        authToken: session.authToken, refreshToken: session.refreshToken, accountProfile,
      });
    });

    it('revokes the UUID session when refresh returns 401', async () => {
      await expect(createSyncClient(session).cursorWindow()).rejects.toMatchObject({ status: 401 });
      expect(requests()).toEqual([initialGet, refreshPost]);
      expect(getAccountGuardState()).toBe('revoked');
    });

    it('revokes a legacy PAT or self-hosted password session on 401 without refreshing', async () => {
      useInkStore.setState({ workspaceSettings: sessionA });
      await expect(createSyncClient(sessionA).cursorWindow()).rejects.toMatchObject({ status: 401 });
      expect(requests()).toEqual([initialGet]);
      expect(getAccountGuardState()).toBe('revoked');
    });
  });

  it('classifies account revocation separately from cloud access restrictions', () => {
    for (const problem of [401, 4401, { status: 403, detail: 'ACCOUNT_BANNED' },
      { status: 403, detail: 'ACCOUNT_SUSPENDED' }, { status: 403, code: 'USER_BANNED' },
      { status: 403, code: 'SESSION_REVOKED' }]) {
      expect(classifyAuthRevocation(problem)).toBe(true);
    }
    for (const problem of [402, 403, 426, 4402, 4403, 4426, 429, 502, 503, 504,
      { status: 403, code: 'ENTITLEMENT_DISABLED' }, { status: 403, detail: 'forbidden' },
      { status: 402 }, { status: 426 }, new DOMException('Aborted', 'AbortError'), new TypeError('Offline')]) {
      expect(classifyAuthRevocation(problem)).toBe(false);
    }
    expect(revokeAccountSession(401, {})).toBe(false);
  });

  it('keeps routine auth expiry locked and reserves cache wiping for explicit account revocation', () => {
    for (const expiry of [401, 4401, { status: 401, code: 'SESSION_EXPIRED' }]) {
      expect(classifyAuthRevocation(expiry)).toBe(true);
      expect(classifyRevocationDisposition(expiry)).toBe('keep-locked');
    }
    for (const banned of [
      { status: 403, code: 'ACCOUNT_BANNED' }, { status: 403, message: 'ACCOUNT_SUSPENDED' },
      { status: 403, detail: { code: 'USER_BANNED' } }, { status: 403, detail: { detail: 'SESSION_REVOKED' } },
    ]) {
      expect(classifyAuthRevocation(banned)).toBe(true);
      expect(classifyRevocationDisposition(banned)).toBe('wipe');
    }
    expect(classifyRevocationDisposition({ status: 403, code: 'SESSION_REVOKED' })).toBe('wipe');
  });

  it.each([
    { status: 403, code: 'SESSION_REVOKED' }, { status: 403, code: 'ACCOUNT_BANNED' },
    { status: 403, code: 'ACCOUNT_SUSPENDED' }, { status: 403, code: 'USER_BANNED' },
  ])('wipes account cache for explicit revocation $code', async (problem) => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    const document = await seed(sessionA.accountId);
    expect(revokeAccountSession(problem, sessionA)).toBe(true);
    await restoreAccountSessionGuard();
    expect(await inkDb.documents.get(document.id)).toBeUndefined();
    expect(await inkDb.blobs.count()).toBe(0);
    expect(getAccountGuardState()).toBe('revoked');
  });

  it('deduplicates concurrent sign-out IndexedDB mutations under the session-guard lock', async () => {
    const document = await seed(sessionA.accountId);
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    let enterLock!: () => void;
    let releaseLock!: () => void;
    const entered = new Promise<void>((resolve) => { enterLock = resolve; });
    const held = new Promise<void>((resolve) => { releaseLock = resolve; });
    const lockNames: string[] = [];
    vi.stubGlobal('navigator', { onLine: true, locks: { request: vi.fn(async (name: string, callback: () => Promise<void>) => {
      lockNames.push(name);
      if (lockNames.length === 1) {
        enterLock();
        await held;
      }
      return callback();
    }) } });
    const first = signOutAccount('wipe', true);
    await entered;
    const eventText = local.get('inkos:session-guard:event');
    expect(eventText).toBeDefined();
    const event = JSON.parse(eventText!);
    // Model another window finishing the same event while this window waits for the lock.
    await inkDb.kv.put({ key: 'account-session:applied-event', value: event.id });
    releaseLock();
    await first;
    expect(lockNames).toContain('inkos:session-guard-apply');
    expect(await inkDb.documents.get(document.id)).toBeDefined();
    expect(getAccountGuardState()).toBe('revoked');
  });

  it('adopts valid TokenRefreshed messages from BroadcastChannel and storage events', async () => {
    vi.stubGlobal('window', new EventTarget());
    let connection: { onmessage: ((event: MessageEvent) => void) | null; close: () => void } | undefined;
    class TestBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      close = vi.fn();
      constructor(_name: string) { connection = this; }
      postMessage = vi.fn();
    }
    Object.assign(window, { BroadcastChannel: TestBroadcastChannel });
    useInkStore.setState({ workspaceSettings: { ...sessionA, authToken: 'old-token', refreshToken: 'old-refresh' } });
    const uninstall = installAccountSessionGuard();
    const message = { type: 'token-refreshed', accountId: sessionA.accountId, serverUrl,
      authToken: 'new-token', refreshToken: 'new-refresh', rotatedAt: 100 };
    connection?.onmessage?.({ data: message } as MessageEvent);
    await vi.waitFor(() => expect(useInkStore.getState().workspaceSettings).toMatchObject({
      authToken: 'new-token', refreshToken: 'new-refresh',
    }));
    expect(await inkDb.kv.get('settings')).toBeUndefined();

    const event = new Event('storage') as StorageEvent;
    Object.defineProperties(event, { key: { value: 'inkos:session-guard:token-refresh' }, newValue: { value: JSON.stringify({
      ...message, authToken: 'storage-token', refreshToken: 'storage-refresh', rotatedAt: 101,
    }) } });
    window.dispatchEvent(event);
    await vi.waitFor(() => expect(useInkStore.getState().workspaceSettings.authToken).toBe('storage-token'));
    connection?.onmessage?.({ data: { ...message, authToken: 'out-of-order', rotatedAt: 100 } } as MessageEvent);
    connection?.onmessage?.({ data: { ...message, authToken: 'storage-token', refreshToken: 'storage-refresh', rotatedAt: 102 } } as MessageEvent);
    await Promise.resolve();
    expect(useInkStore.getState().workspaceSettings).toMatchObject({ authToken: 'storage-token', refreshToken: 'storage-refresh' });
    uninstall();
  });

  it('ignores token refresh messages for another account or server origin', async () => {
    vi.stubGlobal('window', new EventTarget());
    let connection: { onmessage: ((event: MessageEvent) => void) | null } | undefined;
    class TestBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      close = vi.fn();
      constructor(_name: string) { connection = this; }
      postMessage = vi.fn();
    }
    Object.assign(window, { BroadcastChannel: TestBroadcastChannel });
    useInkStore.setState({ workspaceSettings: { ...sessionA, authToken: 'old-token', refreshToken: 'old-refresh' } });
    const uninstall = installAccountSessionGuard();
    for (const payload of [
      { type: 'token-refreshed', accountId: 'account-b', serverUrl, authToken: 'foreign-account', rotatedAt: 100 },
      { type: 'token-refreshed', accountId: sessionA.accountId, serverUrl: 'https://other.example.test', authToken: 'foreign-server', rotatedAt: 101 },
    ]) connection?.onmessage?.({ data: payload } as MessageEvent);
    await Promise.resolve();
    expect(useInkStore.getState().workspaceSettings.authToken).toBe('old-token');
    uninstall();
  });

  it('never wipes IndexedDB for entitlement, payment, forbidden, or upgrade restrictions', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    const document = await seed(sessionA.accountId);
    const restrictions = [4403, 4402, 4426, 403, { status: 403, code: 'ENTITLEMENT_DISABLED' },
      { status: 402 }, { status: 426 }];
    for (const restriction of restrictions) {
      expect(revokeAccountSession(restriction, sessionA)).toBe(false);
    }
    expect(getAccountGuardState()).toBe('ready');
    expect(await inkDb.documents.get(document.id)).toBeDefined();
    expect(await inkDb.blobs.get(source)).toBeDefined();
    expect(await inkDb.blob_chunks.count()).toBe(1);
    expect(await inkDb.thumbnails.count()).toBe(1);
    expect(await inkDb.notes.count()).toBe(1);
  });

  it('strictly isolates the same accountId across different server origins and preserves bare legacy owners', async () => {
    const cloudSession = { ...defaultWorkspaceSettings, authToken: 'tok-cloud', accountId: 'same-id', serverUrl: 'https://cloud.a.test' };
    const selfSession = { ...defaultWorkspaceSettings, authToken: 'tok-self', accountId: 'same-id', serverUrl: 'https://self.b.test' };
    const cloudOwner = accountOwnerScope(cloudSession.serverUrl, cloudSession.accountId)!;
    const selfOwner = accountOwnerScope(selfSession.serverUrl, selfSession.accountId)!;
    const cloudDoc = { ...newDocument('board', 'Cloud doc', 'cloud-doc'), syncState: 'synced' as const, ownerAccountId: cloudOwner };
    const selfDoc = { ...newDocument('board', 'Self doc', 'self-doc'), syncState: 'synced' as const, ownerAccountId: selfOwner };
    const legacyDoc = { ...newDocument('board', 'Legacy doc', 'legacy-doc'), syncState: 'synced' as const, ownerAccountId: 'same-id' };
    const cloudFolder = { id: 'f-cloud', name: 'Cloud', parentId: null, createdAt: 1, updatedAt: 1, ownerAccountId: cloudOwner };
    const selfFolder = { id: 'f-self', name: 'Self', parentId: null, createdAt: 1, updatedAt: 1, ownerAccountId: selfOwner };
    const legacyFolder = { id: 'f-legacy', name: 'Legacy', parentId: null, createdAt: 1, updatedAt: 1, ownerAccountId: 'same-id' };

    expect(isAccountRecordVisible(cloudDoc, cloudSession)).toBe(true);
    expect(isAccountRecordVisible(selfDoc, cloudSession)).toBe(false);
    expect(isAccountRecordVisible(cloudDoc, selfSession)).toBe(false);
    expect(isAccountRecordVisible(legacyDoc, cloudSession)).toBe(true);
    expect(isAccountRecordVisible(legacyDoc, selfSession)).toBe(true);

    expect(filterAccountDocuments([cloudDoc, selfDoc, legacyDoc], cloudSession).map(({ id }) => id))
      .toEqual(['cloud-doc', 'legacy-doc']);
    expect(filterAccountDocuments([cloudDoc, selfDoc, legacyDoc], selfSession).map(({ id }) => id))
      .toEqual(['self-doc', 'legacy-doc']);
    expect(filterAccountFolders([cloudFolder, selfFolder, legacyFolder], cloudSession).map(({ id }) => id))
      .toEqual(['f-cloud', 'f-legacy']);

    await inkDb.documents.bulkPut([cloudDoc, selfDoc, legacyDoc]);
    await inkDb.syncOps.bulkPut([
      { ...createSyncOperation('documents', cloudDoc.id, cloudDoc.id, cloudDoc, 1), ownerAccountId: cloudOwner },
      { ...createSyncOperation('documents', selfDoc.id, selfDoc.id, selfDoc, 2), ownerAccountId: selfOwner },
      { ...createSyncOperation('documents', legacyDoc.id, legacyDoc.id, legacyDoc, 3), ownerAccountId: 'same-id' },
    ]);
    expect((await readAccountSyncOperations(cloudSession)).map(({ documentId }) => documentId).sort())
      .toEqual(['cloud-doc', 'legacy-doc']);
    expect((await readAccountSyncOperations(selfSession)).map(({ documentId }) => documentId).sort())
      .toEqual(['legacy-doc', 'self-doc']);
  });

  it('uses a single read-only pass without syncVersions reads on warm prepareAccountCache and reuses data in initializeLibrary', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    const document = await seed();
    await inkDb.syncVersions.bulkPut(
      Array.from({ length: 20 }, (_, i) => ({
        key: `scope-a:strokes:s-${i}`,
        documentId: document.id,
        timestamp: 1,
        opId: `op-${i}`,
      })),
    );

    // Cold boot: runs tagLegacyRecords once and persists the migration marker.
    await initializeLibrary();
    expect((await inkDb.kv.get('account-session:legacy-tagged-v1'))?.value).toBe(true);

    // Warm prepareAccountCache: 0 syncVersions scans, 1 scan each of documents/folders/syncOps, 0 rw transactions.
    const syncVersionsToArray = vi.spyOn(inkDb.syncVersions, 'toArray');
    const documentsToArray = vi.spyOn(inkDb.documents, 'toArray');
    const foldersToArray = vi.spyOn(inkDb.folders, 'toArray');
    const syncOpsToArray = vi.spyOn(inkDb.syncOps, 'toArray');
    const syncOpsCount = vi.spyOn(inkDb.syncOps, 'count');
    const documentsBulkPut = vi.spyOn(inkDb.documents, 'bulkPut');
    const foldersBulkPut = vi.spyOn(inkDb.folders, 'bulkPut');
    const transactionSpy = vi.spyOn(inkDb, 'transaction');

    try {
      const prepared = await prepareAccountCache(sessionA);
      expect(prepared).toBeDefined();
      expect(prepared?.documents.map(({ id }) => id).sort()).toEqual(['device', 'private']);
      expect(prepared?.folders.map(({ id }) => id)).toEqual(['private-folder']);
      expect(prepared?.syncOpsCount).toBe(1);
      expect(syncVersionsToArray).toHaveBeenCalledTimes(0);
      expect(documentsToArray).toHaveBeenCalledTimes(1);
      expect(foldersToArray).toHaveBeenCalledTimes(1);
      expect(syncOpsToArray).toHaveBeenCalledTimes(1);
      expect(documentsBulkPut).toHaveBeenCalledTimes(0);
      expect(foldersBulkPut).toHaveBeenCalledTimes(0);
      expect(transactionSpy.mock.calls.filter(([mode]) => mode === 'rw')).toHaveLength(0);

      // Warm initializeLibrary: reuses preloaded documents, folders, and syncOpsCount.
      syncVersionsToArray.mockClear();
      documentsToArray.mockClear();
      foldersToArray.mockClear();
      syncOpsToArray.mockClear();
      syncOpsCount.mockClear();
      useInkStore.setState({ libraryReady: false, documents: [], folders: [] });

      await initializeLibrary();
      expect(useInkStore.getState().libraryReady).toBe(true);
      expect(useInkStore.getState().documents.map(({ id }) => id).sort()).toEqual(['device', 'private']);
      expect(useInkStore.getState().folders.map(({ id }) => id)).toEqual(['private-folder']);
      expect(syncVersionsToArray).toHaveBeenCalledTimes(0);
      expect(documentsToArray).toHaveBeenCalledTimes(1);
      expect(foldersToArray).toHaveBeenCalledTimes(1);
      expect(syncOpsToArray).toHaveBeenCalledTimes(1);
      expect(syncOpsCount).toHaveBeenCalledTimes(0);
    } finally {
      syncVersionsToArray.mockRestore();
      documentsToArray.mockRestore();
      foldersToArray.mockRestore();
      syncOpsToArray.mockRestore();
      syncOpsCount.mockRestore();
      documentsBulkPut.mockRestore();
      foldersBulkPut.mockRestore();
      transactionSpy.mockRestore();
    }
  });

  it('falls back to tagLegacyRecords when the marker is absent or untagged synced records or legacyBindingKey exist', async () => {
    const expectedOwner = accountOwnerScope(sessionA.serverUrl, sessionA.accountId)!;
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });

    // Case 1: marker absent with legacy untagged synced document.
    const doc1 = { ...newDocument('board', 'Legacy 1', 'legacy-1'), syncState: 'synced' as const, ownerAccountId: undefined };
    await inkDb.documents.put(doc1);
    await inkDb.syncVersions.put({ key: 'scope-1:documents:legacy-1', documentId: 'legacy-1', timestamp: 1, opId: 'op-legacy-1' });
    const syncVersionsToArray = vi.spyOn(inkDb.syncVersions, 'toArray');

    try {
      await prepareAccountCache(sessionA);
      expect(syncVersionsToArray).toHaveBeenCalledTimes(1);
      expect(await inkDb.documents.get('legacy-1')).toMatchObject({ ownerAccountId: expectedOwner });
      expect((await inkDb.kv.get('account-session:legacy-tagged-v1'))?.value).toBe(true);

      // Case 2: marker present, but an untagged synced document is introduced.
      syncVersionsToArray.mockClear();
      const doc2 = { ...newDocument('board', 'Legacy 2', 'legacy-2'), syncState: 'synced' as const, ownerAccountId: undefined };
      await inkDb.documents.put(doc2);

      await prepareAccountCache(sessionA);
      expect(syncVersionsToArray).toHaveBeenCalledTimes(1);
      expect(await inkDb.documents.get('legacy-2')).toMatchObject({ ownerAccountId: expectedOwner });

      // Case 3: marker present, but legacyBindingKey is present with an untagged unsynced document.
      syncVersionsToArray.mockClear();
      const doc3 = { ...newDocument('board', 'Legacy 3', 'legacy-3'), syncState: 'unsynced' as const, ownerAccountId: undefined };
      await inkDb.documents.put(doc3);
      await inkDb.kv.put({ key: 'workspace-sync-account', value: 'legacy-scope' });

      await prepareAccountCache(sessionA);
      expect(syncVersionsToArray).toHaveBeenCalledTimes(1);
      expect(await inkDb.documents.get('legacy-3')).toMatchObject({ ownerAccountId: expectedOwner });
      expect(await inkDb.kv.get('workspace-sync-account')).toBeUndefined();
    } finally {
      syncVersionsToArray.mockRestore();
    }
  });

  it('skips syncVersions.toArray during migrated sign-out wipe while still deleting syncVersions and clears marker on wipe-device', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    const document = await seed(sessionA.accountId);
    await inkDb.syncVersions.put({
      key: 'scope-a:notes:private-note',
      documentId: document.id,
      timestamp: 1,
      opId: 'op-private-note',
    });
    await initializeLibrary();
    expect((await inkDb.kv.get('account-session:legacy-tagged-v1'))?.value).toBe(true);

    const syncVersionsToArray = vi.spyOn(inkDb.syncVersions, 'toArray');
    try {
      await signOutAccount('wipe');
      expect(syncVersionsToArray).toHaveBeenCalledTimes(0);
      expect(await inkDb.syncVersions.count()).toBe(0);

      await signOutAccount('wipe-device');
      expect(await inkDb.kv.get('account-session:legacy-tagged-v1')).toBeUndefined();
    } finally {
      syncVersionsToArray.mockRestore();
    }
  });

  it('uses targeted version ownership to tag a later local-only unowned row after the migration marker', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    await initializeLibrary();
    expect((await inkDb.kv.get('account-session:legacy-tagged-v1'))?.value).toBe(true);

    const legacy = { ...newDocument('board', 'Version-only legacy', 'version-only'),
      syncState: 'local-only' as const, ownerAccountId: undefined };
    await inkDb.documents.put(legacy);
    await inkDb.syncVersions.put({
      key: 'scope-a:documents:entity-with-other-id',
      documentId: legacy.id,
      timestamp: 1,
      opId: 'op-version-only',
    });

    const syncVersionsToArray = vi.spyOn(inkDb.syncVersions, 'toArray');
    try {
      const prepared = await prepareAccountCache(sessionA);
      expect(prepared?.documents.find(({ id }) => id === legacy.id)?.ownerAccountId)
        .toBe(accountOwnerScope(sessionA.serverUrl, sessionA.accountId));
      expect(await inkDb.documents.get(legacy.id)).toMatchObject({ ownerAccountId: accountOwnerScope(sessionA.serverUrl, sessionA.accountId) });
      expect(syncVersionsToArray).toHaveBeenCalledTimes(1);
    } finally {
      syncVersionsToArray.mockRestore();
    }
  });
});
