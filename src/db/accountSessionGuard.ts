import { chunkSnapshotBlobPrefix } from '../boardStore/chunkTimeMachine';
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
import { isTauriRuntime } from '../runtime/tauriIpc';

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
const tokenRefreshKey = 'inkos:session-guard:token-refresh';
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
const invalidationListeners = new Set<() => void>();
const disconnectors = new Set<() => void | Promise<void>>();
const accountResolvers = new Set<() => Session | undefined>();
const seen = new Set<string>();
const receivedTokenTimes = new Map<string, number>();
const lockQueues = new Map<string, Promise<void>>();

export type TokenRefreshed = {
  type: 'token-refreshed';
  accountId?: string;
  serverUrl?: string;
  authToken: string;
  refreshToken?: string;
  rotatedAt: number;
};

export async function withCrossWindowLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (locks) return locks.request(name, fn);
  const previous = lockQueues.get(name) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.catch(() => undefined).then(() => current);
  lockQueues.set(name, queued);
  await previous.catch(() => undefined);
  try { return await fn(); }
  finally {
    release();
    if (lockQueues.get(name) === queued) lockQueues.delete(name);
  }
}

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
  for (const listener of [...invalidationListeners]) {
    try { listener(); } catch { /* A background observer cannot interrupt account invalidation. */ }
  }
}
export function subscribeAccountWorkInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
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

export function classifyRevocationDisposition(errorOrStatus: unknown): 'wipe' | 'keep-locked' {
  if (!errorOrStatus || typeof errorOrStatus !== 'object') return 'keep-locked';
  const error = errorOrStatus as { status?: number; code?: unknown; detail?: unknown; message?: unknown };
  const detail = error.detail && typeof error.detail === 'object'
    ? error.detail as { code?: unknown; detail?: unknown; message?: unknown }
    : undefined;
  const fields = [error.code, error.message, error.detail, detail?.code, detail?.detail, detail?.message]
    .map((value) => String(value ?? ''));
  if (fields.some((value) => /\b(?:ACCOUNT_BANNED|ACCOUNT_SUSPENDED|USER_BANNED)\b/i.test(value))) return 'wipe';
  if (error.status === 403 && fields.some((value) => /\bSESSION_REVOKED\b/i.test(value))) return 'wipe';
  return 'keep-locked';
}

function parseTokenRefreshed(value: unknown): TokenRefreshed | undefined {
  if (!value || typeof value !== 'object') return;
  const event = value as Partial<TokenRefreshed>;
  if (event.type === 'token-refreshed' && typeof event.authToken === 'string' && event.authToken.trim() &&
      (event.refreshToken === undefined || typeof event.refreshToken === 'string') && Number.isFinite(event.rotatedAt) &&
      (event.accountId === undefined || typeof event.accountId === 'string') &&
      (event.serverUrl === undefined || typeof event.serverUrl === 'string')) return event as TokenRefreshed;
}

function sameTokenOwner(event: TokenRefreshed, current: Session): boolean {
  return Boolean(current.authToken?.trim() && event.accountId && current.accountId &&
    matchesAccountOwner(event.accountId, current.accountId) && event.serverUrl && current.serverUrl &&
    isSameTrustedOrigin(event.serverUrl, current.serverUrl));
}

async function persistSessionTokens(session: Session): Promise<void> {
  await personalInkDb.transaction('rw', personalInkDb.kv, async () => {
    const stored = (await personalInkDb.kv.get(settingsKey))?.value as { workspaceSettings?: Record<string, unknown> } | undefined;
    await personalInkDb.kv.put({ key: settingsKey, value: {
      ...stored,
      workspaceSettings: { ...stored?.workspaceSettings, ...session },
    } });
  });
}

