import { inkDb, personalInkDb, type AccountOwned, type CachedDocument, type CachedFolder, type InkOSDB } from './inkDb';
import { workspaceContentScope, workspaceContainsTarget } from './workspaceContent';
import { clearActiveSuiteProfile } from '../sync/ssoClient';
import { abortAuthenticatedSyncRequests, isObservedSyncRequest, isSameTrustedOrigin, markTransientAuthResponse, type SyncOperation } from '../sync/syncClient';
import { accountOwnerScope, authenticatedAccountId, isLegacyBareAccountId, matchesAccountOwner, syncOperationOwner } from '../sync/accountOwnerScope';
import { cancelBlobUploadsForDocuments } from '../sync/smartBlobUpload';
import { allDocumentBlobHashes } from '../sync/workspaceBlobReferences';
import { useInkStore } from '../store/useInkStore';
import { useTransferStore } from '../store/transferStore';
import type { WorkspaceSettings } from '../types/ink';
import { isNetworkResilienceError } from '../sync/networkGuard';

export type CacheDisposition = 'wipe' | 'keep-locked' | 'keep-local' | 'wipe-device';
export type PreparedAccountCache = {
  documents: CachedDocument[];
  folders: CachedFolder[];
  syncOpsCount: number;
};
type Session = {
  authToken?: string;
  accountId?: string;
  serverUrl?: string;
  refreshToken?: string;
  syncMode?: WorkspaceSettings['syncMode'];
};
type SignOut = { id: string; accountId: string | null; disposition: CacheDisposition; revoked: boolean };
type GuardState = 'ready' | 'signing-out' | 'revoked';

const channelName = 'inkos-session-guard';
const eventKey = 'inkos:session-guard:event';
const gateKey = 'inkos:session-guard:revoked';
const appliedKey = 'account-session:applied-event';
const lastAccountKey = 'account-session:last-account';
const lockedKey = 'account-session:locked-accounts';
const scopePrefix = 'workspace-sync-owner:';
const cursorPrefix = 'workspace-sync:';
const unknownOwner = 'inkos:unidentified-account';
const legacyBindingKey = 'workspace-sync-account';
const legacyTaggedKey = 'account-session:legacy-tagged-v1';
const settingsKey = 'settings';
const cacheRegistryKey = 'onDemandCacheRegistry';

let state: GuardState = readStorage(gateKey) ? 'revoked' : 'ready';
let generation = 0;
let transition: Promise<void> | undefined;
let blocked = false;
let foreignCache = false;
let explicitGuestAccount: Session | undefined;
const listeners = new Set<() => void>();
const disconnectors = new Set<() => void | Promise<void>>();
const accountResolvers = new Set<() => Session | undefined>();
const seen = new Set<string>();

function readStorage(key: string) {
  try { return globalThis.localStorage?.getItem(key); } catch { return null; }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch { /* IndexedDB also records the session transition. */ }
}

