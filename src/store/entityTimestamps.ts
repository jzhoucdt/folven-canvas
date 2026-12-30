export function nextEntityUpdatedAt(
  entity: { updatedAt?: number; createdAt?: number },
  now: number = Date.now(),
): number {
  return Math.max(now, (entity.updatedAt ?? entity.createdAt ?? 0) + 1);
}

export function withSyncTimestamp<Row extends { updatedAt?: number; createdAt?: number }>(row: Row, timestamp: number): Row {
  return (row.updatedAt ?? row.createdAt ?? 0) >= timestamp ? row : { ...row, updatedAt: timestamp };
}
