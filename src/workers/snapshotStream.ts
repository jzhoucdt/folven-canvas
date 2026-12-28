import { sha256 } from '@noble/hashes/sha2.js';
import type { Table } from 'dexie';
import { InkOSDB, type SourceBlob } from '../db/inkDb';
import { bytesToHex } from '../utils/sha256';
import type {
  CanvasImage, CanvasPageFrame, DocRefCard, InkDocument, MarkdownNote,
  PdfClipCard, SpatialLink, Stroke, WorkspaceSnapshotPayload,
} from '../types/ink';

export const SNAPSHOT_NDJSON_FORMAT = 'ndjson-gzip-v1' as const;
export const SNAPSHOT_CHUNK_TARGET_BYTES = 256 * 1024;
export const SNAPSHOT_IDB_BATCH_SIZE = 500;

export const LOCAL_SAFETY_INDEX_KEY = 'local-safety-snapshots:index';
export const LOCAL_SAFETY_RECORD_PREFIX = 'local-safety-snapshots:record:';
export const LOCAL_SAFETY_CHUNK_PREFIX = 'local-safety-snapshots:chunk:';
export const LOCAL_SAFETY_BLOB_PREFIX = 'local-safety-snapshots:blob:';

export type LocalSafetyTable =
  | 'blobs'
  | 'clips'
  | 'docRefs'
  | 'documents'
  | 'folders'
  | 'images'
  | 'notes'
  | 'pageFrames'
  | 'spatialLinks'
  | 'strokes'
  | 'toolSets';

export const LOCAL_SAFETY_TABLES: readonly LocalSafetyTable[] = [
  'blobs',
  'clips',
  'docRefs',
  'documents',
  'folders',
  'images',
  'notes',
  'pageFrames',
  'spatialLinks',
  'strokes',
  'toolSets',
];

export type LocalSafetyRecords = Partial<Record<LocalSafetyTable, unknown[]>>;

export interface ChunkedLocalSafetyManifest {
  id: string;
  createdAt: number;
  transitionKey: string;
  workspaceCount: number;
  checksum: string;
  format: typeof SNAPSHOT_NDJSON_FORMAT;
  chunkCount: number;
  blobCount: number;
}

