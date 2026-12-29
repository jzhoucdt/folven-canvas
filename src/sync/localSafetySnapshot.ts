import type { Table } from 'dexie';
import { inkDb, type InkOSDB } from '../db/inkDb';
import { useInkStore } from '../store/useInkStore';
import { sha256Text } from '../utils/sha256';
import {
  LOCAL_SAFETY_INDEX_KEY,
  LOCAL_SAFETY_RECORD_PREFIX,
  LOCAL_SAFETY_TABLES,
  SNAPSHOT_NDJSON_FORMAT,
  streamHashLocalSafetyRecords,
  streamReadChunkedLocalSafetyRecords,
  type ChunkedLocalSafetyManifest,
  type LocalSafetyRecords,
  type LocalSafetyTable,
} from '../workers/snapshotStream';
import {
  createSafetyCheckpointInWorker,
  restoreSafetyCheckpointInWorker,
  verifySafetyCheckpointInWorker,
} from '../workers/snapshotStreamClient';
import type { SyncConfig } from './syncClient';
import { LocalSafetySnapshotError } from './syncErrors';

export { LocalSafetySnapshotError, type LocalSafetySnapshotErrorCode } from './syncErrors';

const INDEX_KEY = LOCAL_SAFETY_INDEX_KEY;
const SNAPSHOT_PREFIX = LOCAL_SAFETY_RECORD_PREFIX;
const MAX_CHECKPOINTS = 3;

type SnapshotTable = LocalSafetyTable;
type SnapshotRecords = LocalSafetyRecords;

type VerifiedSnapshotEntry = { id: string; createdAt: number };
type SnapshotIndexEntry = VerifiedSnapshotEntry & { transitionKey: string };
const verifiedSnapshotsByDb = new WeakMap<object, Map<string, VerifiedSnapshotEntry>>();
const observedDatabases = new WeakSet<InkOSDB>();

export interface LocalSafetySnapshot {
  id: string;
  createdAt: number;
  transitionKey: string;
  workspaceCount: number;
  checksum: string;
  records: SnapshotRecords;
}

function isChunkedManifest(value: unknown): value is ChunkedLocalSafetyManifest {
  return !!value && typeof value === 'object'
    && (value as ChunkedLocalSafetyManifest).format === SNAPSHOT_NDJSON_FORMAT
    && typeof (value as ChunkedLocalSafetyManifest).id === 'string'
    && typeof (value as ChunkedLocalSafetyManifest).checksum === 'string'
    && typeof (value as ChunkedLocalSafetyManifest).chunkCount === 'number'
    && typeof (value as ChunkedLocalSafetyManifest).blobCount === 'number';
}

function validLegacySnapshot(value: unknown): value is LocalSafetySnapshot {
  return !!value && typeof value === 'object'
    && typeof (value as LocalSafetySnapshot).id === 'string'
    && typeof (value as LocalSafetySnapshot).checksum === 'string'
    && !!(value as LocalSafetySnapshot).records;
}

function canonicalLegacyRecords(records: SnapshotRecords): string {
  return JSON.stringify(Object.fromEntries(Object.entries(records).sort(([a], [b]) => a.localeCompare(b))
    .map(([table, rows]) => [table, (rows ?? []).map((row) => {
      if (row && typeof row === 'object' && 'blob' in row) {
        const blobRow = row as { sha256?: string; blob?: Blob };
        return { sha256: blobRow.sha256, size: blobRow.blob?.size ?? -1, type: blobRow.blob?.type ?? '' };
      }
      return row;
    })])));
}

function legacyChecksum(records: SnapshotRecords, workspaceCount: number): Promise<string> {
  return sha256Text(`${workspaceCount}\n${canonicalLegacyRecords(records)}`);
}

function transitionId(config: SyncConfig): Promise<string> {
  return sha256Text(`${config.serverUrl.trim().replace(/\/+$/, '')}\n${config.accountId?.trim() || ''}`);
}

function legacyWorkspaceCount(records: SnapshotRecords): number {
  return (records.documents ?? []).filter((doc) => {
    if (!doc || typeof doc !== 'object') return false;
    return !('parentWorkspaceId' in doc) || !(doc as { parentWorkspaceId?: string }).parentWorkspaceId;
  }).length;
}

async function readSnapshotIndex(db: InkOSDB): Promise<SnapshotIndexEntry[]> {
  const index = (await db.kv.get(INDEX_KEY))?.value;
  return Array.isArray(index) ? index : [];
}

