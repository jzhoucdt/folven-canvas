import { ResilientStorageAdapter, recoverPackLog } from './storageAdapter';
import type { InkStorageRequest, InkStorageResponse } from './inkStorageClient';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const adapterPromise = ResilientStorageAdapter.open();

scope.onmessage = async ({ data }: MessageEvent<InkStorageRequest>) => {
  try {
    const adapter = await adapterPromise;
    let value: unknown;
    switch (data.type) {
      case 'appendPack': value = await adapter.append(data.key, data.bytes); break;
      case 'readPackRange':
      case 'readRange': value = await adapter.readRange(data.key, data.offset, data.length); break;
      case 'writeAtomic': await adapter.writeAtomic(data.key, data.bytes); break;
      case 'recoverLog': value = await recoverPackLog(adapter, data.key); break;
      case 'evictMipmaps': {
        let removed = 0;
        for (const key of await adapter.listKeys()) if (key.startsWith('mipmap-')) { await adapter.remove(key); removed += 1; }
        value = removed;
        break;
      }
      case 'getStats': {
        const keys = await adapter.listKeys();
        const sizes = await Promise.all(keys.map((key) => adapter.size(key)));
        value = { keys: keys.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
        break;
      }
      case 'flush': await adapter.flush(); break;
      case 'remove': await adapter.remove(data.key); break;
    }
    const response: InkStorageResponse = { id: data.id, ok: true, value };
    scope.postMessage(response);
  } catch (error) {
    const response: InkStorageResponse = { id: data.id, ok: false, error: error instanceof Error ? error.message : String(error), name: error instanceof Error ? error.name : 'Error' };
    scope.postMessage(response);
  }
};
