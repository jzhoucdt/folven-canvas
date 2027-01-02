const FRAME_MAGIC = 0x4643484b; // FCHK on disk
export const FRAME_HEADER_BYTES = 12;
const MIPMAP_PREFIX = 'mipmap-';
const FALLBACK_ERRORS = new Set([
  'QuotaExceededError', 'NoModificationAllowedError', 'InvalidStateError',
]);

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value >>> 1) ^ ((value & 1) ? 0x82f63b78 : 0);
  }
  return value;
});

export function crc32c(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeFrame(payload) {
  const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const header = new DataView(frame.buffer);
  header.setUint32(0, FRAME_MAGIC);
  header.setUint32(4, payload.byteLength, true);
  header.setUint32(8, crc32c(payload), true);
  frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

export async function recoverFrameLog(store, key, visit = () => {}) {
  const size = await store.size(key);
  let validBytes = 0;
  let committedFrames = 0;
  let tailReason = null;
  while (validBytes < size) {
    const bytes = await store.readRange(key, validBytes, FRAME_HEADER_BYTES);
    if (bytes.byteLength !== FRAME_HEADER_BYTES) {
      tailReason = 'partial_header';
      break;
    }
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const payloadSize = header.getUint32(4, true);
    const payloadStart = validBytes + FRAME_HEADER_BYTES;
    if (header.getUint32(0) !== FRAME_MAGIC) {
      tailReason = 'invalid_magic';
      break;
    }
    if (payloadSize > size - payloadStart) {
      tailReason = 'partial_payload';
      break;
    }
    const payload = await store.readRange(key, payloadStart, payloadSize);
    if (payload.byteLength !== payloadSize || crc32c(payload) !== header.getUint32(8, true)) {
      tailReason = 'checksum_mismatch';
      break;
    }
    visit(payload, committedFrames);
    committedFrames += 1;
    validBytes = payloadStart + payloadSize;
  }
  const truncatedBytes = size - validBytes;
  if (truncatedBytes) await store.truncate(key, validBytes);
  return { committedFrames, validBytes, truncatedBytes, tailReason };
}

async function readBlobRange(blob, offset, len) {
  return new Uint8Array(await blob.slice(offset, offset + len).arrayBuffer());
}

export class OpfsPageStore {
  constructor(directory) {
    this.directory = directory;
  }

  async snapshot(key) {
    try {
      return await (await this.directory.getFileHandle(key)).getFile();
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
      return new Blob();
    }
  }

  async size(key) {
    return (await this.snapshot(key)).size;
  }

  async readRange(key, offset, len) {
    return readBlobRange(await this.snapshot(key), offset, len);
  }

  async #changeFile(key, operation) {
    const file = await this.directory.getFileHandle(key, { create: true });
    const writer = await file.createWritable({ keepExistingData: true, mode: 'exclusive' });
    try {
      await operation(writer);
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
  }

  async writeAt(key, offset, bytes) {
    await this.#changeFile(key, (writer) => writer.write({ type: 'write', position: offset, data: bytes }));
  }

  async truncate(key, size) {
    await this.#changeFile(key, (writer) => writer.truncate(size));
  }

  async evictMipmapPacks() {
    let evicted = 0;
    for await (const [name, handle] of this.directory.entries()) {
      if (handle.kind === 'file' && name.startsWith(MIPMAP_PREFIX)) {
        await this.directory.removeEntry(name);
        evicted += 1;
      }
    }
    return evicted;
  }
}

class BlobPageStore {
  constructor(records) {
    this.records = records;
  }

  async has(key) {
    return (await this.records.get(key)) !== undefined;
  }

  async snapshot(key) {
    return (await this.records.get(key)) ?? new Blob();
  }

  async size(key) {
    return (await this.snapshot(key)).size;
  }

  async readRange(key, offset, len) {
    return readBlobRange(await this.snapshot(key), offset, len);
  }

  async writeAt(key, offset, bytes) {
    const blob = await this.snapshot(key);
    if (offset > blob.size) throw new RangeError('Write offset is past the end of the page');
    await this.records.put(key, new Blob([blob.slice(0, offset), bytes, blob.slice(offset + bytes.byteLength)]));
  }

  async replace(key, blob) {
    await this.records.put(key, blob);
  }

  async truncate(key, size) {
    await this.replace(key, (await this.snapshot(key)).slice(0, size));
  }
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export class IdbBlobPageStore extends BlobPageStore {
  constructor(db) {
    super({
      get: (key) => idbRequest(db.transaction('pages').objectStore('pages').get(key)),
      put: (key, blob) => new Promise((resolve, reject) => {
        const transaction = db.transaction('pages', 'readwrite');
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        transaction.objectStore('pages').put(blob, key);
      }),
    });
    this.db = db;
  }

  static async open(name = 'phase0-pages') {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('pages');
    return new IdbBlobPageStore(await idbRequest(request));
  }

  close() {
    this.db.close();
  }
}

export class StorageAdapter {
  #pending = Promise.resolve();

  constructor({ opfs, idb }) {
    this.opfs = opfs;
    this.idb = idb;
  }

  static async open({ directory, databaseName } = {}) {
    const root = directory ?? await navigator.storage.getDirectory();
    return new StorageAdapter({ opfs: new OpfsPageStore(root), idb: await IdbBlobPageStore.open(databaseName) });
  }

  async readRange(key, offset, len) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(len) || len < 0) {
      throw new RangeError('Range offset and length must be nonnegative safe integers');
    }
    const store = await this.idb.has(key) ? this.idb : this.opfs;
    return store.readRange(key, offset, len);
  }

  evictMipmapPacks() {
    return this.opfs.evictMipmapPacks();
  }

  #runSerial(operation) {
    const result = this.#pending.then(operation);
    this.#pending = result.catch(() => {});
    return result;
  }

  writeFrame(key, payload) {
    const frame = encodeFrame(payload);
    return this.#runSerial(async () => {
      if (await this.idb.has(key)) {
        const offset = await this.idb.size(key);
        await this.idb.writeAt(key, offset, frame);
        return { backend: 'idb', offset, bytes: frame.byteLength, mipmapPacksEvicted: 0 };
      }

      const offset = await this.opfs.size(key);
      const outcome = { backend: 'opfs', offset, bytes: frame.byteLength, mipmapPacksEvicted: 0 };
      try {
        await this.opfs.writeAt(key, offset, frame);
        return outcome;
      } catch (error) {
        if (!FALLBACK_ERRORS.has(error.name)) throw error;
        if (error.name === 'QuotaExceededError') {
          try {
            outcome.mipmapPacksEvicted = await this.evictMipmapPacks();
            await this.opfs.writeAt(key, offset, frame);
            return outcome;
          } catch (retryError) {
            if (!FALLBACK_ERRORS.has(retryError.name)) throw retryError;
          }
        }
      }

      // The IDB record becomes the durable route only when the whole replacement commits.
      const committed = (await this.opfs.snapshot(key)).slice(0, offset);
      if (committed.size !== offset) throw new Error('OPFS page changed during fallback');
      await this.idb.replace(key, new Blob([committed, frame]));
      return { ...outcome, backend: 'idb' };
    });
  }

  recover(key, visit) {
    return this.#runSerial(async () => {
      const store = await this.idb.has(key) ? this.idb : this.opfs;
      return recoverFrameLog(store, key, visit);
    });
  }
}