function verificationCache(db: InkOSDB): Map<string, VerifiedSnapshotEntry> {
  const cached = verifiedSnapshotsByDb.get(db);
  if (cached) return cached;
  if (!observedDatabases.has(db)) {
    observedDatabases.add(db);
    db.on('close', () => { verifiedSnapshotsByDb.delete(db); });
  }
  const entries = new Map<string, VerifiedSnapshotEntry>();
  verifiedSnapshotsByDb.set(db, entries);
  return entries;
}

function matchesEntry(verified: VerifiedSnapshotEntry | undefined, entry: VerifiedSnapshotEntry): boolean {
  return verified !== undefined && verified.id === entry.id && verified.createdAt === entry.createdAt;
}

async function verifyStoredRecord(db: InkOSDB, id: string): Promise<{
  kind: 'chunked';
  manifest: ChunkedLocalSafetyManifest;
} | {
  kind: 'legacy';
  snapshot: LocalSafetySnapshot;
} | undefined> {
  const value = (await db.kv.get(`${SNAPSHOT_PREFIX}${id}`))?.value;
  if (isChunkedManifest(value)) {
    const ok = await verifySafetyCheckpointInWorker(db, value);
    return ok ? { kind: 'chunked', manifest: value } : undefined;
  }
  if (validLegacySnapshot(value)) {
    if (value.workspaceCount !== legacyWorkspaceCount(value.records)) return undefined;
    const matchesLegacy = value.checksum === await legacyChecksum(value.records, value.workspaceCount);
    const matchesStream = !matchesLegacy && value.checksum === streamHashLocalSafetyRecords(value.records, value.workspaceCount);
    if (!matchesLegacy && !matchesStream) return undefined;
    return { kind: 'legacy', snapshot: value };
  }
  return undefined;
}

async function materializeVerifiedSnapshot(
  db: InkOSDB,
  verified: { kind: 'chunked'; manifest: ChunkedLocalSafetyManifest } | { kind: 'legacy'; snapshot: LocalSafetySnapshot },
): Promise<LocalSafetySnapshot> {
  if (verified.kind === 'legacy') return verified.snapshot;
  const records = await streamReadChunkedLocalSafetyRecords(db, verified.manifest, { yieldBetweenChunks: true });
  return {
    id: verified.manifest.id,
    createdAt: verified.manifest.createdAt,
    transitionKey: verified.manifest.transitionKey,
    workspaceCount: verified.manifest.workspaceCount,
    checksum: verified.manifest.checksum,
    records,
  };
}

async function createSafetySnapshot(
  config: SyncConfig,
  { purpose, requireRecords = true }: { purpose?: string; requireRecords?: boolean } = {},
): Promise<LocalSafetySnapshot | undefined> {
  if (typeof indexedDB === 'undefined') {
    const documents = useInkStore.getState().documents;
    const hasLocalWorkspaces = Array.isArray(documents) && documents.some((doc) => !doc.parentWorkspaceId);
    if (hasLocalWorkspaces) {
      throw new LocalSafetySnapshotError(
        'storage_unavailable',
        'Cannot create a durable pre-cloud safety checkpoint because IndexedDB is unavailable.',
      );
    }
    return undefined;
  }
  const db = inkDb;
  await db.open();
  const verified = verificationCache(db);
  const transitionKey = purpose ?? await transitionId(config);
  const entries = await readSnapshotIndex(db);
  const existing = entries.find((entry) => entry.transitionKey === transitionKey);
  if (!requireRecords && existing && matchesEntry(verified.get(transitionKey), existing)) return undefined;
  verified.delete(transitionKey);

  if (existing) {
    const saved = await verifyStoredRecord(db, existing.id);
    if (!saved) {
      throw new LocalSafetySnapshotError(
        'checkpoint_verification_failed',
        'The saved pre-cloud safety checkpoint failed verification. Cloud sync was not enabled.',
      );
    }
    const meta = saved.kind === 'chunked' ? saved.manifest : saved.snapshot;
    if (meta.transitionKey === transitionKey && matchesEntry(meta, existing)) {
      verified.set(transitionKey, { id: existing.id, createdAt: existing.createdAt });
    }
    return requireRecords ? await materializeVerifiedSnapshot(db, saved) : undefined;
  }

  const created = await createSafetyCheckpointInWorker(db, {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    transitionKey,
    maxCheckpoints: MAX_CHECKPOINTS,
  });
  if (!created) return undefined;

  const targetId = created.concurrentId ?? created.manifest.id;
  const readBack = await verifyStoredRecord(db, targetId);
  if (!readBack) {
    throw new LocalSafetySnapshotError(
      'checkpoint_verification_failed',
      'Could not verify the pre-cloud local safety checkpoint. Cloud sync was not enabled.',
    );
  }
  const meta = readBack.kind === 'chunked' ? readBack.manifest : readBack.snapshot;
  if (!created.concurrentId && (meta.workspaceCount !== created.manifest.workspaceCount || meta.checksum !== created.manifest.checksum)) {
    throw new LocalSafetySnapshotError(
      'checkpoint_verification_failed',
      'Could not verify the pre-cloud local safety checkpoint. Cloud sync was not enabled.',
    );
  }
  for (const [key, entry] of verified) {
    if (!created.latest.some((indexEntry) => indexEntry.transitionKey === key && matchesEntry(entry, indexEntry))) {
      verified.delete(key);
    }
  }
  const storedEntry = created.latest.find((entry) => entry.id === targetId);
  if (storedEntry && meta.transitionKey === transitionKey && matchesEntry(meta, storedEntry)) {
    verified.set(transitionKey, { id: storedEntry.id, createdAt: storedEntry.createdAt });
  }
  return requireRecords ? await materializeVerifiedSnapshot(db, readBack) : undefined;
}

