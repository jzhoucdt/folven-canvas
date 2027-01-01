import type { InkOSDB } from '../db/inkDb';
import type { SyncOperation } from './syncClient';

type SyncEntity = Pick<SyncOperation, 'collection' | 'entityId'>;

export function syncEntityKey({ collection, entityId }: SyncEntity): string {
  return `${collection}:${entityId}`;
}

/** Read the durable heads in the same transaction as the entity and queue write. */
export async function readEntitySyncTimestamps(db: InkOSDB, entities: readonly SyncEntity[]): Promise<Map<string, number>> {
  const timestamps = new Map<string, number>();
  if (!entities.length) return timestamps;
  const record = (key: string, timestamp: number) => {
    timestamps.set(key, Math.max(timestamps.get(key) ?? 0, timestamp));
  };
  const prefixes = ['workspace-sync:', 'workspace-sync-owner:'];
  const [scopeKeys] = await Promise.all([
    db.kv.where('key').startsWithAnyOf(prefixes).primaryKeys(),
    db.syncOps.where('[collection+entityId]').anyOf(entities.map(({ collection, entityId }) => [collection, entityId]))
      .each((op) => record(syncEntityKey(op), op.timestamp)),
  ]);
  const scopes = new Set(scopeKeys.map((key) => key.slice(key.indexOf(':') + 1)));
  scopes.add('guest');
  const entityKeys = [...new Set(entities.map(syncEntityKey))];
  const versionKeys = [...scopes].flatMap((scope) => entityKeys.map((key) => `${scope}:${key}`));
  for (const version of await db.syncVersions.bulkGet(versionKeys)) {
    if (version) record(version.key.slice(version.key.indexOf(':') + 1), version.timestamp);
  }
  return timestamps;
}