export interface StreamEncodeResult {
  chunks: Uint8Array<ArrayBuffer>[];
  contentHash: string;
  rawByteSize: number;
  compressedByteSize: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toArrayBufferUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const input = toArrayBufferUint8Array(bytes);
  if (typeof CompressionStream === 'function') {
    try {
      const stream = new Response(input).body!.pipeThrough(new CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      // Fall back to pako when native CompressionStream does not support gzip.
    }
  }
  const pako = await import('pako') as unknown as { gzip: (data: Uint8Array) => Uint8Array };
  return toArrayBufferUint8Array(pako.gzip(input));
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const input = toArrayBufferUint8Array(bytes);
  if (typeof DecompressionStream === 'function') {
    try {
      const stream = new Response(input).body!.pipeThrough(new DecompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      // Fall back to pako when native DecompressionStream does not support gzip.
    }
  }
  const { ungzip } = await import('pako');
  return ungzip(input);
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function concatUint8Arrays(parts: readonly Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 1) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

class StreamingNdjsonEncoder {
  private readonly hasher = sha256.create();
  private readonly chunks: Uint8Array<ArrayBuffer>[] = [];
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private rawByteSize = 0;
  private compressedByteSize = 0;
  private readonly collectChunks: boolean;
  private readonly yieldBetweenChunks: boolean;
  private readonly onChunk?: (chunk: Uint8Array<ArrayBuffer>, chunkIndex: number) => Promise<void>;
  private chunkIndex = 0;

  constructor(options: {
    collectChunks?: boolean;
    yieldBetweenChunks?: boolean;
    onChunk?: (chunk: Uint8Array<ArrayBuffer>, chunkIndex: number) => Promise<void>;
  } = {}) {
    this.collectChunks = options.collectChunks ?? true;
    this.yieldBetweenChunks = options.yieldBetweenChunks ?? false;
    this.onChunk = options.onChunk;
  }

  /** Feeds bytes only into the streaming SHA-256 hasher (e.g. binary blob metadata). */
  hashOnlyLine(line: string): void {
    const encoded = textEncoder.encode(`${line}\n`);
    this.hasher.update(encoded);
  }

  async writeLine(line: string): Promise<void> {
    const encoded = textEncoder.encode(`${line}\n`);
    this.hasher.update(encoded);
    this.rawByteSize += encoded.byteLength;
    if (!this.collectChunks && !this.onChunk) {
      this.pendingBytes += encoded.byteLength;
      if (this.pendingBytes >= SNAPSHOT_CHUNK_TARGET_BYTES) {
        this.pendingBytes = 0;
        if (this.yieldBetweenChunks) await yieldToEventLoop();
      }
      return;
    }
    this.pending.push(encoded);
    this.pendingBytes += encoded.byteLength;
    if (this.pendingBytes >= SNAPSHOT_CHUNK_TARGET_BYTES) {
      await this.flushChunk();
    }
  }

  private async flushChunk(): Promise<void> {
    if (this.pendingBytes === 0) return;
    const raw = concatUint8Arrays(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    const compressed = await gzipBytes(raw);
    this.compressedByteSize += compressed.byteLength;
    const idx = this.chunkIndex++;
    if (this.onChunk) {
      await this.onChunk(compressed, idx);
    } else if (this.collectChunks) {
      this.chunks.push(compressed);
    }
    if (this.yieldBetweenChunks) await yieldToEventLoop();
  }

  async finish(): Promise<StreamEncodeResult & { chunkCount: number }> {
    await this.flushChunk();
    return {
      chunks: this.chunks,
      chunkCount: this.chunkIndex,
      contentHash: bytesToHex(this.hasher.digest()),
      rawByteSize: this.rawByteSize,
      compressedByteSize: this.compressedByteSize,
    };
  }
}

type WorkspaceRecordLine =
  | { t: 'rootDoc'; v: Partial<InkDocument> }
  | { t: 'childDoc'; v: InkDocument }
  | { t: 'stroke'; k: string; v: Stroke }
  | { t: 'note'; k: string; v: MarkdownNote }
  | { t: 'clip'; k: string; v: PdfClipCard }
  | { t: 'image'; k: string; v: CanvasImage }
  | { t: 'docRef'; k: string; v: DocRefCard }
  | { t: 'pageFrame'; k: string; v: CanvasPageFrame }
  | { t: 'spatialLink'; v: SpatialLink };

async function writeGroupedCollection<T>(
  encoder: StreamingNdjsonEncoder,
  tag: 'stroke' | 'note' | 'clip' | 'image' | 'docRef' | 'pageFrame',
  groups: Record<string, readonly T[]> | undefined,
): Promise<void> {
  if (!groups) return;
  const targetIds = Object.keys(groups).sort();
  for (let t = 0; t < targetIds.length; t += 1) {
    const targetId = targetIds[t];
    const rows = groups[targetId];
    if (!rows || rows.length === 0) continue;
    for (let i = 0; i < rows.length; i += 1) {
      await encoder.writeLine(JSON.stringify({ t: tag, k: targetId, v: rows[i] }));
    }
  }
}

/**
 * Streams a `WorkspaceSnapshotPayload` into deterministic NDJSON + gzip chunks
 * and computes its streaming SHA-256 content hash without monolithic `JSON.stringify`.
 */
export async function streamEncodeWorkspaceSnapshotPayload(
  payload: WorkspaceSnapshotPayload,
  options: { collectChunks?: boolean; yieldBetweenChunks?: boolean } = {},
): Promise<StreamEncodeResult> {
  const encoder = new StreamingNdjsonEncoder({
    collectChunks: options.collectChunks ?? true,
    yieldBetweenChunks: options.yieldBetweenChunks ?? false,
  });

  await encoder.writeLine(JSON.stringify({ t: 'rootDoc', v: payload.rootDoc }));
  const childDocs = [...payload.childDocs].sort((a, b) => a.id.localeCompare(b.id));
  for (let i = 0; i < childDocs.length; i += 1) {
    await encoder.writeLine(JSON.stringify({ t: 'childDoc', v: childDocs[i] }));
  }

  await writeGroupedCollection(encoder, 'stroke', payload.strokesByTarget);
  await writeGroupedCollection(encoder, 'note', payload.notesByTarget);
  await writeGroupedCollection(encoder, 'clip', payload.clipsByTarget);
  await writeGroupedCollection(encoder, 'image', payload.imagesByTarget);
  await writeGroupedCollection(encoder, 'docRef', payload.docRefsByTarget);
  await writeGroupedCollection(encoder, 'pageFrame', payload.pageFramesByTarget);

  const links = [...payload.spatialLinks].sort((a, b) => a.id.localeCompare(b.id));
  for (let i = 0; i < links.length; i += 1) {
    await encoder.writeLine(JSON.stringify({ t: 'spatialLink', v: links[i] }));
  }

  const result = await encoder.finish();
  return {
    chunks: result.chunks,
    contentHash: result.contentHash,
    rawByteSize: result.rawByteSize,
    compressedByteSize: result.compressedByteSize,
  };
}

export async function streamHashWorkspaceSnapshotPayload(
  payload: WorkspaceSnapshotPayload,
  options: { yieldBetweenChunks?: boolean } = {},
): Promise<string> {
  const result = await streamEncodeWorkspaceSnapshotPayload(payload, {
    collectChunks: false,
    yieldBetweenChunks: options.yieldBetweenChunks ?? false,
  });
  return result.contentHash;
}

export async function streamDecodeWorkspaceSnapshotChunks(
  chunks: readonly Uint8Array[],
  options: { yieldBetweenChunks?: boolean } = {},
): Promise<WorkspaceSnapshotPayload> {
  let rootDoc: Partial<InkDocument> = {};
  const childDocs: InkDocument[] = [];
  const strokesByTarget: Record<string, Stroke[]> = {};
  const notesByTarget: Record<string, MarkdownNote[]> = {};
  const clipsByTarget: Record<string, PdfClipCard[]> = {};
  const imagesByTarget: Record<string, CanvasImage[]> = {};
  const docRefsByTarget: Record<string, DocRefCard[]> = {};
  const pageFramesByTarget: Record<string, CanvasPageFrame[]> = {};
  const spatialLinks: SpatialLink[] = [];
  let hasDocRefs = false;
  let hasPageFrames = false;

  const pushGrouped = <T,>(groups: Record<string, T[]>, key: string, value: T) => {
    const existing = groups[key];
    if (existing) existing.push(value);
    else groups[key] = [value];
  };

  for (let c = 0; c < chunks.length; c += 1) {
    const decompressed = await gunzipBytes(chunks[c]);
    const text = textDecoder.decode(decompressed);
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf('\n', start);
      const end = nl === -1 ? text.length : nl;
      if (end > start) {
        const record = JSON.parse(text.slice(start, end)) as WorkspaceRecordLine;
        switch (record.t) {
          case 'rootDoc':
            rootDoc = record.v;
            break;
          case 'childDoc':
            childDocs.push(record.v);
            break;
          case 'stroke':
            pushGrouped(strokesByTarget, record.k, record.v);
            break;
          case 'note':
            pushGrouped(notesByTarget, record.k, record.v);
            break;
          case 'clip':
            pushGrouped(clipsByTarget, record.k, record.v);
            break;
          case 'image':
            pushGrouped(imagesByTarget, record.k, record.v);
            break;
          case 'docRef':
            hasDocRefs = true;
            pushGrouped(docRefsByTarget, record.k, record.v);
            break;
          case 'pageFrame':
            hasPageFrames = true;
            pushGrouped(pageFramesByTarget, record.k, record.v);
            break;
          case 'spatialLink':
            spatialLinks.push(record.v);
            break;
        }
      }
      start = end + 1;
    }
    if (options.yieldBetweenChunks) await yieldToEventLoop();
  }

  return {
    rootDoc,
    childDocs,
    strokesByTarget,
    notesByTarget,
    clipsByTarget,
    ...(hasDocRefs ? { docRefsByTarget } : {}),
    ...(hasPageFrames ? { pageFramesByTarget } : {}),
    imagesByTarget,
    spatialLinks,
  };
}

// ---------------------------------------------------------------------------
// Pre-cloud LocalSafetySnapshot streaming capture, verification, and restore
// ---------------------------------------------------------------------------

function blobMetaLine(row: SourceBlob): string {
  return JSON.stringify({
    t: 'blobs',
    v: {
      sha256: row.sha256,
      size: row.blob?.size ?? -1,
      type: row.blob?.type ?? '',
    },
  });
}

async function forEachTableBatch<T>(
  table: Table<T, string>,
  batchSize: number,
  onBatch: (rows: T[]) => Promise<void>,
): Promise<void> {
  let lastKey: string | undefined;
  for (;;) {
    const collection = lastKey === undefined
      ? table.orderBy(':id').limit(batchSize)
      : table.where(':id').above(lastKey).limit(batchSize);
    const [keys, rows] = await Promise.all([
      collection.primaryKeys(),
      collection.toArray(),
    ]);
    if (rows.length === 0) break;
    await onBatch(rows);
    if (rows.length < batchSize) break;
    lastKey = keys[keys.length - 1];
  }
}

export async function countRootWorkspacesInDb(db: InkOSDB): Promise<number> {
  let count = 0;
  await forEachTableBatch(db.documents, SNAPSHOT_IDB_BATCH_SIZE, async (docs) => {
    for (let i = 0; i < docs.length; i += 1) {
      const doc = docs[i];
      if (doc && typeof doc === 'object' && (!('parentWorkspaceId' in doc) || !doc.parentWorkspaceId)) {
        count += 1;
      }
    }
  });
  return count;
}

export async function deleteLocalSafetySnapshotArtifacts(db: InkOSDB, id: string): Promise<void> {
  const [chunkKeys, blobKeys] = await Promise.all([
    db.kv.where('key').startsWith(`${LOCAL_SAFETY_CHUNK_PREFIX}${id}:`).primaryKeys(),
    db.kv.where('key').startsWith(`${LOCAL_SAFETY_BLOB_PREFIX}${id}:`).primaryKeys(),
  ]);
  const allKeys = [`${LOCAL_SAFETY_RECORD_PREFIX}${id}`, ...chunkKeys, ...blobKeys];
  if (allKeys.length) await db.kv.bulkDelete(allKeys);
}

export function streamHashLocalSafetyRecords(records: LocalSafetyRecords, workspaceCount: number): string {
  const hasher = sha256.create();
  hasher.update(textEncoder.encode(`${JSON.stringify({ t: 'meta', workspaceCount })}\n`));
  for (const tableName of LOCAL_SAFETY_TABLES) {
    const rows = records[tableName];
    if (!rows || rows.length === 0) continue;
    if (tableName === 'blobs') {
      for (let i = 0; i < rows.length; i += 1) {
        hasher.update(textEncoder.encode(`${blobMetaLine(rows[i] as SourceBlob)}\n`));
      }
      continue;
    }
    for (let i = 0; i < rows.length; i += 1) {
      hasher.update(textEncoder.encode(`${JSON.stringify({ t: tableName, v: rows[i] })}\n`));
    }
  }
  return bytesToHex(hasher.digest());
}

function asUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return undefined;
}

export async function streamVerifyChunkedLocalSafetySnapshot(
  db: InkOSDB,
  manifest: ChunkedLocalSafetyManifest,
  options: { yieldBetweenChunks?: boolean } = {},
): Promise<boolean> {
  if (
    manifest.format !== SNAPSHOT_NDJSON_FORMAT
    || !Number.isInteger(manifest.chunkCount)
    || manifest.chunkCount < 0
    || !Number.isInteger(manifest.blobCount)
    || manifest.blobCount < 0
  ) {
    return false;
  }

  const hasher = sha256.create();
  hasher.update(textEncoder.encode(`${JSON.stringify({ t: 'meta', workspaceCount: manifest.workspaceCount })}\n`));

  // Blobs are hashed first because 'blobs' sorts first in LOCAL_SAFETY_TABLES.
  for (let b = 0; b < manifest.blobCount; b += 1) {
    const entry = await db.kv.get(`${LOCAL_SAFETY_BLOB_PREFIX}${manifest.id}:${b}`);
    const row = entry?.value as SourceBlob | undefined;
    if (!row || typeof row !== 'object' || typeof row.sha256 !== 'string') return false;
    hasher.update(textEncoder.encode(`${blobMetaLine(row)}\n`));
  }

  let observedWorkspaces = 0;
  for (let c = 0; c < manifest.chunkCount; c += 1) {
    const entry = await db.kv.get(`${LOCAL_SAFETY_CHUNK_PREFIX}${manifest.id}:${c}`);
    const compressed = asUint8Array(entry?.value);
    if (!compressed) return false;
    const raw = await gunzipBytes(compressed);
    hasher.update(raw);
    const text = textDecoder.decode(raw);
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf('\n', start);
      const end = nl === -1 ? text.length : nl;
      if (end > start) {
        const line = text.slice(start, end);
        if (line.startsWith('{"t":"documents"')) {
          const parsed = JSON.parse(line) as { t: string; v: { parentWorkspaceId?: string } };
          if (parsed.v && !parsed.v.parentWorkspaceId) observedWorkspaces += 1;
        }
      }
      start = end + 1;
    }
    if (options.yieldBetweenChunks) await yieldToEventLoop();
  }

  if (observedWorkspaces !== manifest.workspaceCount) return false;
  return bytesToHex(hasher.digest()) === manifest.checksum;
}

export async function streamReadChunkedLocalSafetyRecords(
  db: InkOSDB,
  manifest: ChunkedLocalSafetyManifest,
  options: { yieldBetweenChunks?: boolean } = {},
): Promise<LocalSafetyRecords> {
  const records: LocalSafetyRecords = {};
  for (const table of LOCAL_SAFETY_TABLES) records[table] = [];

  for (let b = 0; b < manifest.blobCount; b += 1) {
    const entry = await db.kv.get(`${LOCAL_SAFETY_BLOB_PREFIX}${manifest.id}:${b}`);
    if (entry?.value) records.blobs!.push(entry.value);
  }

  for (let c = 0; c < manifest.chunkCount; c += 1) {
    const entry = await db.kv.get(`${LOCAL_SAFETY_CHUNK_PREFIX}${manifest.id}:${c}`);
    const compressed = asUint8Array(entry?.value);
    if (!compressed) {
      throw new Error('Missing local safety checkpoint chunk.');
    }
    const raw = await gunzipBytes(compressed);
    const text = textDecoder.decode(raw);
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf('\n', start);
      const end = nl === -1 ? text.length : nl;
      if (end > start) {
        const parsed = JSON.parse(text.slice(start, end)) as { t: LocalSafetyTable; v: unknown };
        if (parsed.t && parsed.t !== 'blobs' && records[parsed.t]) {
          records[parsed.t]!.push(parsed.v);
        }
      }
      start = end + 1;
    }
    if (options.yieldBetweenChunks) await yieldToEventLoop();
  }