export function ensurePreCloudMergeSafetySnapshot(config: SyncConfig): Promise<LocalSafetySnapshot | undefined> {
  return createSafetySnapshot(config);
}

/** Periodic sync needs verification without loading checkpoint records again. */
export async function verifyPreCloudMergeSafetySnapshot(config: SyncConfig): Promise<void> {
  await createSafetySnapshot(config, { requireRecords: false });
}

/** Each deliberate offline return records the current data, including newly downloaded attachments. */
export function createOfflineDetachSafetySnapshot(config: SyncConfig): Promise<LocalSafetySnapshot | undefined> {
  return createSafetySnapshot(config, { purpose: `offline-detach:${crypto.randomUUID()}` });
}

export async function listLocalSafetySnapshots(): Promise<LocalSafetySnapshot[]> {
  const index = (await inkDb.kv.get(INDEX_KEY))?.value;
  if (!Array.isArray(index)) return [];
  const snapshots = await Promise.all(index.map(async ({ id }: { id: string }) => {
    const value = (await inkDb.kv.get(`${SNAPSHOT_PREFIX}${id}`))?.value;
    if (isChunkedManifest(value)) {
      const records = await streamReadChunkedLocalSafetyRecords(inkDb, value, { yieldBetweenChunks: true });
      return {
        id: value.id,
        createdAt: value.createdAt,
        transitionKey: value.transitionKey,
        workspaceCount: value.workspaceCount,
        checksum: value.checksum,
        records,
      } satisfies LocalSafetySnapshot;
    }
    return validLegacySnapshot(value) ? value : undefined;
  }));
  return snapshots
    .filter((snapshot): snapshot is LocalSafetySnapshot => snapshot !== undefined)
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function readVerifiedSnapshot(db: InkOSDB, id: string): Promise<LocalSafetySnapshot | undefined> {
  const verified = await verifyStoredRecord(db, id);
  if (!verified) return undefined;
  return materializeVerifiedSnapshot(db, verified);
}

export function getLocalSafetySnapshot(id: string): Promise<LocalSafetySnapshot | undefined> {
  return readVerifiedSnapshot(inkDb, id);
}

export async function restoreLocalSafetySnapshot(id: string): Promise<void> {
  const db = inkDb;
  verifiedSnapshotsByDb.delete(db);
  const verified = await verifyStoredRecord(db, id);
  if (!verified) {
    throw new LocalSafetySnapshotError(
      'checkpoint_missing',
      'The selected local safety checkpoint is missing or failed verification.',
    );
  }
  if (verified.kind === 'chunked') {
    await restoreSafetyCheckpointInWorker(db, verified.manifest);
  } else {
    const snapshot = verified.snapshot;
    const tables: readonly SnapshotTable[] = LOCAL_SAFETY_TABLES;
    await db.transaction('rw', tables.map((name) => db[name]), async () => {
      for (const name of tables) {
        const table = db[name];
        await table.clear();
        const rows = snapshot.records[name];
        if (rows?.length) await (table as Table<unknown, string>).bulkPut(rows);
      }
    });
  }
  verifiedSnapshotsByDb.delete(db);
}