export function getAccountGuardState() { return state; }
export function accountSessionGuardNeedsRestore() { return Boolean(readStorage(eventKey) || transition); }
export function accountSessionGeneration() { return generation; }
export function invalidateAccountWork(): void {
  generation++;
  abortAuthenticatedSyncRequests();
}
export function accountCacheBlocked() { return blocked; }
export function hasForeignAccountCache() { return foreignCache; }
export function subscribeAccountGuard(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setGuard(next: GuardState) {
  state = next;
  for (const listener of listeners) listener();
}

export function registerAccountDisconnector(disconnect: () => void | Promise<void>) {
  disconnectors.add(disconnect);
  return () => { disconnectors.delete(disconnect); };
}

export function registerGuestAccountResolver(resolve: () => Session | undefined) {
  accountResolvers.add(resolve);
  return () => { accountResolvers.delete(resolve); };
}

function personalSession(): Session {
  if (inkDb === personalInkDb) {
    const settings = useInkStore.getState().workspaceSettings;
    return settings.authToken ? settings : explicitGuestAccount ?? settings;
  }
  for (const resolve of accountResolvers) {
    const session = resolve();
    if (session) return session;
  }
  return explicitGuestAccount ?? {};
}

export { authenticatedAccountId } from '../sync/accountOwnerScope';

/** Only explicit guest-to-account actions should read personal session preferences. */
export async function readPersonalAccountSettings(): Promise<Partial<WorkspaceSettings> | undefined> {
  if (state !== 'ready' || blocked) return;
  const event = storedEvent(readStorage(eventKey));
  if (event && (await personalInkDb.kv.get(appliedKey))?.value !== event.id) return;
  const settings = (await personalInkDb.kv.get(settingsKey))?.value as { workspaceSettings?: WorkspaceSettings } | undefined;
  if (state === 'ready' && !blocked) {
    explicitGuestAccount = settings?.workspaceSettings;
    return settings?.workspaceSettings;
  }
}

export function isAccountRecordVisible(record: AccountOwned, session: Session): boolean {
  return !record.ownerAccountId || matchesAccountOwner(record.ownerAccountId, authenticatedAccountId(session));
}

export function filterAccountDocuments(rows: CachedDocument[], session: Session): CachedDocument[] {
  const hidden = new Set(rows.filter((row) => !isAccountRecordVisible(row, session)).map(({ id }) => id));
  if (!hidden.size) return rows;
  return rows.filter(({ id, parentWorkspaceId }) => !hidden.has(id) && !(parentWorkspaceId && hidden.has(parentWorkspaceId)));
}

export function filterAccountFolders<T extends AccountOwned & { id: string; parentId: string | null }>(rows: T[], session: Session): T[] {
  const hidden = new Set(rows.filter((row) => !isAccountRecordVisible(row, session)).map(({ id }) => id));
  if (!hidden.size) return rows;
  // A folder's private ancestors can never be navigated via a differently tagged child.
  for (let size = -1; size !== hidden.size;) {
    size = hidden.size;
    for (const { id, parentId } of rows) if (parentId && hidden.has(parentId)) hidden.add(id);
  }
  return rows.filter(({ id }) => !hidden.has(id));
}

export function classifyAuthRevocation(errorOrStatus: unknown): boolean {
  if (isNetworkResilienceError(errorOrStatus)) return false;
  if (globalThis.navigator?.onLine === false || errorOrStatus instanceof TypeError) return false;
  if (typeof errorOrStatus === 'number') return [401, 4401].includes(errorOrStatus);
  if (!errorOrStatus || typeof errorOrStatus !== 'object') return false;
  const error = errorOrStatus as { name?: string; status?: number; code?: unknown; detail?: unknown; message?: string };
  if (/abort/i.test(error.name ?? '')) return false;
  if (error.status === 401 || error.code === 4401) return true;
  if (error.status !== 403) return false;
  const codes = /\b(?:ACCOUNT_BANNED|ACCOUNT_SUSPENDED|USER_BANNED|SESSION_REVOKED)\b/i;
  const detail = error.detail && typeof error.detail === 'object'
    ? error.detail as { code?: unknown; detail?: unknown; message?: unknown }
    : undefined;
  return [error.code, error.message, error.detail, detail?.code, detail?.detail, detail?.message]
    .some((value) => codes.test(String(value ?? '')));
}

export async function registerSyncAccountScope(scope: string, accountId: string | undefined, db = personalInkDb) {
  if (accountId) await db.kv.put({ key: scopePrefix + scope, value: accountId });
}

export async function readSyncAccountScope(scope: string, db = personalInkDb): Promise<string | undefined> {
  const value = (await db.kv.get(scopePrefix + scope))?.value;
  return typeof value === 'string' ? value : undefined;
}

const accountStates = new Set(['synced', 'cloud-only', 'pinned-offline', 'syncing', 'error']);

function hasUntaggedLegacyDocuments(documents: CachedDocument[]): boolean {
  let byId: Map<string, CachedDocument> | undefined;
  for (const doc of documents) {
    if (doc.ownerAccountId) continue;
    if (doc.serverRevision != null || doc.remoteUpdatedAt != null || accountStates.has(doc.syncState)) return true;
    if (doc.parentWorkspaceId) {
      byId ??= new Map(documents.map((entry) => [entry.id, entry]));
      if (byId.get(doc.parentWorkspaceId)?.ownerAccountId) return true;
    }
  }
  return false;
}

function needsLegacyTaggingFallback(
  documents: CachedDocument[],
  cursors: { key: string }[],
  ownersByScope: Map<string, string>,
  binding: { value: unknown } | undefined,
): boolean {
  return Boolean(binding) ||
    cursors.some(({ key }) => !ownersByScope.has(key.slice(cursorPrefix.length))) ||
    hasUntaggedLegacyDocuments(documents);
}

async function tagLegacyRecords(db: InkOSDB, fallback?: string) {
  const [documents, folders, cursors, scopeOwners, versions, binding, lastAccount] = await Promise.all([
    db.documents.toArray(), db.folders.toArray(), db.kv.where('key').startsWith(cursorPrefix).toArray(),
    db.kv.where('key').startsWith(scopePrefix).toArray(), db.syncVersions.toArray(),
    db.kv.get(legacyBindingKey), db.kv.get(lastAccountKey),
  ]);
  const last = typeof lastAccount?.value === 'string' ? lastAccount.value : fallback;
  const ownersByScope = new Map(scopeOwners.map(({ key, value }) => [key.slice(scopePrefix.length), String(value)]));
  const legacyOwner = last || unknownOwner;
  const documentOwners = new Map<string, string>();
  const folderOwners = new Map<string, string>();
  const documentIds = new Set(documents.map(({ id }) => id));
  for (const { key, value } of cursors) {
    const scope = key.slice(cursorPrefix.length);
    const owner = ownersByScope.get(scope) ?? legacyOwner;
    if (documentIds.has(scope)) documentOwners.set(scope, owner);
    if (!value || typeof value !== 'object') continue;
    const cursor = value as Record<string, unknown>;
    if (typeof cursor.workspaceId === 'string') documentOwners.set(cursor.workspaceId, owner);
    for (const field of ['remoteHydratedWorkspaces', 'cachedWorkspaces', 'localWorkspaces', 'dirtySnapshots', 'snapshotDates']) {
      const entries = cursor[field];
      if (entries && typeof entries === 'object') for (const id of Object.keys(entries)) documentOwners.set(id, owner);
    }
  }
  for (const { key, documentId } of versions) {
    if (!documentId) continue;
    const [scope, collection] = key.split(':');
    const owner = ownersByScope.get(scope) ?? legacyOwner;
    if (collection === 'folders') folderOwners.set(documentId, owner);
    else documentOwners.set(documentId, owner);
  }
  const hasLegacyBinding = cursors.some(({ key }) => !ownersByScope.has(key.slice(cursorPrefix.length))) || Boolean(binding);
  if (typeof binding?.value === 'string' && last && !ownersByScope.has(binding.value)) {
    ownersByScope.set(binding.value, last);
    await registerSyncAccountScope(binding.value, last, db);
  }
  if (binding && last) await db.kv.delete(legacyBindingKey);
  const byId = new Map(documents.map((doc) => [doc.id, doc]));
  const changed = [];
  for (const doc of documents) {
    if (doc.ownerAccountId) continue;
    const direct = documentOwners.get(doc.id);
    const legacy = doc.serverRevision != null || doc.remoteUpdatedAt != null || accountStates.has(doc.syncState) ||
      (hasLegacyBinding && doc.syncState !== 'local-only');
    const owner = direct || (legacy ? legacyOwner : undefined);
    if (owner) { doc.ownerAccountId = owner; changed.push(doc); }
  }
  for (const doc of documents) {
    const owner = doc.parentWorkspaceId ? byId.get(doc.parentWorkspaceId)?.ownerAccountId : undefined;
    if (owner && !doc.ownerAccountId) { doc.ownerAccountId = owner; changed.push(doc); }
    if (doc.folderId && doc.ownerAccountId) folderOwners.set(doc.folderId, doc.ownerAccountId);
  }
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  for (const [id, owner] of folderOwners) {
    const parentId = foldersById.get(id)?.parentId;
    if (parentId && !folderOwners.has(parentId)) folderOwners.set(parentId, owner);
  }
  const changedFolders = folders.filter((folder) => !folder.ownerAccountId && folderOwners.has(folder.id));
  for (const folder of changedFolders) folder.ownerAccountId = folderOwners.get(folder.id);
  if (changed.length) await db.documents.bulkPut(changed);
  if (changedFolders.length) await db.folders.bulkPut(changedFolders);
  if (!(binding && !last)) await db.kv.put({ key: legacyTaggedKey, value: true });
  return { documents, folders, ownersByScope, cursors };
}

async function ensureLegacyRecordsTagged(db: InkOSDB, fallback?: string) {
  const tagged = await db.kv.get(legacyTaggedKey);
  if (tagged?.value) {
    const [documents, folders, cursors, scopeOwners, binding] = await Promise.all([
      db.documents.toArray(),
      db.folders.toArray(),
      db.kv.where('key').startsWith(cursorPrefix).toArray(),
      db.kv.where('key').startsWith(scopePrefix).toArray(),
      db.kv.get(legacyBindingKey),
    ]);
    const ownersByScope = new Map(scopeOwners.map(({ key, value }) => [key.slice(scopePrefix.length), String(value)]));
    if (!needsLegacyTaggingFallback(documents, cursors, ownersByScope, binding)) {
      return { documents, folders, ownersByScope, cursors };
    }
  }
  return tagLegacyRecords(db, fallback);
}

function lockMap(value: unknown): Record<string, true> {
  return value && typeof value === 'object' ? value as Record<string, true> : {};
}

function isLocked(locked: Record<string, true>, owner: string): boolean {
  return Object.keys(locked).some((key) => matchesAccountOwner(key, owner) || matchesAccountOwner(owner, key));
}

function collectLegacyPinCandidates(
  documents: CachedDocument[],
  folders: CachedFolder[],
  syncOps: SyncOperation[],
  activeOwner?: string,
) {
  if (!activeOwner || isLegacyBareAccountId(activeOwner)) {
    return { pinnedDocuments: [] as CachedDocument[], pinnedFolders: [] as CachedFolder[], pinnedSyncOps: [] as SyncOperation[] };
  }
  const isMatchingLegacy = (owner?: string | null) =>
    Boolean(owner && isLegacyBareAccountId(owner) && matchesAccountOwner(owner, activeOwner));
  const documentIds = new Set<string>();
  const pinnedDocuments: CachedDocument[] = [];
  for (const row of documents) {
    if (!matchesAccountOwner(row.ownerAccountId, activeOwner)) continue;
    documentIds.add(row.id);
    if (isMatchingLegacy(row.ownerAccountId)) pinnedDocuments.push({ ...row, ownerAccountId: activeOwner });
  }
  const folderIds = new Set<string>();
  const pinnedFolders: CachedFolder[] = [];
  for (const row of folders) {
    if (!matchesAccountOwner(row.ownerAccountId, activeOwner)) continue;
    folderIds.add(row.id);
    if (isMatchingLegacy(row.ownerAccountId)) pinnedFolders.push({ ...row, ownerAccountId: activeOwner });
  }
  const pinnedSyncOps: SyncOperation[] = [];
  for (const op of syncOps) {
    const owner = syncOperationOwner(op);
    const shouldPin = owner ? isMatchingLegacy(owner) : (op.collection === 'folders' ? folderIds : documentIds).has(op.documentId);
    if (shouldPin) pinnedSyncOps.push({ ...op, ownerAccountId: activeOwner });
  }
  return { pinnedDocuments, pinnedFolders, pinnedSyncOps };
}

function applyPinnedRecords(
  documents: CachedDocument[],
  folders: CachedFolder[],
  pinnedDocuments: CachedDocument[],
  pinnedFolders: CachedFolder[],
) {
  const pinnedDocsById = pinnedDocuments.length ? new Map(pinnedDocuments.map((doc) => [doc.id, doc])) : undefined;
  const pinnedFoldersById = pinnedFolders.length ? new Map(pinnedFolders.map((folder) => [folder.id, folder])) : undefined;
  return {
    documents: pinnedDocsById ? documents.map((doc) => pinnedDocsById.get(doc.id) ?? doc) : documents,
    folders: pinnedFoldersById ? folders.map((folder) => pinnedFoldersById.get(folder.id) ?? folder) : folders,
  };
}

function computeAccountCacheState(
  session: Session,
  accountId: string | undefined,
  documents: CachedDocument[],
  folders: CachedFolder[],
  cursors: { key: string }[],
  ownersByScope: Map<string, string>,
  syncOps: SyncOperation[],
  locked: Record<string, true>,
  effectiveLast: string | undefined,
) {
  const owners = new Set<string>();
  for (const doc of documents) if (doc.ownerAccountId) owners.add(doc.ownerAccountId);
  for (const folder of folders) if (folder.ownerAccountId) owners.add(folder.ownerAccountId);
  for (const { key } of cursors) {
    owners.add(ownersByScope.get(key.slice(cursorPrefix.length)) ?? (effectiveLast || unknownOwner));
  }
  for (const op of syncOps) {
    const owner = syncOperationOwner(op);
    if (owner) owners.add(owner);
  }
  return {
    stale: session.authToken?.trim() ? [] : [...owners].filter((owner) => !isLocked(locked, owner)),
    hasForeign: [...owners].some((owner) => !matchesAccountOwner(owner, accountId)),
  };
}

async function pinLegacyAccountRecords(db: InkOSDB, activeOwner?: string) {
  if (!activeOwner || isLegacyBareAccountId(activeOwner)) return;
  const isMatchingLegacy = (owner?: string | null) =>
    Boolean(owner && isLegacyBareAccountId(owner) && matchesAccountOwner(owner, activeOwner));
  const ownedDocuments = await db.documents.filter((row) => matchesAccountOwner(row.ownerAccountId, activeOwner)).toArray();
  const ownedFolders = await db.folders.filter((row) => matchesAccountOwner(row.ownerAccountId, activeOwner)).toArray();
  const documentIds = new Set(ownedDocuments.map(({ id }) => id));
  const folderIds = new Set(ownedFolders.map(({ id }) => id));
  const pinnedDocuments = ownedDocuments.filter((row) => isMatchingLegacy(row.ownerAccountId))
    .map((row) => ({ ...row, ownerAccountId: activeOwner }));
  const pinnedFolders = ownedFolders.filter((row) => isMatchingLegacy(row.ownerAccountId))
    .map((row) => ({ ...row, ownerAccountId: activeOwner }));
  const writes: Promise<unknown>[] = [
    db.syncOps.filter((op) => {
      const owner = syncOperationOwner(op);
      return owner ? isMatchingLegacy(owner) : (op.collection === 'folders' ? folderIds : documentIds).has(op.documentId);
    }).modify({ ownerAccountId: activeOwner }),
  ];
  if (pinnedDocuments.length) writes.push(db.documents.bulkPut(pinnedDocuments));
  if (pinnedFolders.length) writes.push(db.folders.bulkPut(pinnedFolders));
  await Promise.all(writes);
}

function localWorkspaceIds() {
  return new Set(useInkStore.getState().documents.filter((document: CachedDocument) =>
    document.syncState === 'local-only' && !document.ownerAccountId).map(({ id }) => id));
}

export async function prepareAccountCache(session: Session, db = personalInkDb): Promise<PreparedAccountCache | undefined> {
  if (db !== personalInkDb) return;
  const accountId = authenticatedAccountId(session);
  const fast = await db.transaction('r', [db.documents, db.folders, db.kv, db.syncOps], async () => {
    const tagged = await db.kv.get(legacyTaggedKey);
    if (!tagged?.value) return { fallback: true as const };
    const [documents, folders, cursors, scopeOwners, binding, lastAccountRow, lockedRow, syncOps] = await Promise.all([
      db.documents.toArray(),
      db.folders.toArray(),
      db.kv.where('key').startsWith(cursorPrefix).toArray(),
      db.kv.where('key').startsWith(scopePrefix).toArray(),
      db.kv.get(legacyBindingKey),
      db.kv.get(lastAccountKey),
      db.kv.get(lockedKey),
      db.syncOps.toArray(),
    ]);
    const ownersByScope = new Map(scopeOwners.map(({ key, value }) => [key.slice(scopePrefix.length), String(value)]));
    if (needsLegacyTaggingFallback(documents, cursors, ownersByScope, binding)) {
      return { fallback: true as const };
    }
    const previousLast = typeof lastAccountRow?.value === 'string' ? lastAccountRow.value : undefined;
    const lastAccountNeedsUpdate = Boolean(accountId && previousLast !== accountId);
    const effectiveLast = accountId || previousLast;
    const locked = lockMap(lockedRow?.value);
    const { stale, hasForeign } = computeAccountCacheState(
      session, accountId, documents, folders, cursors, ownersByScope, syncOps, locked, effectiveLast,
    );
    const { pinnedDocuments, pinnedFolders, pinnedSyncOps } = collectLegacyPinCandidates(documents, folders, syncOps, accountId);
    return {
      fallback: false as const,
      documents,
      folders,
      syncOpsCount: syncOps.length,
      stale,
      hasForeign,
      lastAccountNeedsUpdate,
      pinnedDocuments,
      pinnedFolders,
      pinnedSyncOps,
    };
  });

  let result: {
    stale: string[];
    hasForeign: boolean;
    documents: CachedDocument[];
    folders: CachedFolder[];
    syncOpsCount: number;
  };
  if (!fast.fallback) {
    const needsWrite = fast.lastAccountNeedsUpdate ||
      fast.pinnedDocuments.length > 0 ||
      fast.pinnedFolders.length > 0 ||
      fast.pinnedSyncOps.length > 0;
    if (needsWrite) {
      await db.transaction('rw', [db.documents, db.folders, db.kv, db.syncOps], async () => {
        const writes: Promise<unknown>[] = [];
        if (fast.lastAccountNeedsUpdate && accountId) writes.push(db.kv.put({ key: lastAccountKey, value: accountId }));
        if (fast.pinnedDocuments.length) writes.push(db.documents.bulkPut(fast.pinnedDocuments));
        if (fast.pinnedFolders.length) writes.push(db.folders.bulkPut(fast.pinnedFolders));
        if (fast.pinnedSyncOps.length) writes.push(db.syncOps.bulkPut(fast.pinnedSyncOps));
        await Promise.all(writes);
      });
    }
    const applied = applyPinnedRecords(fast.documents, fast.folders, fast.pinnedDocuments, fast.pinnedFolders);
    result = {
      stale: fast.stale,
      hasForeign: fast.hasForeign,
      documents: applied.documents,
      folders: applied.folders,
      syncOpsCount: fast.syncOpsCount,
    };
  } else {
    result = await db.transaction('rw', [db.documents, db.folders, db.kv, db.syncVersions, db.syncOps], async () => {
      const { documents, folders, ownersByScope, cursors } = await tagLegacyRecords(db, accountId || session.accountId);
      const [lockedRow, lastAccountRow, syncOps] = await Promise.all([
        db.kv.get(lockedKey),
        db.kv.get(lastAccountKey),
        db.syncOps.toArray(),
      ]);
      const previousLast = typeof lastAccountRow?.value === 'string' ? lastAccountRow.value : undefined;
      const lastAccountNeedsUpdate = Boolean(accountId && previousLast !== accountId);
      const effectiveLast = accountId || previousLast;
      const locked = lockMap(lockedRow?.value);
      const { stale, hasForeign } = computeAccountCacheState(
        session, accountId, documents, folders, cursors, ownersByScope, syncOps, locked, effectiveLast,
      );
      const { pinnedDocuments, pinnedFolders, pinnedSyncOps } = collectLegacyPinCandidates(documents, folders, syncOps, accountId);
      const writes: Promise<unknown>[] = [];
      if (lastAccountNeedsUpdate && accountId) writes.push(db.kv.put({ key: lastAccountKey, value: accountId }));
      if (pinnedDocuments.length) writes.push(db.documents.bulkPut(pinnedDocuments));
      if (pinnedFolders.length) writes.push(db.folders.bulkPut(pinnedFolders));
      if (pinnedSyncOps.length) writes.push(db.syncOps.bulkPut(pinnedSyncOps));
      if (writes.length) await Promise.all(writes);
      const applied = applyPinnedRecords(documents, folders, pinnedDocuments, pinnedFolders);
      return {
        stale,
        hasForeign,
        documents: applied.documents,
        folders: applied.folders,
        syncOpsCount: syncOps.length,
      };
    });
  }

  foreignCache = result.hasForeign;
  if (result.stale.length) {
    for (const owner of result.stale) await purgeAccountLocalCache(owner, db, false);
    return undefined;
  }
  return {
    documents: result.documents,
    folders: result.folders,
    syncOpsCount: result.syncOpsCount,
  };
}

async function clearBrowserAccountCache(ids: Set<string>, hashes: Set<string>, all: boolean) {
  try {
    const storage = globalThis.localStorage;
    for (const key of Object.keys(storage ?? {})) {
      const belongs = [...ids].some((id) => key.split(':').includes(id));
      const checkpoint = key.startsWith('inkos:popout-ink:') ? storage.getItem(key) : undefined;
      if ((checkpoint && (all || [...ids].some((id) => checkpoint.includes(JSON.stringify(id))))) ||
        (key.startsWith('inkos:camera:') && belongs)) storage.removeItem(key);
    }
    globalThis.sessionStorage?.removeItem('inkos.oidc.pkce');
  } catch { /* Storage is optional in some runtimes. */ }
  const cacheStorage = globalThis.caches;
  if (!cacheStorage) return;
  for (const name of await cacheStorage.keys()) {
    if (/^inkos[-_:].*(account|private|workspace|blob|pdf|thumbnail)/i.test(name)) {
      await cacheStorage.delete(name);
      continue;
    }
    const cache = await cacheStorage.open(name);
    const requests = await cache.keys();
    for (const request of requests) {
      const pathname = new URL(request.url).pathname;
      if (/^\/api\/(?:sync|blobs?|workspaces?|auth)(?:\/|$)/.test(pathname) ||
          pathname.split('/').some((part) => hashes.has(part))) await cache.delete(request);
    }
  }
}

export async function purgeAccountLocalCache(accountId?: string | null, db = personalInkDb, clearMemory = true): Promise<void> {
  if (clearMemory && db === inkDb) {
    const localIds = localWorkspaceIds();
    const store = useInkStore.getState();
    store.clearAccountWorkspaceMemory();
    store.discardPrivatePendingEdits(localIds);
    useTransferStore.getState().resetTransferStore();
    await Promise.all([...disconnectors].map((disconnect) => disconnect()));
    await store.flushPersistence().catch(() => undefined);
    store.discardPrivatePendingEdits(localIds);
  }
  const { ids, hashes, all } = await db.transaction('rw', db.tables, async () => {
    const { documents, folders, ownersByScope, cursors } = await ensureLegacyRecordsTagged(db, accountId || undefined);
    const owns = (owner?: string | null) => Boolean(owner && (!accountId || matchesAccountOwner(owner, accountId) || owner === unknownOwner));
    const included = ({ ownerAccountId }: AccountOwned) => owns(ownerAccountId);
    const removed = documents.filter(included);
    const ids = new Set(removed.map(({ id }) => id));
    const remaining = documents.filter(({ id }) => !ids.has(id));
    const folderIds = new Set(folders.filter(included).map(({ id }) => id));
    const foreignOps = await db.syncOps.filter((op) => Boolean(syncOperationOwner(op) && !owns(syncOperationOwner(op)))).limit(1).count();
    const all = !remaining.some(({ ownerAccountId }) => ownerAccountId) && !folders.some((f) => f.ownerAccountId && !folderIds.has(f.id)) &&
      ![...ownersByScope.values()].some((owner) => !owns(owner)) && !foreignOps;
    const roots = removed.filter(({ parentWorkspaceId }) => !parentWorkspaceId || !ids.has(parentWorkspaceId));
    const scopes = roots.map(({ id }) => workspaceContentScope(id, removed));
    const privateTarget = (target: Parameters<typeof workspaceContainsTarget>[1]) => scopes.some((scope) => workspaceContainsTarget(scope, target));
    const keepScopes = remaining.filter(({ parentWorkspaceId }) => !parentWorkspaceId)
      .map(({ id }) => workspaceContentScope(id, remaining));
    const removeTarget = (target: Parameters<typeof workspaceContainsTarget>[1]) =>
      (privateTarget(target) || all) && !keepScopes.some((scope) => workspaceContainsTarget(scope, target));
    const hashes = new Set(removed.flatMap(allDocumentBlobHashes));
    const retainedHashes = new Set(remaining.flatMap(allDocumentBlobHashes));
    const scopesToDelete = new Set<string>();
    for (const { key } of cursors) {
      const scope = key.slice(cursorPrefix.length);
      if (all || !ownersByScope.has(scope) || owns(ownersByScope.get(scope))) scopesToDelete.add(scope);
    }
    for (const [scope, owner] of ownersByScope) if (all || owns(owner)) scopesToDelete.add(scope);
    for (const table of [db.images, db.clips]) {
      await table.each(({ targetId, imageSha256, imageBlobHash }) => {
        for (const hash of [imageSha256, imageBlobHash]) {
          if (hash) (removeTarget(targetId) ? hashes : retainedHashes).add(hash);
        }
      });
    }
    const removeHash = (hash: string) => !retainedHashes.has(hash) && (all || hashes.has(hash));
    for (const table of [db.strokes, db.notes, db.clips, db.docRefs, db.pageFrames, db.images]) {
      await table.filter(({ targetId }) => removeTarget(targetId)).delete();
    }
    const keptIds = new Set(remaining.map(({ id }) => id));
    const keptFolders = new Set(folders.filter(({ id }) => !folderIds.has(id)).map(({ id }) => id));
    const removeId = (id: string) => ids.has(id) || (all && !keptIds.has(id));
    const snapshotMetaPrefix = 'workspace-snapshot-meta:v1:';
    const snapshotMediaPrefix = 'snapshot-media:';
    const snapshotMediaToKeep = new Set<string>();
    const snapshotMediaToDelete = new Set<string>();
    for (const { value } of await db.kv.where('key').startsWith(snapshotMetaPrefix).toArray()) {
      const { workspaceId, mediaHashes } = (value ?? {}) as { workspaceId?: string; mediaHashes?: string[] };
      if (!workspaceId || !Array.isArray(mediaHashes)) continue;
      const hashes = removeId(workspaceId) ? snapshotMediaToDelete : snapshotMediaToKeep;
      for (const hash of mediaHashes) hashes.add(hash);
    }
    const removeOp = (op: AccountOwned & { documentId: string; collection: string; value?: unknown }) => {
      const owner = syncOperationOwner(op);
      if (owner) return owns(owner);
      return op.collection === 'folders'
        ? folderIds.has(op.documentId) || all && !keptFolders.has(op.documentId) : removeId(op.documentId);
    };
    await Promise.all([
      db.documents.bulkDelete([...ids]), db.folders.bulkDelete([...folderIds]),
      db.blobs.filter(({ sha256 }) => removeHash(sha256)).delete(),
      db.blob_chunks.filter(({ sha256 }) => removeHash(sha256)).delete(),
      db.thumbnails.filter(({ sha256 }) => removeHash(sha256)).delete(),
      db.syncOps.filter(removeOp).delete(),
      db.syncVersions.filter(({ key, documentId }) => {
        const scope = key.split(':', 1)[0];
        return scopesToDelete.has(scope) || !ownersByScope.has(scope) &&
          (documentId ? ids.has(documentId) || folderIds.has(documentId) : all);
      }).delete(),
      db.ftsEntries.filter(({ docId }) => removeId(docId)).delete(),
      db.spatialLinks.filter(({ workspaceId, from, to }) => removeId(workspaceId) || privateTarget(from.targetId) || privateTarget(to.targetId)).delete(),
      db.workspaceSnapshots.filter(({ workspaceId }) => removeId(workspaceId)).delete(),
    ]);
    const detachedFolders = remaining.filter(({ folderId }) => folderId && folderIds.has(folderId));
    if (detachedFolders.length) await db.documents.bulkPut(detachedFolders.map((doc) => ({ ...doc, folderId: null })));
    const registry = (await db.kv.get(cacheRegistryKey))?.value;
    if (Array.isArray(registry)) {
      const keep = registry.flatMap((entry) => {
        if (!entry || !Array.isArray(entry.workspaceIds) || removeHash(entry.sha256)) return [];
        const workspaceIds = entry.workspaceIds.filter((id: string) => !removeId(id));
        return workspaceIds.length ? [{ ...entry, workspaceIds }] : [];
      });
      await db.kv.put({ key: cacheRegistryKey, value: keep });
    }
    const sessionKeys = new Set(['workspace-session', 'remote-session-state', 'local-session-state', 'handled-remote-session',
      'lastSyncStatus', 'pending-sync-on-exit', 'pdf-chunk-cache-bytes', legacyBindingKey, 'last-active-tool-wheel']);
    await db.kv.filter(({ key, value }) => sessionKeys.has(key) || key.startsWith('inkos:popout-ink:') ||
      (key.startsWith('pdf-fts:') && removeId(key.slice(8))) ||
      (key.startsWith(snapshotMetaPrefix) && removeId((value as { workspaceId?: string } | undefined)?.workspaceId ?? '')) ||
      (key.startsWith('snapshot-delete:') && typeof value === 'string' && removeId(value)) ||
      (key.startsWith(snapshotMediaPrefix) && !snapshotMediaToKeep.has(key.slice(snapshotMediaPrefix.length)) &&
        (all || snapshotMediaToDelete.has(key.slice(snapshotMediaPrefix.length)))) ||
      [...scopesToDelete].some((scope) => key === cursorPrefix + scope || key === scopePrefix + scope)).delete();
    const locked = lockMap((await db.kv.get(lockedKey))?.value);
    if (accountId) for (const owner of Object.keys(locked)) if (matchesAccountOwner(owner, accountId)) delete locked[owner];
    await db.kv.put({ key: lockedKey, value: all ? {} : locked });
    return { ids, hashes, all };
  });
  await clearBrowserAccountCache(ids, hashes, all);
}

function parseEvent(value: unknown): SignOut | undefined {
  if (!value || typeof value !== 'object') return;
  const event = value as Partial<SignOut>;
  if (typeof event.id === 'string' && (event.accountId === null || typeof event.accountId === 'string') &&
      typeof event.revoked === 'boolean' && ['wipe', 'keep-locked', 'keep-local', 'wipe-device'].includes(event.disposition ?? '')) return event as SignOut;
}

function storedEvent(value: string | null) {
  try { return value ? parseEvent(JSON.parse(value)) : undefined; } catch { return undefined; }
}

async function updateStoredSession(event: SignOut) {
  const db = personalInkDb;
  await db.transaction('rw', [db.kv, db.documents, db.folders, db.syncVersions, db.syncOps], async () => {
    await ensureLegacyRecordsTagged(db, event.accountId || undefined);
    if (event.disposition === 'keep-local') {
      const owns = (row: AccountOwned) => !row.ownerAccountId || matchesAccountOwner(row.ownerAccountId, event.accountId) || row.ownerAccountId === unknownOwner;
      const localDocuments = await db.documents.filter(owns).toArray();
      const localFolders = await db.folders.filter(owns).toArray();
      const localIds = new Set([...localDocuments, ...localFolders].map(({ id }) => id));
      const scopeOwners = await db.kv.where('key').startsWith(scopePrefix).toArray();
      const knownScopes = new Set(scopeOwners.map(({ key }) => key.slice(scopePrefix.length)));
      const detachedScopes = new Set(scopeOwners.filter(({ value }) => !event.accountId ||
        typeof value === 'string' && (matchesAccountOwner(value, event.accountId) || value === unknownOwner))
        .map(({ key }) => key.slice(scopePrefix.length)));
      for (const { key } of await db.kv.where('key').startsWith(cursorPrefix).toArray()) {
        const scope = key.slice(cursorPrefix.length);
        if (!knownScopes.has(scope)) detachedScopes.add(scope);
      }
      await db.documents.filter(owns).modify((row) => {
        delete row.ownerAccountId;
        delete row.serverRevision;
        delete row.remoteUpdatedAt;
        row.syncState = 'local-only';
        row.pinnedOffline = false;
        row.syncError = undefined;
        row.onDemandCachedAt = null;
      });
      await db.folders.filter(owns).modify((row) => { delete row.ownerAccountId; });
      // These account cursors would otherwise re-tag detached records during the next boot.
      await db.kv.filter(({ key }) => detachedScopes.has(key.slice(cursorPrefix.length)) && key.startsWith(cursorPrefix) ||
        detachedScopes.has(key.slice(scopePrefix.length)) && key.startsWith(scopePrefix) ||
        key === legacyBindingKey || key === lastAccountKey).delete();
      await db.syncVersions.filter(({ key, documentId }) => {
        const scope = key.split(':', 1)[0];
        return detachedScopes.has(scope) || !knownScopes.has(scope) && !!documentId && localIds.has(documentId);
      }).delete();
      const locked = lockMap((await db.kv.get(lockedKey))?.value);
      delete locked[event.accountId || unknownOwner];
      await db.kv.put({ key: lockedKey, value: locked });
    }
    const stored = (await db.kv.get(settingsKey))?.value as { workspaceSettings?: Session & Record<string, unknown> } | undefined;
    if (stored?.workspaceSettings && (!event.accountId || !stored.workspaceSettings.accountId ||
        matchesAccountOwner(event.accountId, sessionOwner(stored.workspaceSettings)))) {
      const { accountProfile: _profile, ...settings } = stored.workspaceSettings;
      await db.kv.put({ key: settingsKey, value: { ...stored,
        workspaceSettings: { ...settings, authToken: '', refreshToken: undefined, accountId: undefined, syncEnabled: false,
          ...(['keep-local', 'wipe-device'].includes(event.disposition) && { syncMode: 'local', defaultSyncMode: 'local' }) } } });
    }
    if (event.accountId && event.disposition !== 'keep-local') await db.kv.put({ key: lastAccountKey, value: event.accountId });
    if (event.disposition === 'keep-locked') {
      await pinLegacyAccountRecords(db, event.accountId || undefined);
      const locked = lockMap((await db.kv.get(lockedKey))?.value);
      await db.kv.put({ key: lockedKey, value: { ...locked, [event.accountId || unknownOwner]: true } });
    }
  });
}

function sessionOwner(session: Session): string | undefined {
  try { return accountOwnerScope(session.serverUrl, session.accountId); } catch { return undefined; }
}

function receive(event: SignOut): Promise<void> {
  if (seen.has(event.id)) return transition ?? Promise.resolve();
  seen.add(event.id);
  const current = personalSession();
  explicitGuestAccount = undefined;
  const affectsCurrent = !current.accountId || !event.accountId || matchesAccountOwner(event.accountId, sessionOwner(current));
  const localIds = affectsCurrent && inkDb === personalInkDb
    ? event.disposition === 'wipe-device' ? new Set<string>() : event.disposition === 'wipe' ? localWorkspaceIds() : undefined
    : undefined;
  if (affectsCurrent) {
    invalidateAccountWork();
    blocked = true;
    setGuard(event.revoked ? 'revoked' : 'signing-out');
    if (event.revoked) writeStorage(gateKey, event.id);
    if (inkDb === personalInkDb) {
      const store = useInkStore.getState();
      if (localIds) store.discardPrivatePendingEdits(localIds);
      store.setWorkspaceSettings({ authToken: '', refreshToken: undefined, accountId: undefined, accountProfile: undefined, syncEnabled: false,
        ...(['keep-local', 'wipe-device'].includes(event.disposition) && { syncMode: 'local', defaultSyncMode: 'local' }) });
      store.clearAccountWorkspaceMemory();
      useTransferStore.getState().resetTransferStore();
    }
    clearActiveSuiteProfile();
  }
  const stopping = affectsCurrent ? [...disconnectors].map((disconnect) => disconnect()) : [];
  const work = (transition?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
    await Promise.allSettled(stopping);
    if (affectsCurrent && inkDb === personalInkDb) {
      const store = useInkStore.getState();
      await store.flushPersistence().catch(() => undefined);
      if (localIds) store.discardPrivatePendingEdits(localIds);
    }
    await updateStoredSession(event);
    if (event.disposition === 'wipe') await purgeAccountLocalCache(event.accountId, personalInkDb, false);
    if (event.disposition === 'wipe-device') {
      await personalInkDb.transaction('rw', personalInkDb.tables, async () => {
        for (const table of personalInkDb.tables) if (table.name !== personalInkDb.kv.name) await table.clear();
        await personalInkDb.kv.filter(({ key }) => key !== settingsKey && key !== appliedKey).delete();
      });
      await clearBrowserAccountCache(new Set(), new Set(), true);
    }
    await personalInkDb.kv.put({ key: appliedKey, value: event.id });
  }).then(() => {
    if (affectsCurrent && !event.revoked && state === 'signing-out') setGuard('ready');
  }).catch((error: unknown) => {
    seen.delete(event.id);
    if (affectsCurrent) setGuard('revoked');
    throw error;
  }).finally(async () => {
    if (transition === work) {
      blocked = false;
      transition = undefined;
      for (const listener of listeners) listener();
      if (affectsCurrent && ['keep-local', 'wipe-device'].includes(event.disposition) && inkDb === personalInkDb) {
        const { refreshLibrary } = await import('../store/library');
        await refreshLibrary();
        useInkStore.setState({ libraryReady: true });
      }
    }
  });
  transition = work;
  return work;
}