function publishTokenRefreshed(session: Session): TokenRefreshed | undefined {
  if (!session.authToken?.trim() || !session.accountId || !session.serverUrl) return;
  const event: TokenRefreshed = { type: 'token-refreshed', accountId: session.accountId, serverUrl: session.serverUrl,
    authToken: session.authToken.trim(), refreshToken: session.refreshToken?.trim(), rotatedAt: Date.now() };
  receivedTokenTimes.set(sessionOwner(session) ?? session.accountId, event.rotatedAt);
  writeStorage(tokenRefreshKey, JSON.stringify(event));
  channel?.postMessage(event);
  return event;
}

export async function notifyAccountSessionTokensUpdated(): Promise<void> {
  const session = useInkStore.getState().workspaceSettings;
  await persistSessionTokens({ authToken: session.authToken, refreshToken: session.refreshToken,
    accountId: session.accountId, serverUrl: session.serverUrl });
  publishTokenRefreshed(session);
}

function adoptTokenRefreshed(value: unknown): void {
  const event = parseTokenRefreshed(value);
  if (!event || state !== 'ready' || blocked) return;
  const current = useInkStore.getState().workspaceSettings;
  if (!sameTokenOwner(event, current)) return;
  const owner = sessionOwner(current) ?? current.accountId ?? '';
  try {
    const snapshot = parseTokenRefreshed(JSON.parse(readStorage(tokenRefreshKey) ?? 'null'));
    if (snapshot && sameTokenOwner(snapshot, current) && snapshot.rotatedAt > event.rotatedAt) return;
  } catch { /* Ignore malformed snapshots. */ }
  if (event.rotatedAt <= (receivedTokenTimes.get(owner) ?? 0)) return;
  if (event.authToken === current.authToken?.trim() && event.refreshToken === current.refreshToken?.trim()) return;
  receivedTokenTimes.set(owner, event.rotatedAt);
  useInkStore.getState().replaceRefreshedTokens({ authToken: event.authToken, refreshToken: event.refreshToken,
    expectedAccountId: current.accountId, expectedServerUrl: current.serverUrl, persist: false });
}

export async function registerSyncAccountScope(scope: string, accountId: string | undefined, db = personalInkDb) {
  if (accountId) await db.kv.put({ key: scopePrefix + scope, value: accountId });
}

export async function readSyncAccountScope(scope: string, db = personalInkDb): Promise<string | undefined> {
  const value = (await db.kv.get(scopePrefix + scope))?.value;
  return typeof value === 'string' ? value : undefined;
}

const accountStates = new Set(['synced', 'cloud-only', 'pinned-offline', 'syncing', 'error']);

async function readAccountRecords(db: InkOSDB) {
  const [documents, folders, cursors, scopeOwners, binding, lastAccount] = await Promise.all([
    db.documents.toArray(), db.folders.toArray(), db.kv.where('key').startsWith(cursorPrefix).toArray(),
    db.kv.where('key').startsWith(scopePrefix).toArray(), db.kv.get(legacyBindingKey),
    db.kv.get(lastAccountKey),
  ]);
  const ownersByScope = new Map(scopeOwners.map(({ key, value }) => [key.slice(scopePrefix.length), String(value)]));
  return { documents, folders, cursors, ownersByScope, binding,
    lastAccount: typeof lastAccount?.value === 'string' ? lastAccount.value : undefined };
}

type AccountRecords = Awaited<ReturnType<typeof readAccountRecords>>;

function legacyCursorDocumentOwners(cursors: AccountRecords['cursors'], ownersByScope: Map<string, string>, legacyOwner: string) {
  const documentOwners = new Map<string, string>();
  for (const { key, value } of cursors) {
    const scope = key.slice(cursorPrefix.length);
    const owner = ownersByScope.get(scope) ?? legacyOwner;
    documentOwners.set(scope, owner);
    if (!value || typeof value !== 'object') continue;
    const cursor = value as Record<string, unknown>;
    if (typeof cursor.workspaceId === 'string') documentOwners.set(cursor.workspaceId, owner);
    for (const field of ['remoteHydratedWorkspaces', 'cachedWorkspaces', 'localWorkspaces', 'dirtySnapshots', 'snapshotDates']) {
      const entries = cursor[field];
      if (entries && typeof entries === 'object') for (const id of Object.keys(entries)) documentOwners.set(id, owner);
    }
  }
  return documentOwners;
}

