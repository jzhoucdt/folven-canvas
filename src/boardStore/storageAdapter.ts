/** Storage primitives shared by the chunk engine and the storage worker. */
export const MAX_PACK_BYTES = 64 * 1024 * 1024;
export const FRAME_MAGIC = 0x4643484b;
export const FRAME_HEADER_BYTES = 12;
const MIPMAP_PREFIX = 'mipmap-';
const FALLBACK_ERRORS = new Set(['QuotaExceededError', 'NoModificationAllowedError', 'InvalidStateError']);

const CRC32C_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ ((value & 1) ? 0x82f63b78 : 0);
  return value >>> 0;
});

export function walCrc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC32C_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeFrame(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const header = new DataView(frame.buffer);
  header.setUint32(0, FRAME_MAGIC);
  header.setUint32(4, payload.byteLength, true);
  header.setUint32(8, walCrc32c(payload), true);
  frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

export interface StorageAdapter {
  readRange(key: string, offset: number, length: number): Promise<Uint8Array>;
  append(key: string, bytes: Uint8Array): Promise<number>;
  writeAtomic(key: string, bytes: Uint8Array): Promise<void>;
  truncate(key: string, size: number): Promise<void>;
  size(key: string): Promise<number>;
  remove(key: string): Promise<void>;
  listKeys(): Promise<string[]>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface ChunkStorageAdapter {
  read(key: string): Promise<Uint8Array | undefined>;
  writeAtomic(key: string, bytes: Uint8Array): Promise<void>;
  remove(key: string): Promise<void>;
}

export function createChunkStorageAdapter(storage: StorageAdapter): ChunkStorageAdapter {
  return {
    async read(key) {
      const size = await storage.size(key);
      return size ? storage.readRange(key, 0, size) : undefined;
    },
    writeAtomic: (key, bytes) => storage.writeAtomic(key, bytes),
    remove: (key) => storage.remove(key),
  };
}

function assertRange(offset: number, length: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('Range offset and length must be nonnegative safe integers');
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : '';
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer { return bytes.slice().buffer as ArrayBuffer; }

export async function withStorageLock<T>(lockName: string, operation: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? locks.request(lockName, { mode: 'exclusive' }, operation) : operation();
}

type SyncAccessHandle = {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};

export class OpfsPackStorageAdapter implements StorageAdapter {
  constructor(private readonly directory: FileSystemDirectoryHandle) {}

  private async file(key: string, create = false): Promise<FileSystemFileHandle> {
    return this.directory.getFileHandle(key, { create });
  }

  async readRange(key: string, offset: number, length: number): Promise<Uint8Array> {
    assertRange(offset, length);
    try {
      const handle = await this.file(key);
      const file = await handle.getFile();
      return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    } catch (error) {
      if (errorName(error) === 'NotFoundError') return new Uint8Array();
      throw error;
    }
  }

  async append(key: string, bytes: Uint8Array): Promise<number> {
    const file = await this.file(key, true) as FileSystemFileHandle & { createSyncAccessHandle?: () => Promise<SyncAccessHandle> };
    if (file.createSyncAccessHandle) {
      const handle = await file.createSyncAccessHandle();
      try {
        const offset = handle.getSize();
        if (offset + bytes.byteLength > MAX_PACK_BYTES) throw new PackRolloverError(key);
        handle.write(bytes, { at: offset });
        handle.flush();
        return offset;
      } finally { handle.close(); }
    }
    const current = await file.getFile();
    const offset = current.size;
    if (offset + bytes.byteLength > MAX_PACK_BYTES) throw new PackRolloverError(key);
    const writable = await file.createWritable({ keepExistingData: true });
    try {
      await writable.write({ type: 'write', position: offset, data: ownedBuffer(bytes) });
      await writable.close();
      return offset;
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
  }

  async writeAtomic(key: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength > MAX_PACK_BYTES) throw new PackRolloverError(key);
    const file = await this.file(key, true);
    const writable = await file.createWritable();
    try { await writable.write(ownedBuffer(bytes)); await writable.close(); }
    catch (error) { await writable.abort().catch(() => undefined); throw error; }
  }

  async truncate(key: string, size: number): Promise<void> {
    assertRange(size, 0);
    const file = await this.file(key, true);
    const writable = await file.createWritable({ keepExistingData: true });
    try { await writable.truncate(size); await writable.close(); }
    catch (error) { await writable.abort().catch(() => undefined); throw error; }
  }

  async size(key: string): Promise<number> {
    try { return (await (await this.file(key)).getFile()).size; }
    catch (error) { if (errorName(error) === 'NotFoundError') return 0; throw error; }
  }
  async remove(key: string): Promise<void> { await this.directory.removeEntry(key).catch((error: unknown) => { if (errorName(error) !== 'NotFoundError') throw error; }); }
  async listKeys(): Promise<string[]> {
    const entries = this.directory as FileSystemDirectoryHandle & { entries: () => AsyncIterableIterator<[string, FileSystemHandle]> };
    const keys: string[] = [];
    for await (const [name] of entries.entries()) keys.push(name);
    return keys;
  }
  async flush(): Promise<void> {}
  async close(): Promise<void> {}
  async evictMipmaps(): Promise<number> {
    const names = (await this.listKeys()).filter((name) => name.startsWith(MIPMAP_PREFIX));
    for (const name of names) await this.remove(name);
    return names.length;
  }
}

export class PackRolloverError extends Error {
  constructor(readonly key: string) { super(`Pack ${key} reached the 64 MiB rollover ceiling`); this.name = 'PackRolloverError'; }
}

export class IdbBlobStorageAdapter implements StorageAdapter {
  constructor(private readonly db: IDBDatabase) {}
  static async open(databaseName = 'inkos-chunk-packs'): Promise<IdbBlobStorageAdapter> {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains('packs')) request.result.createObjectStore('packs'); };
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    return new IdbBlobStorageAdapter(db);
  }
  private async get(key: string): Promise<Blob> {
    const tx = this.db.transaction('packs', 'readonly');
    return await new Promise<Blob>((resolve, reject) => { const req = tx.objectStore('packs').get(key); req.onsuccess = () => resolve(req.result ?? new Blob()); req.onerror = () => reject(req.error); });
  }
  private async put(key: string, blob: Blob): Promise<void> {
    const tx = this.db.transaction('packs', 'readwrite');
    tx.objectStore('packs').put(blob, key);
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); tx.onerror = () => reject(tx.error); });
  }
  async readRange(key: string, offset: number, length: number): Promise<Uint8Array> { assertRange(offset, length); return new Uint8Array(await (await this.get(key)).slice(offset, offset + length).arrayBuffer()); }
  async append(key: string, bytes: Uint8Array): Promise<number> { const blob = await this.get(key); const offset = blob.size; if (offset + bytes.byteLength > MAX_PACK_BYTES) throw new PackRolloverError(key); await this.put(key, new Blob([blob, ownedBuffer(bytes)])); return offset; }
  async writeAtomic(key: string, bytes: Uint8Array): Promise<void> { if (bytes.byteLength > MAX_PACK_BYTES) throw new PackRolloverError(key); await this.put(key, new Blob([ownedBuffer(bytes)])); }
  async truncate(key: string, size: number): Promise<void> { assertRange(size, 0); await this.put(key, (await this.get(key)).slice(0, size)); }
  async size(key: string): Promise<number> { return (await this.get(key)).size; }
  async remove(key: string): Promise<void> { const tx = this.db.transaction('packs', 'readwrite'); tx.objectStore('packs').delete(key); await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); }
  async listKeys(): Promise<string[]> { const tx = this.db.transaction('packs', 'readonly'); return await new Promise<string[]>((resolve, reject) => { const req = tx.objectStore('packs').getAllKeys(); req.onsuccess = () => resolve(req.result.map(String)); req.onerror = () => reject(req.error); }); }
  async flush(): Promise<void> {}
  async close(): Promise<void> { this.db.close(); }
}

