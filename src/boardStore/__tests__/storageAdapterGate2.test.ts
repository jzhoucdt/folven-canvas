import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createInProcessStorageClient } from '../inkStorageClient';
import { encodeFrame, IdbBlobStorageAdapter, MAX_PACK_BYTES, OpfsPackStorageAdapter, recoverPackLog, ResilientStorageAdapter, type StorageAdapter, walCrc32c, withStorageLock } from '../storageAdapter';

class MemoryAdapter implements StorageAdapter {
  readonly records = new Map<string, Uint8Array>();
  async readRange(key: string, offset: number, length: number) { return (this.records.get(key) ?? new Uint8Array()).slice(offset, offset + length); }
  async append(key: string, bytes: Uint8Array) { const old = this.records.get(key) ?? new Uint8Array(); const next = new Uint8Array(old.length + bytes.length); next.set(old); next.set(bytes, old.length); this.records.set(key, next); return old.length; }
  async writeAtomic(key: string, bytes: Uint8Array) { this.records.set(key, bytes.slice()); }
  async truncate(key: string, size: number) { this.records.set(key, (this.records.get(key) ?? new Uint8Array()).slice(0, size)); }
  async size(key: string) { return (this.records.get(key) ?? new Uint8Array()).length; }
  async remove(key: string) { this.records.delete(key); }
  async listKeys() { return [...this.records.keys()]; }
  async flush() {}
  async close() {}
}

describe('StorageAdapter WAL primitives', () => {
  it('frames payloads with CRC32C and repairs torn tails', async () => {
    const adapter = new MemoryAdapter();
    const first = Uint8Array.of(4, 8, 15, 16, 23, 42);
    const second = Uint8Array.of(3, 1, 4, 1, 5);
    const committed = encodeFrame(first);
    const torn = encodeFrame(second).subarray(0, 15);
    await adapter.writeAtomic('pack-0', new Uint8Array([...committed, ...torn]));
    const observed: Uint8Array[] = [];
    const result = await recoverPackLog(adapter, 'pack-0', (payload) => observed.push(payload));
    expect(observed).toEqual([first]);
    expect(result.tailReason).toBe('partial_payload');
    expect(result.truncatedBytes).toBe(torn.length);
    expect(await adapter.size('pack-0')).toBe(committed.length);
  });

  it('detects a damaged checksum and preserves tiny allocation behavior', async () => {
    const adapter = new MemoryAdapter();
    const frame = encodeFrame(Uint8Array.of(9, 8, 7));
    frame[8] ^= 0x80;
    await adapter.writeAtomic('tiny', frame);
    const result = await recoverPackLog(adapter, 'tiny');
    expect(result.tailReason).toBe('checksum_mismatch');
    expect(await adapter.size('tiny')).toBe(0);
    expect(walCrc32c(Uint8Array.of(1, 2, 3))).toBe(walCrc32c(Uint8Array.of(1, 2, 3)));
    expect(MAX_PACK_BYTES).toBe(64 * 1024 * 1024);
  });

  it('truncates partial headers and invalid-magic tails', async () => {
    const adapter = new MemoryAdapter();
    const committed = encodeFrame(Uint8Array.of(1, 2));
    for (const tail of [Uint8Array.of(0x46, 0x43, 0x48), Uint8Array.of(0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0)]) {
      await adapter.writeAtomic('tail', new Uint8Array([...committed, ...tail]));
      const result = await recoverPackLog(adapter, 'tail');
      expect(result.committedFrames).toBe(1);
      expect(result.truncatedBytes).toBe(tail.length);
      expect(await adapter.size('tail')).toBe(committed.length);
    }
  });

  it('evicts mipmap packs before retrying quota failures and falls back to IDB', async () => {
    const files = new Map<string, Uint8Array>([['mipmap-test', Uint8Array.of(8)]]);
    const root = {
      async getFileHandle(name: string, options?: { create?: boolean }) {
        if (!files.has(name) && !options?.create) throw new DOMException('Missing file', 'NotFoundError');
        if (!files.has(name)) files.set(name, new Uint8Array());
        return {
          async getFile() {
            const data = files.get(name) ?? new Uint8Array();
            return new Blob([data.slice().buffer as ArrayBuffer]);
          },
          async createWritable() {
            let next = files.get(name)?.slice() ?? new Uint8Array();
            return {
              async write(input: Uint8Array) { next = input.slice(); },
              async close() { files.set(name, next); },
              async abort() {},
            };
          },
        };
      },
      async removeEntry(name: string) { files.delete(name); },
      async *entries() { for (const name of files.keys()) yield [name, { kind: 'file' }]; },
    } as unknown as FileSystemDirectoryHandle;
    const opfs = new OpfsPackStorageAdapter(root);
    const append = opfs.append.bind(opfs);
    let attempts = 0;
    opfs.append = async (...args) => {
      attempts += 1;
      if (attempts <= 2) throw new DOMException('Injected quota failure', 'QuotaExceededError');
      return append(...args);
    };
    const idb = await IdbBlobStorageAdapter.open(`quota-test-${crypto.randomUUID()}`);
    const adapter = new ResilientStorageAdapter(opfs, idb);
    try {
      await adapter.append('pack', Uint8Array.of(5, 6, 7));
      expect(adapter.lastTelemetry.backend).toBe('idb');
      expect(adapter.lastTelemetry.mipmapPacksEvicted).toBe(1);
      expect(await adapter.readRange('pack', 0, 3)).toEqual(Uint8Array.of(5, 6, 7));
      expect(await opfs.size('mipmap-test')).toBe(0);
    } finally {
      await adapter.close();
    }
  });

  it('serializes callers through Web Locks when the API is available', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    if (typeof navigator === 'undefined') Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    const previousLocks = navigator.locks;
    let previous = Promise.resolve();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, _options: unknown, callback: () => Promise<unknown>) => {
      const current = previous.then(callback);
      previous = current.then(() => undefined, () => undefined);
      return current;
    } } });
    const observed: number[] = [];
    try {
      await Promise.all([1, 2, 3].map((value) => withStorageLock('same-pack', async () => {
        observed.push(value);
        await Promise.resolve();
      })));
      expect(observed).toEqual([1, 2, 3]);
    } finally {
      if (previousLocks === undefined) Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
      else Object.defineProperty(navigator, 'locks', { configurable: true, value: previousLocks });
      if (original === undefined) delete (globalThis as { navigator?: Navigator }).navigator;
      else Object.defineProperty(globalThis, 'navigator', original);
    }
  });

  it('serves storage RPCs in-process without allocating a pack ceiling', async () => {
    const adapter = new MemoryAdapter();
    const client = createInProcessStorageClient(adapter);
    await client.appendPack('small', encodeFrame(Uint8Array.of(7, 0, 7)));
    expect((await client.getStats()).bytes).toBeLessThan(128);
    expect((await client.recoverLog('small')).committedFrames).toBe(1);
    expect(await client.readRange('small', 12, 3)).toEqual(Uint8Array.of(7, 0, 7));
  });
});