function accountFolderOwners(documents: CachedDocument[], folders: CachedFolder[], owners = new Map<string, string>()) {
  for (const { folderId, ownerAccountId } of documents) {
    if (folderId && ownerAccountId) owners.set(folderId, ownerAccountId);
  }
  if (owners.size) {
    const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
    for (const [id, owner] of owners) {
      const parentId = foldersById.get(id)?.parentId;
      if (parentId && !owners.has(parentId)) owners.set(parentId, owner);
    }
  }
  return owners;
}

async function needsLegacyTagging(db: InkOSDB, { documents, folders, cursors, ownersByScope, binding }: AccountRecords): Promise<boolean> {
  if (binding || cursors.some(({ key }) => !ownersByScope.has(key.slice(cursorPrefix.length)))) return true;
  let byId: Map<string, CachedDocument> | undefined;
  let cursorDocuments: Map<string, string> | undefined;
  const unownedDocuments = new Set<string>();
  for (const doc of documents) {
    if (doc.ownerAccountId) continue;
    unownedDocuments.add(doc.id);
    if (doc.serverRevision != null || doc.remoteUpdatedAt != null || accountStates.has(doc.syncState)) return true;
    if (doc.parentWorkspaceId) {
      byId ??= new Map(documents.map((entry) => [entry.id, entry]));
      if (byId.get(doc.parentWorkspaceId)?.ownerAccountId) return true;
    }
    if (cursors.length) {
      cursorDocuments ??= legacyCursorDocumentOwners(cursors, ownersByScope, unknownOwner);
      if (cursorDocuments.has(doc.id)) return true;
    }
  }
  const unownedFolders = new Set(folders.filter((folder) => !folder.ownerAccountId).map(({ id }) => id));
  if (unownedFolders.size) {
    const folderOwners = accountFolderOwners(documents, folders);
    if ([...unownedFolders].some((id) => folderOwners.has(id))) return true;
    // A version can also associate an ownerless parent through a descendant folder.
    const childFolders = new Map<string, string[]>();
    for (const { id, parentId } of folders) {
      if (!parentId) continue;
      const children = childFolders.get(parentId) ?? [];
      children.push(id);
      childFolders.set(parentId, children);
    }
    for (const id of unownedFolders) {
      for (const childId of childFolders.get(id) ?? []) unownedFolders.add(childId);
    }
  }
  const candidateIds = [...new Set([...unownedDocuments, ...unownedFolders])];
  if (!candidateIds.length) return false;
  // Older records can carry ownership evidence only in version rows, even when marked local-only.
  return (await db.syncVersions.where('documentId').anyOf(candidateIds).filter(({ key, documentId }) =>
    !!documentId && (key.split(':', 2)[1] === 'folders' ? unownedFolders : unownedDocuments).has(documentId),
  ).limit(1).count()) > 0;
}

async function ensureLegacyRecordsTagged(db: InkOSDB, records: AccountRecords, fallback?: string): Promise<void> {
  const tagged = (await db.kv.get(legacyTaggedKey))?.value === true;
  if (tagged && !await needsLegacyTagging(db, records)) return;
  const { documents, folders, cursors, ownersByScope, binding, lastAccount } = records;
  const last = lastAccount ?? fallback;
  const legacyOwner = last || unknownOwner;
  const documentOwners = legacyCursorDocumentOwners(cursors, ownersByScope, legacyOwner);
  const folderOwners = new Map<string, string>();
  const versions = await db.syncVersions.toArray();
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
  }
  accountFolderOwners(documents, folders, folderOwners);
  const changedFolders = folders.filter((folder) => !folder.ownerAccountId && folderOwners.has(folder.id));
  for (const folder of changedFolders) folder.ownerAccountId = folderOwners.get(folder.id);
  if (changed.length) await db.documents.bulkPut(changed);
  if (changedFolders.length) await db.folders.bulkPut(changedFolders);
  if (!tagged && !(binding && !last)) await db.kv.put({ key: legacyTaggedKey, value: true });
}

