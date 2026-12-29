import type { SyncCursorWindow, SyncStage } from './syncClient';

export const SERVER_UNAVAILABLE_MESSAGE = '云端服务暂时不可用，请稍后重试';

export function formatSyncHttpStatus(status: number, code?: string): string {
  if (code === 'QUOTA_EXCEEDED') return '云端存储空间已满，请清理空间或升级后再试';
  if (code === 'FILE_TOO_LARGE') return '单个文件超出云端上传大小限制，建议改为仅本地保存';
  if (status === 401) return '登录状态已失效，请检查账号凭据或重新登录';
  if (status === 402) return '当前账号云同步权益受限，请检查订阅状态后重试';
  if (status === 403) return '没有权限执行此操作，请确认账号或访问权限';
  if (status === 404) return '未找到请求的云端内容或服务接口，请检查服务器设置';
  if (status === 408) return '请求超时，请检查网络连接后重试';
  if (status === 409) return '云端数据存在版本冲突，请稍后重新同步';
  if (status === 413) return '内容超出服务器允许的大小限制';
  if (status === 422) return '提交的数据格式无效，请检查后重试';
  if (status === 426) return '当前应用版本过旧，请更新后再试';
  if (status === 429) return '请求过于频繁，请稍后再试';
  if (status >= 500) return SERVER_UNAVAILABLE_MESSAGE;
  return '请求未能完成，请检查设置后重试';
}

export class SyncHttpError extends Error {
  constructor(readonly status: number, readonly detail?: string, readonly validationIssues?: unknown[],
    readonly conflict?: { code: string; opId?: string; collection?: string }, readonly clientRequestId?: string,
    readonly window?: SyncCursorWindow, readonly code?: string, readonly actionUrl?: string,
    readonly actionLabel?: string, readonly retryAfterMs?: number) {
    super(formatSyncHttpStatus(status, code));
    this.name = 'SyncHttpError';
  }
}

export class SyncStallError extends Error {
  readonly code = 'sync_stalled';
  constructor(readonly stage: SyncStage, readonly elapsedMs: number, readonly requestId: string) {
    super(`同步请求停滞（${Math.round(elapsedMs / 1000)} 秒无响应）`);
    this.name = 'SyncStallError';
  }
}

export class SyncAbortError extends Error {
  readonly code = 'sync_aborted';
  constructor(readonly stage: SyncStage, readonly requestId?: string) {
    super('同步已取消');
    this.name = 'SyncAbortError';
  }
}

export type LocalSafetySnapshotErrorCode = 'storage_unavailable' | 'checkpoint_verification_failed' | 'checkpoint_missing';

export class LocalSafetySnapshotError extends Error {
  constructor(readonly code: LocalSafetySnapshotErrorCode, message: string) {
    super(message);
    this.name = 'LocalSafetySnapshotError';
  }
}
