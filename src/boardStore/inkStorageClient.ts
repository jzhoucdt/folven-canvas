import { recoverPackLog, type RecoveryResult, type StorageAdapter } from './storageAdapter';

export type InkStorageRequest =
  | { id: number; type: 'appendPack'; key: string; bytes: Uint8Array }
  | { id: number; type: 'readPackRange' | 'readRange'; key: string; offset: number; length: number }
  | { id: number; type: 'writeAtomic'; key: string; bytes: Uint8Array }
  | { id: number; type: 'recoverLog'; key: string }
  | { id: number; type: 'evictMipmaps' }
  | { id: number; type: 'getStats' }
  | { id: number; type: 'flush' }
  | { id: number; type: 'remove'; key: string };

export type InkStorageResponse = { id: number; ok: true; value?: unknown } | { id: number; ok: false; error: string; name: string };
type RequestWithoutId = InkStorageRequest extends infer Request ? Request extends InkStorageRequest ? Omit<Request, 'id'> : never : never;

export interface InkStorageClient {
  appendPack(key: string, bytes: Uint8Array): Promise<number>;
  readPackRange(key: string, offset: number, length: number): Promise<Uint8Array>;
  readRange(key: string, offset: number, length: number): Promise<Uint8Array>;
  writeAtomic(key: string, bytes: Uint8Array): Promise<void>;
  recoverLog(key: string): Promise<RecoveryResult>;
  evictMipmaps(): Promise<number>;
  getStats(): Promise<{ keys: number; bytes: number }>;
  flush(): Promise<void>;
  remove(key: string): Promise<void>;
  close(): Promise<void>;
}

export function createInProcessStorageClient(adapter: StorageAdapter): InkStorageClient {
  return {
    appendPack: (key, bytes) => adapter.append(key, bytes),
    readPackRange: (key, offset, length) => adapter.readRange(key, offset, length),
    readRange: (key, offset, length) => adapter.readRange(key, offset, length),
    writeAtomic: (key, bytes) => adapter.writeAtomic(key, bytes),
    recoverLog: (key) => recoverPackLog(adapter, key),
    evictMipmaps: async () => {
      let removed = 0;
      for (const key of await adapter.listKeys()) if (key.startsWith('mipmap-')) { await adapter.remove(key); removed += 1; }
      return removed;
    },
    getStats: async () => {
      const keys = await adapter.listKeys();
      const sizes = await Promise.all(keys.map((key) => adapter.size(key)));
      return { keys: keys.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
    },
    flush: () => adapter.flush(),
    remove: (key) => adapter.remove(key),
    close: () => adapter.close(),
  };
}

export function createWorkerStorageClient(worker: Worker): InkStorageClient {
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void }>();
  worker.addEventListener('message', ({ data }: MessageEvent<InkStorageResponse>) => {
    const item = pending.get(data.id);
    if (!item) return;
    pending.delete(data.id);
    if (data.ok) item.resolve(data.value);
    else item.reject(Object.assign(new Error(data.error), { name: data.name }));
  });
  worker.addEventListener('error', (event) => {
    for (const item of pending.values()) item.reject(new Error(event.message || 'Storage worker failed'));
    pending.clear();
  });
  const request = <T>(message: RequestWithoutId): Promise<T> => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve: (value) => resolve(value as T), reject });
    worker.postMessage({ ...message, id });
  });
  return {
    appendPack: (key, bytes) => request<number>({ type: 'appendPack', key, bytes }),
    readPackRange: (key, offset, length) => request<Uint8Array>({ type: 'readPackRange', key, offset, length }),
    readRange: (key, offset, length) => request<Uint8Array>({ type: 'readRange', key, offset, length }),
    writeAtomic: (key, bytes) => request<void>({ type: 'writeAtomic', key, bytes }),
    recoverLog: (key) => request<RecoveryResult>({ type: 'recoverLog', key }),
    evictMipmaps: () => request<number>({ type: 'evictMipmaps' }),
    getStats: () => request<{ keys: number; bytes: number }>({ type: 'getStats' }),
    flush: () => request<void>({ type: 'flush' }),
    remove: (key) => request<void>({ type: 'remove', key }),
    close: async () => { await request<void>({ type: 'flush' }); worker.terminate(); },
  };
}