function lockMap(value: unknown): Record<string, true> {
  return value && typeof value === 'object' ? value as Record<string, true> : {};
}

function isLocked(locked: Record<string, true>, owner: string): boolean {
  return Object.keys(locked).some((key) => matchesAccountOwner(key, owner) || matchesAccountOwner(owner, key));
}

function legacyAccountPins({ documents, folders }: AccountRecords, syncOps: SyncOperation[], activeOwner?: string) {
  if (!activeOwner || isLegacyBareAccountId(activeOwner)) return;
  const isMatchingLegacy = (owner?: string | null) =>
    Boolean(owner && isLegacyBareAccountId(owner) && matchesAccountOwner(owner, activeOwner));
  const documentIds = new Set(documents.filter((row) => matchesAccountOwner(row.ownerAccountId, activeOwner)).map(({ id }) => id));
  const folderIds = new Set(folders.filter((row) => matchesAccountOwner(row.ownerAccountId, activeOwner)).map(({ id }) => id));
  const pinnedDocuments = documents.filter((row) => isMatchingLegacy(row.ownerAccountId));
  const pinnedFolders = folders.filter((row) => isMatchingLegacy(row.ownerAccountId));
  const pinnedOps = syncOps.filter((op) => {
    const owner = syncOperationOwner(op);
    return owner ? isMatchingLegacy(owner) : (op.collection === 'folders' ? folderIds : documentIds).has(op.documentId);
  });
  if (pinnedDocuments.length || pinnedFolders.length || pinnedOps.length) {
    return { activeOwner, pinnedDocuments, pinnedFolders, pinnedOps };
  }
}

async function pinLegacyAccountRecords(db: InkOSDB, pins: ReturnType<typeof legacyAccountPins>): Promise<void> {
  if (!pins) return;
  const { activeOwner, pinnedDocuments, pinnedFolders, pinnedOps } = pins;
  for (const row of [...pinnedDocuments, ...pinnedFolders, ...pinnedOps]) row.ownerAccountId = activeOwner;
  await Promise.all([
    pinnedDocuments.length ? db.documents.bulkPut(pinnedDocuments) : undefined,
    pinnedFolders.length ? db.folders.bulkPut(pinnedFolders) : undefined,
    pinnedOps.length ? db.syncOps.bulkPut(pinnedOps) : undefined,
  ]);
}

function localWorkspaceIds() {
  return new Set(useInkStore.getState().documents.filter((document: CachedDocument) =>
    document.syncState === 'local-only' && !document.ownerAccountId).map(({ id }) => id));
}

async function readAccountCacheState(db: InkOSDB, records: AccountRecords, session: Session, accountId?: string) {
  const { documents, folders, ownersByScope, cursors, lastAccount } = records;
  const [lockedRow, syncOps] = await Promise.all([db.kv.get(lockedKey), db.syncOps.toArray()]);
  const locked = lockMap(lockedRow?.value);
  const owners = new Set<string>();
  for (const doc of documents) if (doc.ownerAccountId) owners.add(doc.ownerAccountId);
  for (const folder of folders) if (folder.ownerAccountId) owners.add(folder.ownerAccountId);
  for (const { key } of cursors) {
    owners.add(ownersByScope.get(key.slice(cursorPrefix.length)) ?? accountId ?? lastAccount ?? unknownOwner);
  }
  for (const op of syncOps) {
    const owner = syncOperationOwner(op);
    if (owner) owners.add(owner);
  }
  return {
    cache: { documents, folders, syncOpsCount: syncOps.length },
    lastAccountUpdate: accountId !== lastAccount ? accountId : undefined,
    pins: legacyAccountPins(records, syncOps, accountId),
    stale: session.authToken?.trim() ? [] : [...owners].filter((owner) => !isLocked(locked, owner)),
    hasForeign: [...owners].some((owner) => !matchesAccountOwner(owner, accountId)),
  };
}