let channel: BroadcastChannel | undefined;

let activeRefresh: Promise<string | null> | undefined;

function toRefreshOutcome(outcome: string | null): 'failed' | 'transient' | string {
  return outcome === '' ? 'transient' : outcome ?? 'failed';
}

async function tryRefreshAccessToken(
  rawFetch: typeof fetch,
  session: Session,
): Promise<'failed' | 'transient' | string> {
  const base = session.serverUrl?.trim().replace(/\/+$/, '');
  const refreshToken = session.refreshToken?.trim();
  const isNative = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  if (!base || (!refreshToken && isNative)) return 'failed';
  if (activeRefresh) {
    return toRefreshOutcome(await activeRefresh);
  }
  const expectedToken = session.authToken?.trim();
  const expectedAccount = session.accountId;
  const expectedServerUrl = useInkStore.getState().workspaceSettings.serverUrl;
  const run = (async (): Promise<string | null> => {
    try {
      const response = await rawFetch(`${base}/api/id/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(refreshToken ? { refresh_token: refreshToken } : {}),
        credentials: isNative ? 'omit' : 'include',
        cache: 'no-store',
        redirect: 'error',
      });
      if (!response.ok) return response.status >= 500 ? '' : null;
      const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
      const nextAccess = typeof body?.access_token === 'string' ? body.access_token.trim() : '';
      const nextRefresh = typeof body?.refresh_token === 'string' ? body.refresh_token.trim() : refreshToken;
      if (!nextAccess) return null;
      const current = useInkStore.getState().workspaceSettings;
      if (current.authToken?.trim() !== expectedToken || current.accountId !== expectedAccount || current.serverUrl !== expectedServerUrl) return null;
      const applied = useInkStore.getState().replaceRefreshedTokens({
        authToken: nextAccess,
        refreshToken: nextRefresh,
        expectedAuthToken: expectedToken,
        expectedAccountId: expectedAccount,
        expectedServerUrl,
      });
      if (!applied) return null;
      return nextAccess;
    } catch {
      return '';
    }
  })().finally(() => {
    if (activeRefresh === run) activeRefresh = undefined;
  });
  activeRefresh = run;
  return toRefreshOutcome(await run);
}

export function installAccountSessionGuard(): () => void {
  const onStorage = ({ key, newValue }: StorageEvent) => {
    const event = key === eventKey ? storedEvent(newValue) : undefined;
    if (event) void receive(event).catch(() => undefined);
  };
  window.addEventListener('storage', onStorage);
  const connection = typeof window.BroadcastChannel === 'function' ? new window.BroadcastChannel(channelName) : undefined;
  channel = connection;
  if (connection) connection.onmessage = ({ data }) => {
    const event = parseEvent(data);
    if (event) void receive(event).catch(() => undefined);
  };
  // Share, ACL and integration APIs also use fetch directly. Observe their current-session
  // Bearer failures without consuming response bodies or changing anonymous requests.
  const fetchRequest = globalThis.fetch;
  const observeResponse: typeof fetch = async (input, init) => {
    const observedSync = isObservedSyncRequest(init?.headers);
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
    const headers = init?.headers ?? request?.headers;
    const authorization = headers ? new Headers(headers).get('Authorization') : null;
    const session = authorization ? personalSession() : undefined;
    const requestUrl = request?.url ?? String(input);
    const trusted = session?.serverUrl?.trim() || globalThis.location?.origin;
    const response = await fetchRequest.call(globalThis, input, init);
    if (![401, 403].includes(response.status) || response.redirected || !session?.authToken ||
        authorization !== `Bearer ${session.authToken.trim()}` || !isSameTrustedOrigin(requestUrl, trusted) ||
        !isSameTrustedOrigin(response.url || requestUrl, trusted)) return response;
    const isRefreshCall = /\/api\/id\/refresh(?:\?|$)/i.test(requestUrl);
    if (response.status === 401 && !isRefreshCall) {
      const storeSession = useInkStore.getState().workspaceSettings;
      const sameAccount = storeSession.accountId === session.accountId &&
        isSameTrustedOrigin(storeSession.serverUrl, trusted);
      const currentAccessToken = storeSession.authToken?.trim();
      const supportsRefresh = Boolean(storeSession.refreshToken?.trim() || session.accountId?.startsWith('dailyos:'));
      let refreshed: 'failed' | 'transient' | string | undefined;
      if (sameAccount && supportsRefresh && currentAccessToken && currentAccessToken !== session.authToken.trim()) {
        // Another concurrent request already rotated the access token while this request was in flight.
        refreshed = currentAccessToken;
      } else {
        const refreshToken = currentAccessToken === session.authToken.trim() &&
          storeSession.accountId === session.accountId
          ? storeSession.refreshToken?.trim()
          : undefined;
        const canRefresh = Boolean(refreshToken || session.accountId?.startsWith('dailyos:'));
        if (canRefresh) {
          refreshed = await tryRefreshAccessToken(fetchRequest, {
            ...session,
            refreshToken,
          });
        }
      }
      if (refreshed === 'transient') {
        markTransientAuthResponse(response);
        return response;
      }
      if (refreshed && refreshed !== 'failed') {
        if (init?.signal?.aborted || request?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const retryHeaders = new Headers(headers);
        retryHeaders.set('Authorization', `Bearer ${refreshed}`);
        return fetchRequest.call(globalThis, input, { ...init, headers: retryHeaders });
      }
    }
    if (observedSync) return response;
    const body = response.status === 403 ? await response.clone().json().catch(() => undefined) : undefined;
    revokeAccountSession({ status: response.status, code: body?.code ?? response.headers.get('X-InkOS-Error-Code'),
      detail: body?.detail ?? body?.message }, session);
    return response;
  };
  const guardedFetch = typeof fetchRequest === 'function'
    ? new Proxy(fetchRequest, { apply: (_fetch, _receiver, args: Parameters<typeof fetch>) => observeResponse(...args) })
    : undefined;
  if (guardedFetch) globalThis.fetch = guardedFetch;
  return () => {
    window.removeEventListener('storage', onStorage);
    connection?.close();
    if (channel === connection) channel = undefined;
    if (guardedFetch && globalThis.fetch === guardedFetch) globalThis.fetch = fetchRequest;
  };
}

export async function restoreAccountSessionGuard(): Promise<void> {
  const event = storedEvent(readStorage(eventKey));
  if (event && (await personalInkDb.kv.get(appliedKey))?.value !== event.id) await receive(event);
  if (transition) await transition;
}

export function finishAccountLogin(): void {
  writeStorage(gateKey, null);
  setGuard('ready');
}

export async function exitRevokedGateToLocal(): Promise<void> {
  if (transition) await transition.catch(() => undefined);
  blocked = false;
  writeStorage(gateKey, null);
  if (inkDb === personalInkDb) {
    const store = useInkStore.getState();
    store.setWorkspaceSettings({
      authToken: '',
      refreshToken: undefined,
      accountId: undefined,
      accountProfile: undefined,
      syncEnabled: false,
      syncMode: 'local',
      defaultSyncMode: 'local',
    });
    store.clearAccountWorkspaceMemory();
  }
  clearActiveSuiteProfile();
  try {
    const stored = (await personalInkDb.kv.get(settingsKey))?.value as { workspaceSettings?: Record<string, unknown> } | undefined;
    if (stored?.workspaceSettings) {
      const { accountProfile: _profile, ...settings } = stored.workspaceSettings;
      await personalInkDb.kv.put({
        key: settingsKey,
        value: {
          ...stored,
          workspaceSettings: {
            ...settings,
            authToken: '',
            refreshToken: undefined,
            accountId: undefined,
            syncEnabled: false,
            syncMode: 'local',
            defaultSyncMode: 'local',
          },
        },
      });
    }
  } catch {
    // Keep going so the user can always return to the local bookshelf.
  }
  setGuard('ready');
  if (inkDb === personalInkDb) {
    const { refreshLibrary } = await import('../store/library');
    await refreshLibrary().catch(() => undefined);
    useInkStore.setState({ libraryReady: true });
  }
}

function revokeServerSession(session: Session): void {
  const token = session.authToken?.trim();
  const base = session.serverUrl?.trim().replace(/\/+$/, '');
  if (!base || typeof fetch !== 'function') return;
  const isNative = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  const credentials: RequestCredentials = isNative ? 'omit' : 'include';
  if (token) {
    void fetch(`${base}/api/auth/logout`, {
      method: 'POST', headers, credentials, cache: 'no-store', redirect: 'error',
    }).catch(() => undefined);
  }
  const isFolvenId = Boolean(session.accountId?.startsWith('dailyos:') || session.refreshToken?.trim() || session.syncMode === 'cloud');
  if (!isNative || isFolvenId) {
    void fetch(`${base}/api/id/logout`, {
      method: 'POST', headers, credentials, cache: 'no-store', redirect: 'error',
    }).catch(() => undefined);
  }
}

function cleanupWebPanes(disposition: CacheDisposition, revoked: boolean, ownerScope?: string): void {
  void import('../runtime/adapter').then(({ runtimeAdapter }) => {
    const webPane = runtimeAdapter.webPane;
    if (!webPane) return;
    if (!revoked && disposition === 'wipe-device') {
      void webPane.clearProfile(undefined).catch(() => undefined);
    } else if (!revoked && disposition === 'wipe' && ownerScope) {
      void webPane.clearProfile(ownerScope).catch(() => undefined);
    } else {
      void webPane.closeAll().catch(() => undefined);
    }
  }).catch(() => undefined);
}

export function signOutAccount(disposition: CacheDisposition, revoked = false): Promise<void> {
  const session = personalSession();
  if (!session.authToken?.trim() && !['keep-local', 'wipe-device'].includes(disposition)) return transition ?? Promise.resolve();
  const owner = sessionOwner(session);
  if (!revoked) revokeServerSession(session);
  cleanupWebPanes(disposition, revoked, owner);
  const event: SignOut = { id: crypto.randomUUID(), accountId: owner || null, disposition, revoked };
  // Publish before IndexedDB work so other windows immediately drop the live session.
  const work = receive(event);
  writeStorage(eventKey, JSON.stringify(event));
  channel?.postMessage(event);
  return work;
}

export function revokeAccountSession(error: unknown, sent: Session): boolean {
  const current = personalSession();
  if (!sent.authToken?.trim() || sent.authToken.trim() !== current.authToken?.trim() ||
      (sent.serverUrl?.trim() && current.serverUrl?.trim() && !isSameTrustedOrigin(sent.serverUrl, current.serverUrl)) ||
      (sent.accountId && current.accountId && !matchesAccountOwner(sessionOwner(sent), sessionOwner(current))) ||
      !classifyAuthRevocation(error)) return false;
  void signOutAccount('wipe', true).catch(() => {
    if (inkDb === personalInkDb) {
      useInkStore.setState({ persistenceError: '无法清除本机账号缓存，请重新加载后重试' });
    }
  });
  return true;
}
