import Dexie, { type Table } from 'dexie';
import type { CanvasImage, CanvasPageFrame, DocRefCard, Folder, InkDocument, MarkdownNote, PdfClipCard, SpatialLink, StoredWorkspaceSnapshotEntry, Stroke, ToolSet } from '../types/ink';
import type { SyncOperation, SyncVersion } from '../sync/syncClient';
import type { IndexedFtsEntry } from './ftsIndex';
import type { ChunkFtsRecord, ChunkFtsTerm } from '../boardStore/chunkFtsIndex';
import { registerSyncOpsDirtyTracking } from './syncOpsDirty';
import type { BoardMetaV13, ChunkBlobRow, ChunkDirectoryRow } from '../boardStore/migration';

export interface InkDbValue {
  key: string;
  value: unknown;
}

export interface SourceBlob {
  sha256: string;
  blob: Blob;
}

export interface AccountOwned {
  ownerAccountId?: string | null;
}

export type CachedDocument = InkDocument & AccountOwned & { serverRevision?: unknown; remoteUpdatedAt?: unknown };
export type CachedFolder = Folder & AccountOwned;

export interface BlobChunk {
  sha256: string;
  chunkIndex: number;
  totalLength: number;
  data: Blob;
  lastAccessedAt: number;
  cachedAt: number;
}

export interface PageThumbnail {
  key: string;
  sha256: string;
  page: number;
  dataUrl: string;
}

export class InkOSDB extends Dexie {
  strokes!: Table<Stroke, string>;
  notes!: Table<MarkdownNote, string>;
  clips!: Table<PdfClipCard, string>;
  docRefs!: Table<DocRefCard, string>;
  pageFrames!: Table<CanvasPageFrame, string>;
  images!: Table<CanvasImage, string>;
  kv!: Table<InkDbValue, string>;
  documents!: Table<CachedDocument, string>;
  folders!: Table<CachedFolder, string>;
  blobs!: Table<SourceBlob, string>;
  blob_chunks!: Table<BlobChunk, [string, number]>;
  thumbnails!: Table<PageThumbnail, string>;
  syncOps!: Table<SyncOperation, string>;
  syncVersions!: Table<SyncVersion, string>;
  ftsEntries!: Table<IndexedFtsEntry, string>;
  chunkFts!: Table<ChunkFtsRecord, [string, string, string]>;
  chunkFtsTerms!: Table<ChunkFtsTerm, [string, string, string, string]>;
  spatialLinks!: Table<SpatialLink, string>;
  workspaceSnapshots!: Table<StoredWorkspaceSnapshotEntry, string>;
  toolSets!: Table<ToolSet, string>;
  boardMeta!: Table<BoardMetaV13, string>;
  chunks!: Table<ChunkDirectoryRow, [string, number, number]>;
  dirShards!: Table<{ targetId: string; shardId: number; cx: number; cy: number; contentHash: string }, [string, number]>;
  chunkBlobs!: Table<ChunkBlobRow, string>;
  tileIndex!: Table<Record<string, unknown>, [string, string, number, number, number]>;

  constructor(name = 'InkOSDB') {
    super(name);
    this.version(1).stores({
      strokes: 'id, targetId, [targetId+layerId], cluster_id',
      notes: 'id, targetId',
      clips: 'id, targetId',
      kv: 'key',
    });
    this.version(2).stores({ images: 'id, targetId' });
    this.version(3).stores({
      documents: 'id, folderId, sourceSha256, lastOpenedAt',
      folders: 'id, parentId',
      blobs: 'sha256',
      thumbnails: 'key, sha256',
      syncOps: 'opId, documentId',
      syncVersions: 'key',
    });
    this.version(4).stores({ ftsEntries: 'id, docId, [targetId+source], updatedAt, *terms' });
    this.version(5).stores({
      spatialLinks: 'id, workspaceId, createdAt',
      workspaceSnapshots: 'id, workspaceId, createdAt, kind',
      toolSets: 'id, createdAt',
    });
    this.version(6).stores({ clips: 'id, targetId, sourceDocId' });
    // Dexie applies intermediate schemas in order. Drop the legacy queue before v7 can index its rows.
    this.version(6.1).stores({ syncOps: null });
    this.version(7).stores({ syncOps: 'opId, documentId, [collection+entityId]' });
    this.version(8).stores({
      syncOps: null,
      syncOpsV2: 'opId, documentId, [collection+entityId]',
    }).upgrade(async (tx) => {
      const kv = tx.table('kv');
      await kv.where('key').startsWith('workspace-sync:').modify((row: InkDbValue) => {
        if (row.value && typeof row.value === 'object') {
          row.value = { ...(row.value as Record<string, unknown>), seeded: false };
        }
      });
    });
    this.version(9).stores({ documents: 'id, folderId, sourceSha256, lastOpenedAt, parentWorkspaceId' });
    this.version(10).stores({ docRefs: 'id, targetId, docId' });
    this.version(11).stores({ pageFrames: 'id, targetId, docId, [targetId+layerId]' }).upgrade(() => {
      // Dexie creates an empty table. Existing canvas entities need no data migration.
    });
    this.version(12).stores({ blob_chunks: '[sha256+chunkIndex], lastAccessedAt, cachedAt' });
    this.version(13).stores({ syncVersions: 'key, documentId' });
    this.version(14).stores({
      boardMeta: 'targetId, *workspaceIds, migrationStatus',
      chunks: '[targetId+cx+cy], [targetId+dirtyLsn], targetId',
      dirShards: '[targetId+shardId]',
      chunkBlobs: 'contentHash, createdAt',
      tileIndex: '[targetId+layerId+level+tx+ty], [targetId+layerId+level], lastAccessedAt',
      syncOpsV2: 'opId, documentId, [collection+entityId], [targetId+lsn]',
    });
    this.version(15).stores({
      chunkFts: '[targetId+chunkKey+entryKey], [targetId+chunkKey], [targetId+clusterId], [targetId+kind], kind, docId',
      chunkFtsTerms: '[term+targetId+chunkKey+entryKey], [targetId+chunkKey], docId',
    });
    this.syncOps = this.table('syncOpsV2');
    registerSyncOpsDirtyTracking(this);
  }
}

export const personalInkDb = new InkOSDB();
export let inkDb = personalInkDb;

export function openGuestInkDb() {
  const db = new InkOSDB(`InkOSGuest-${crypto.randomUUID()}`);
  return {
    db,
    activate() { inkDb = db; },
    async dispose() {
      if (inkDb === db) inkDb = personalInkDb;
      db.close();
      await db.delete();
    },
  };
}