function memoryBlobStore() {
  const pages = new Map();
  return new BlobPageStore({ get: (key) => pages.get(key), put: (key, blob) => pages.set(key, blob) });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function sameBytes(actual, expected) {
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

const PAYLOADS = [
  Uint8Array.of(3, 7, 0, 9, 2), Uint8Array.of(5, 6, 0, 255, 4, 3), Uint8Array.of(255, 7, 15, 46),
];

async function runWriteFault(errors, expectedBackend) {
  const opfs = memoryBlobStore();
  const idb = memoryBlobStore();
  const adapter = new StorageAdapter({ opfs, idb });
  const key = 'chunk-0';
  const packKey = `${MIPMAP_PREFIX}0`;
  await adapter.writeFrame(key, PAYLOADS[0]);
  await opfs.replace(packKey, new Blob([new Uint8Array(64)]));

  const attempts = [];
  const faults = [...errors];
  const writeAt = opfs.writeAt.bind(opfs);
  opfs.writeAt = async (...args) => {
    const name = faults.shift();
    attempts.push(name ?? 'opfs_write');
    if (name) throw new DOMException('Injected write failure', name);
    await writeAt(...args);
  };
  opfs.evictMipmapPacks = async () => {
    attempts.push('evict_mipmap_packs');
    await opfs.replace(packKey, new Blob());
    return 1;
  };

  const outcome = await adapter.writeFrame(key, PAYLOADS[1]);
  const reopened = new StorageAdapter({ opfs, idb });
  const last = await reopened.writeFrame(key, PAYLOADS[2]);
  assert(last.backend === expectedBackend && outcome.backend === expectedBackend, 'Unexpected storage route');
  const quota = errors[0] === 'QuotaExceededError';
  assert((await opfs.size(packKey)) === (quota ? 0 : 64), 'Unexpected mipmap eviction');
  if (quota) assert(attempts[1] === 'evict_mipmap_packs', 'Must evict mipmaps before retrying the write');

  const result = await reopened.recover(key, (payload, index) => {
    assert(sameBytes(payload, PAYLOADS[index]), 'Committed payload changed during fallback');
  });
  const expected = new Uint8Array(await new Blob(PAYLOADS.map(encodeFrame)).arrayBuffer());
  for (let offset = 0; offset <= expected.length; offset += 1) {
    const bytes = await reopened.readRange(key, offset, 7);
    assert(sameBytes(bytes, expected.subarray(offset, offset + 7)), 'Range read changed during fallback');
  }
  assert(result.committedFrames === PAYLOADS.length && result.truncatedBytes === 0, 'Committed log was damaged');
  return { ...outcome, attempts, committedFrames: result.committedFrames, roundTripIntegrity: true };
}

async function runTailFault(corruptCrc) {
  const opfs = memoryBlobStore();
  const adapter = new StorageAdapter({ opfs, idb: memoryBlobStore() });
  const key = 'chunk-0';
  await adapter.writeFrame(key, PAYLOADS[0]);
  await adapter.writeFrame(key, PAYLOADS[1]);
  const committedBytes = await opfs.size(key);
  const badFrame = encodeFrame(PAYLOADS[2]);
  if (corruptCrc) badFrame[8] ^= 1;
  const tail = corruptCrc ? badFrame : badFrame.subarray(0, FRAME_HEADER_BYTES + 1);
  await opfs.writeAt(key, committedBytes, tail);
  const result = await adapter.recover(key, (payload, index) => {
    assert(sameBytes(payload, PAYLOADS[index]), 'Recovery changed a committed payload');
  });
  assert(result.committedFrames === 2 && result.truncatedBytes === tail.byteLength, 'Recovered the wrong byte range');
  assert(await opfs.size(key) === committedBytes, 'Recovery failed to persist the truncation');
  const postRecovery = await adapter.writeFrame(key, PAYLOADS[2]);
  assert(postRecovery.offset === committedBytes, 'Append did not reuse the recovered tail');
  const written = await adapter.readRange(key, committedBytes, badFrame.byteLength);
  assert(sameBytes(written, encodeFrame(PAYLOADS[2])), 'Post-recovery write changed');
  return { ...result, roundTripIntegrity: true };
}

export async function runQuotaFallbackChaos() {
  const quota = 'QuotaExceededError';
  return {
    passed: true,
    quotaRecovered: await runWriteFault([quota], 'opfs'),
    quotaFallback: await runWriteFault([quota, quota], 'idb'),
    noModificationFallback: await runWriteFault(['NoModificationAllowedError'], 'idb'),
    invalidStateFallback: await runWriteFault(['InvalidStateError'], 'idb'),
    tornTail: await runTailFault(false),
    corruptTail: await runTailFault(true),
  };
}