export interface StorageTelemetry { backend: 'opfs' | 'idb'; mipmapPacksEvicted: number; }

export class ResilientStorageAdapter implements StorageAdapter {
  private readonly route = new Map<string, 'opfs' | 'idb'>();
  private pending: Promise<unknown> = Promise.resolve();
  lastTelemetry: StorageTelemetry = { backend: 'opfs', mipmapPacksEvicted: 0 };
  constructor(private readonly opfs: OpfsPackStorageAdapter, private readonly idb: IdbBlobStorageAdapter) {}
  static async open(options: { directory?: FileSystemDirectoryHandle; databaseName?: string } = {}): Promise<ResilientStorageAdapter> {
    const directory = options.directory ?? await navigator.storage.getDirectory();
    return new ResilientStorageAdapter(new OpfsPackStorageAdapter(directory), await IdbBlobStorageAdapter.open(options.databaseName));
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> { const result = this.pending.then(fn); this.pending = result.catch(() => undefined); return result; }
  private async store(key: string): Promise<StorageAdapter> {
    if (!this.route.has(key) && (await this.idb.listKeys()).includes(key)) this.route.set(key, 'idb');
    return this.route.get(key) === 'idb' ? this.idb : this.opfs;
  }
  async readRange(key: string, offset: number, length: number): Promise<Uint8Array> { return (await this.store(key)).readRange(key, offset, length); }
  async size(key: string): Promise<number> { return (await this.store(key)).size(key); }
  async append(key: string, bytes: Uint8Array): Promise<number> {
    return this.serial(() => withStorageLock(`inkos:${key}`, async () => {
      const selected = await this.store(key);
      try {
        const offset = await selected.append(key, bytes);
        this.lastTelemetry = { backend: selected === this.idb ? 'idb' : 'opfs', mipmapPacksEvicted: 0 };
        return offset;
      } catch (error) {
        if (selected === this.idb || !FALLBACK_ERRORS.has(errorName(error))) throw error;
        let evicted = 0;
        if (errorName(error) === 'QuotaExceededError') {
          evicted = await this.opfs.evictMipmaps();
          try { const offset = await this.opfs.append(key, bytes); this.lastTelemetry = { backend: 'opfs', mipmapPacksEvicted: evicted }; return offset; }
          catch (retryError) { if (!FALLBACK_ERRORS.has(errorName(retryError))) throw retryError; }
        }
        const prior = await this.opfs.readRange(key, 0, await this.opfs.size(key));
        const combined = new Uint8Array(prior.byteLength + bytes.byteLength);
        combined.set(prior);
        combined.set(bytes, prior.byteLength);
        await this.idb.writeAtomic(key, combined);
        this.route.set(key, 'idb');
        this.lastTelemetry = { backend: 'idb', mipmapPacksEvicted: evicted };
        return prior.byteLength;
      }
    }));
  }
  async writeAtomic(key: string, bytes: Uint8Array): Promise<void> { return this.serial(async () => { try { await this.opfs.writeAtomic(key, bytes); this.route.delete(key); } catch (error) { if (!FALLBACK_ERRORS.has(errorName(error))) throw error; await this.evictFor(error); try { await this.opfs.writeAtomic(key, bytes); this.route.delete(key); } catch (retryError) { if (!FALLBACK_ERRORS.has(errorName(retryError))) throw retryError; await this.idb.writeAtomic(key, bytes); this.route.set(key, 'idb'); } } }); }
  private async evictFor(error: unknown): Promise<void> { if (errorName(error) === 'QuotaExceededError') await this.opfs.evictMipmaps(); }
  async truncate(key: string, size: number): Promise<void> { return (await this.store(key)).truncate(key, size); }
  async remove(key: string): Promise<void> { await Promise.all([this.opfs.remove(key), this.idb.remove(key)]); this.route.delete(key); }
  async listKeys(): Promise<string[]> { return [...new Set([...(await this.opfs.listKeys()), ...(await this.idb.listKeys())])]; }
  async flush(): Promise<void> { await Promise.all([this.opfs.flush(), this.idb.flush()]); }
  async close(): Promise<void> { await Promise.all([this.opfs.close(), this.idb.close()]); }
}

export interface RecoveryResult { committedFrames: number; validBytes: number; truncatedBytes: number; tailReason: 'partial_header' | 'invalid_magic' | 'partial_payload' | 'checksum_mismatch' | null; }
export async function recoverPackLog(store: Pick<StorageAdapter, 'size' | 'readRange' | 'truncate'>, key: string, visit: (payload: Uint8Array, index: number) => void = () => undefined): Promise<RecoveryResult> {
  const total = await store.size(key);
  let validBytes = 0;
  let committedFrames = 0;
  let tailReason: RecoveryResult['tailReason'] = null;
  while (validBytes < total) {
    const headerBytes = await store.readRange(key, validBytes, FRAME_HEADER_BYTES);
    if (headerBytes.byteLength !== FRAME_HEADER_BYTES) { tailReason = 'partial_header'; break; }
    const header = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
    const payloadLength = header.getUint32(4, true);
    if (header.getUint32(0) !== FRAME_MAGIC) { tailReason = 'invalid_magic'; break; }
    if (payloadLength > total - validBytes - FRAME_HEADER_BYTES) { tailReason = 'partial_payload'; break; }
    const payload = await store.readRange(key, validBytes + FRAME_HEADER_BYTES, payloadLength);
    if (payload.byteLength !== payloadLength || walCrc32c(payload) !== header.getUint32(8, true)) { tailReason = 'checksum_mismatch'; break; }
    visit(payload, committedFrames++);
    validBytes += FRAME_HEADER_BYTES + payloadLength;
  }
  const truncatedBytes = total - validBytes;
  if (truncatedBytes) await store.truncate(key, validBytes);
  return { committedFrames, validBytes, truncatedBytes, tailReason };
}