export async function prepareAccountCache(session: Session, db = personalInkDb): Promise<PreparedAccountCache | undefined> {
  if (db !== personalInkDb) return;
  const accountId = authenticatedAccountId(session);
  const currentGeneration = generation;
  const tables = [db.documents, db.folders, db.kv, db.syncOps, db.syncVersions];
  const prepared = await db.transaction('r', tables, async () => {
    if ((await db.kv.get(legacyTaggedKey))?.value !== true) return;
    const records = await readAccountRecords(db);
    if (await needsLegacyTagging(db, records)) return;
    const result = await readAccountCacheState(db, records, session, accountId);
    if (!result.lastAccountUpdate && !result.pins) return result;
  });
  if (currentGeneration !== generation) return;
  // Re-read within the write transaction so migration cannot overwrite intervening edits.
  const result = prepared ?? await db.transaction('rw', tables, async () => {
    if (currentGeneration !== generation) return;
    const records = await readAccountRecords(db);
    await ensureLegacyRecordsTagged(db, records, accountId || session.accountId);
    const next = await readAccountCacheState(db, records, session, accountId);
    if (next.lastAccountUpdate) await db.kv.put({ key: lastAccountKey, value: next.lastAccountUpdate });
    await pinLegacyAccountRecords(db, next.pins);
    return next;
  });
  if (!result || currentGeneration !== generation) return;
  foreignCache = result.hasForeign;
  if (result.stale.length) {
    for (const owner of result.stale) await purgeAccountLocalCache(owner, db, false);
    return;
  }
  return result.cache;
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
    const records = await readAccountRecords(db);
    await ensureLegacyRecordsTagged(db, records, accountId || undefined);
    const { documents, folders, ownersByScope, cursors } = records;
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
    const chunkBlobKeys = await db.chunkBlobs.where(':id').startsWith(chunkSnapshotBlobPrefix).primaryKeys();
    const chunkBlobsToDelete = chunkBlobKeys.filter((key) => {
      const separator = key.indexOf(':', chunkSnapshotBlobPrefix.length);
      return separator !== -1 && removeId(decodeURIComponent(key.slice(chunkSnapshotBlobPrefix.length, separator)));
    });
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
      db.chunkFts.filter(({ docId }) => removeId(docId)).delete(),
      db.chunkFtsTerms.filter(({ docId }) => removeId(docId)).delete(),
      db.chunkBlobs.bulkDelete(chunkBlobsToDelete),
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
    const records = await readAccountRecords(db);
    await ensureLegacyRecordsTagged(db, records, event.accountId || undefined);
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
      await pinLegacyAccountRecords(db, legacyAccountPins(records, await db.syncOps.toArray(), event.accountId || undefined));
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
        ...(['keep-local', 'wipe-device'].includes(event.disposition) && { syncMode: 'local', defaultSyncMode: 'local' }) }, { persist: false });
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
    writeStorage(tokenRefreshKey, null);
    await withCrossWindowLock('inkos:session-guard-apply', async () => {
      if ((await personalInkDb.kv.get(appliedKey))?.value === event.id) return;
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
    });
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
  const isNative = isTauriRuntime();
  if (!base || (!refreshToken && isNative)) return 'failed';
  if (activeRefresh) {
    return toRefreshOutcome(await activeRefresh);
  }
  const expectedToken = session.authToken?.trim();
  const expectedAccount = session.accountId;
  const expectedServerUrl = session.serverUrl;
  const run = (async (): Promise<string | null> => {
    try {
      return await withCrossWindowLock('inkos:id-refresh', async () => {
        const matches = (candidate: Session) => candidate.accountId === expectedAccount && Boolean(candidate.serverUrl &&
          expectedServerUrl && isSameTrustedOrigin(candidate.serverUrl, expectedServerUrl));
        const current = useInkStore.getState().workspaceSettings;
        if (matches(current) && current.authToken?.trim() && current.authToken.trim() !== expectedToken) return current.authToken.trim();

        let persisted: Session | undefined;
        try {
          const record = (await personalInkDb.kv.get(settingsKey))?.value as { workspaceSettings?: Session } | undefined;
          if (record?.workspaceSettings) persisted = record.workspaceSettings;
        } catch { /* Keep the in-memory session if IndexedDB is unavailable. */ }
        let snapshot: TokenRefreshed | undefined;
        try { snapshot = parseTokenRefreshed(JSON.parse(readStorage(tokenRefreshKey) ?? 'null')); } catch { /* Ignore malformed snapshots. */ }
        const candidates: Array<Session | TokenRefreshed> = [...(snapshot ? [snapshot] : []), ...(persisted ? [persisted] : [])];
        for (const candidate of candidates) {
          const ownerMatches = 'type' in candidate
            ? sameTokenOwner(candidate, current)
            : matches(candidate) && matchesAccountOwner(candidate.accountId, current.accountId);
          if (!ownerMatches || !candidate.authToken?.trim() || candidate.authToken.trim() === expectedToken) continue;
          const freshAuth = candidate.authToken.trim();
          useInkStore.getState().replaceRefreshedTokens({ authToken: freshAuth, refreshToken: candidate.refreshToken,
            expectedAccountId: expectedAccount, expectedServerUrl, persist: false });
          return freshAuth;
        }
        const persistedRefresh = persisted && matches(persisted) ? persisted.refreshToken?.trim() : undefined;
        const snapshotRefresh = snapshot && sameTokenOwner(snapshot, current) ? snapshot.refreshToken?.trim() : undefined;
        const storedRefresh = snapshotRefresh || persistedRefresh || refreshToken;
        const response = await rawFetch(`${base}/api/id/refresh`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(storedRefresh ? { refresh_token: storedRefresh } : {}),
          credentials: isNative ? 'omit' : 'include', cache: 'no-store', redirect: 'error',
        });
        if (!response.ok) return response.status >= 500 ? '' : null;
        const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
        const nextAccess = typeof body?.access_token === 'string' ? body.access_token.trim() : '';
        const nextRefresh = typeof body?.refresh_token === 'string' ? body.refresh_token.trim() : storedRefresh;
        if (!nextAccess) return null;
        const latest = useInkStore.getState().workspaceSettings;
        if (!matches(latest) || latest.authToken?.trim() !== expectedToken) return null;
        const applied = useInkStore.getState().replaceRefreshedTokens({ authToken: nextAccess, refreshToken: nextRefresh,
          expectedAuthToken: expectedToken, expectedAccountId: expectedAccount, expectedServerUrl, persist: false });
        if (!applied) return null;
        await persistSessionTokens({ authToken: nextAccess, refreshToken: nextRefresh, accountId: expectedAccount, serverUrl: expectedServerUrl });
        publishTokenRefreshed({ authToken: nextAccess, refreshToken: nextRefresh, accountId: expectedAccount, serverUrl: expectedServerUrl });
        return nextAccess;
      });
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
    if (key === tokenRefreshKey) {
      try { adoptTokenRefreshed(newValue ? JSON.parse(newValue) as unknown : undefined); } catch { /* Ignore malformed snapshots. */ }
    }
  };
  window.addEventListener('storage', onStorage);
  const connection = typeof window.BroadcastChannel === 'function' ? new window.BroadcastChannel(channelName) : undefined;
  channel = connection;
  if (connection) connection.onmessage = ({ data }) => {
    const event = parseEvent(data);
    if (event) void receive(event).catch(() => undefined);
    else adoptTokenRefreshed(data);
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
      detail: body?.detail, message: body?.message }, session);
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
  writeStorage(tokenRefreshKey, null);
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
    }, { persist: false });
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
  const isNative = isTauriRuntime();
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
  writeStorage(tokenRefreshKey, null);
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
  void signOutAccount(classifyRevocationDisposition(error), true).catch(() => {
    if (inkDb === personalInkDb) {
      useInkStore.setState({ persistenceError: '无法清除本机账号缓存，请重新加载后重试' });
    }
  });
  return true;
}