  return records;
}

export async function streamRestoreChunkedLocalSafetySnapshot(
  db: InkOSDB,
  manifest: ChunkedLocalSafetyManifest,
  options: { yieldBetweenChunks?: boolean } = {},
): Promise<void> {
  // Clear all 11 tables in one transaction first, then restore in bounded batches.
  await db.transaction('rw', LOCAL_SAFETY_TABLES.map((name) => db[name]), async () => {
    for (const name of LOCAL_SAFETY_TABLES) {
      await db[name].clear();
    }
  });

  // Restore blobs in bounded batches.
  const pendingBlobs: SourceBlob[] = [];
  for (let b = 0; b < manifest.blobCount; b += 1) {
    const entry = await db.kv.get(`${LOCAL_SAFETY_BLOB_PREFIX}${manifest.id}:${b}`);
    if (entry?.value) pendingBlobs.push(entry.value as SourceBlob);
    if (pendingBlobs.length >= SNAPSHOT_IDB_BATCH_SIZE) {
      await db.blobs.bulkPut(pendingBlobs.splice(0, pendingBlobs.length));
      if (options.yieldBetweenChunks) await yieldToEventLoop();
    }
  }
  if (pendingBlobs.length) {
    await db.blobs.bulkPut(pendingBlobs);
  }

  // Restore NDJSON table rows chunk by chunk.
  for (let c = 0; c < manifest.chunkCount; c += 1) {
    const entry = await db.kv.get(`${LOCAL_SAFETY_CHUNK_PREFIX}${manifest.id}:${c}`);
    const compressed = asUint8Array(entry?.value);
    if (!compressed) {
      throw new Error('Missing local safety checkpoint chunk during restore.');
    }
    const raw = await gunzipBytes(compressed);
    const text = textDecoder.decode(raw);
    const batchByTable = new Map<LocalSafetyTable, unknown[]>();
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf('\n', start);
      const end = nl === -1 ? text.length : nl;
      if (end > start) {
        const parsed = JSON.parse(text.slice(start, end)) as { t: LocalSafetyTable; v: unknown };
        if (parsed.t && parsed.t !== 'blobs') {
          let list = batchByTable.get(parsed.t);
          if (!list) {
            list = [];
            batchByTable.set(parsed.t, list);
          }
          list.push(parsed.v);
        }
      }
      start = end + 1;
    }
    for (const [tableName, rows] of batchByTable) {
      if (rows.length) {
        await (db[tableName] as Table<unknown, string>).bulkPut(rows);
      }
    }
    if (options.yieldBetweenChunks) await yieldToEventLoop();
  }
}

export async function streamCreateChunkedLocalSafetySnapshot(
  db: InkOSDB,
  options: {
    id: string;
    createdAt: number;
    transitionKey: string;
    maxCheckpoints: number;
    yieldBetweenChunks?: boolean;
  },
): Promise<{ manifest: ChunkedLocalSafetyManifest; latest: Array<{ id: string; createdAt: number; transitionKey: string }>; concurrentId?: string } | undefined> {
  const count = await countRootWorkspacesInDb(db);
  if (count === 0) return undefined;

  let blobCount = 0;
  const encoder = new StreamingNdjsonEncoder({
    collectChunks: false,
    yieldBetweenChunks: options.yieldBetweenChunks ?? false,
    onChunk: async (compressed, chunkIndex) => {
      await db.kv.put({
        key: `${LOCAL_SAFETY_CHUNK_PREFIX}${options.id}:${chunkIndex}`,
        value: compressed,
      });
    },
  });

  // Hash header line first.
  encoder.hashOnlyLine(JSON.stringify({ t: 'meta', workspaceCount: count }));

  // Stream all 11 tables in sorted order.
  for (const tableName of LOCAL_SAFETY_TABLES) {
    if (tableName === 'blobs') {
      await forEachTableBatch(db.blobs, SNAPSHOT_IDB_BATCH_SIZE, async (rows) => {
        const kvBatch: { key: string; value: SourceBlob }[] = [];
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          encoder.hashOnlyLine(blobMetaLine(row));
          kvBatch.push({ key: `${LOCAL_SAFETY_BLOB_PREFIX}${options.id}:${blobCount++}`, value: row });
        }
        if (kvBatch.length) await db.kv.bulkPut(kvBatch);
        if (options.yieldBetweenChunks) await yieldToEventLoop();
      });
      continue;
    }
    const table = db[tableName] as Table<unknown, string>;
    await forEachTableBatch(table, SNAPSHOT_IDB_BATCH_SIZE, async (rows) => {
      for (let i = 0; i < rows.length; i += 1) {
        await encoder.writeLine(JSON.stringify({ t: tableName, v: rows[i] }));
      }
    });
  }

  const encoded = await encoder.finish();
  const manifest: ChunkedLocalSafetyManifest = {
    id: options.id,
    createdAt: options.createdAt,
    transitionKey: options.transitionKey,
    workspaceCount: count,
    checksum: encoded.contentHash,
    format: SNAPSHOT_NDJSON_FORMAT,
    chunkCount: encoded.chunkCount,
    blobCount,
  };

  let concurrentId: string | undefined;
  let staleIds: string[] = [];
  let latest: Array<{ id: string; createdAt: number; transitionKey: string }> = [];

  await db.transaction('rw', db.kv, async () => {
    const rawIndex = (await db.kv.get(LOCAL_SAFETY_INDEX_KEY))?.value;
    const current: Array<{ id: string; createdAt: number; transitionKey: string }> = Array.isArray(rawIndex) ? rawIndex : [];
    const concurrent = current.find((entry) => entry.transitionKey === options.transitionKey);
    if (concurrent) {
      concurrentId = concurrent.id;
      latest = current;
      return;
    }

    const entry = { id: manifest.id, transitionKey: options.transitionKey, createdAt: manifest.createdAt };
    await db.kv.put({ key: `${LOCAL_SAFETY_RECORD_PREFIX}${manifest.id}`, value: manifest });
    latest = current
      .filter(({ id }) => id !== manifest.id)
      .concat(entry)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, options.maxCheckpoints);
    await db.kv.put({ key: LOCAL_SAFETY_INDEX_KEY, value: latest });
    const keep = new Set(latest.map(({ id }) => id));
    const keys = await db.kv.where('key').startsWith(LOCAL_SAFETY_RECORD_PREFIX).primaryKeys();
    staleIds = keys
      .map((key) => key.slice(LOCAL_SAFETY_RECORD_PREFIX.length))
      .filter((id) => !keep.has(id));
  });

  if (concurrentId) {
    await deleteLocalSafetySnapshotArtifacts(db, options.id);
    return { manifest, latest, concurrentId };
  }

  for (const staleId of staleIds) {
    await deleteLocalSafetySnapshotArtifacts(db, staleId);
  }

  return { manifest, latest };
}

// ---------------------------------------------------------------------------
// Worker request / response protocol
// ---------------------------------------------------------------------------

export type SnapshotStreamRequest =
  | { kind: 'encode-workspace'; payload: WorkspaceSnapshotPayload }
  | { kind: 'hash-workspace'; payload: WorkspaceSnapshotPayload }
  | { kind: 'decode-workspace'; chunks: Uint8Array<ArrayBuffer>[] }
  | {
    kind: 'create-safety-checkpoint';
    dbName: string;
    id: string;
    createdAt: number;
    transitionKey: string;
    maxCheckpoints: number;
  }
  | { kind: 'verify-safety-checkpoint'; dbName: string; manifest: ChunkedLocalSafetyManifest }
  | { kind: 'restore-safety-checkpoint'; dbName: string; manifest: ChunkedLocalSafetyManifest };

export type SnapshotStreamResponse =
  | { kind: 'encode-workspace'; result: StreamEncodeResult }
  | { kind: 'hash-workspace'; contentHash: string }
  | { kind: 'decode-workspace'; payload: WorkspaceSnapshotPayload }
  | {
    kind: 'create-safety-checkpoint';
    result: { manifest: ChunkedLocalSafetyManifest; latest: Array<{ id: string; createdAt: number; transitionKey: string }>; concurrentId?: string } | undefined;
  }
  | { kind: 'verify-safety-checkpoint'; valid: boolean }
  | { kind: 'restore-safety-checkpoint'; ok: true }
  | { kind: 'error'; message: string };

const workerDatabases = new Map<string, InkOSDB>();

async function getWorkerDb(dbName: string): Promise<InkOSDB> {
  let db = workerDatabases.get(dbName);
  if (!db) {
    db = new InkOSDB(dbName);
    workerDatabases.set(dbName, db);
  }
  if (!db.isOpen()) await db.open();
  return db;
}

export async function performSnapshotStreamRequest(
  request: SnapshotStreamRequest,
): Promise<SnapshotStreamResponse> {
  switch (request.kind) {
    case 'encode-workspace':
      return {
        kind: 'encode-workspace',
        result: await streamEncodeWorkspaceSnapshotPayload(request.payload, { collectChunks: true, yieldBetweenChunks: false }),
      };
    case 'hash-workspace':
      return {
        kind: 'hash-workspace',
        contentHash: await streamHashWorkspaceSnapshotPayload(request.payload, { yieldBetweenChunks: false }),
      };
    case 'decode-workspace':
      return {
        kind: 'decode-workspace',
        payload: await streamDecodeWorkspaceSnapshotChunks(request.chunks, { yieldBetweenChunks: false }),
      };
    case 'create-safety-checkpoint': {
      const db = await getWorkerDb(request.dbName);
      const result = await streamCreateChunkedLocalSafetySnapshot(db, {
        id: request.id,
        createdAt: request.createdAt,
        transitionKey: request.transitionKey,
        maxCheckpoints: request.maxCheckpoints,
        yieldBetweenChunks: false,
      });
      return { kind: 'create-safety-checkpoint', result };
    }
    case 'verify-safety-checkpoint': {
      const db = await getWorkerDb(request.dbName);
      const valid = await streamVerifyChunkedLocalSafetySnapshot(db, request.manifest, { yieldBetweenChunks: false });
      return { kind: 'verify-safety-checkpoint', valid };
    }
    case 'restore-safety-checkpoint': {
      const db = await getWorkerDb(request.dbName);
      await streamRestoreChunkedLocalSafetySnapshot(db, request.manifest, { yieldBetweenChunks: false });
      return { kind: 'restore-safety-checkpoint', ok: true };
    }
  }
}
