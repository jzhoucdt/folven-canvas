import { AuthError, getNetworkErrorMessage, isFolvenNetworkError } from '@folven/auth';
import { classifyNetworkError, formatNetworkError, isHtmlPayload, isNetworkResilienceError } from './networkGuard';
import { formatSyncHttpStatus, LocalSafetySnapshotError, SERVER_UNAVAILABLE_MESSAGE, SyncAbortError, SyncHttpError, SyncStallError } from './syncErrors';

const SNAPSHOT_STORAGE_UNAVAILABLE = '无法写入本地安全备份。请检查设备存储空间或浏览器的存储权限后重试。';
const SNAPSHOT_VERIFICATION_FAILED = '本地安全备份校验未通过，为保护你的数据，已暂停当前操作，请重试。';
const LOCAL_STORAGE_UNAVAILABLE = '本地存储暂时不可用，请检查设备存储空间或浏览器权限后重试。';
const NETWORK_UNAVAILABLE = '无法连接到服务器，请检查网络连接和服务器地址后重试';

function formatKnownError(error: unknown): string | undefined {
  if (isNetworkResilienceError(error)) return formatNetworkError(error);
  if (isFolvenNetworkError(error)) return getNetworkErrorMessage(error.kind, 'zh');
  if (error instanceof SyncAbortError) return '同步已取消';
  if (error instanceof SyncStallError) return '同步连接超时，请检查网络后重试';
  if (error instanceof SyncHttpError || error instanceof AuthError) {
    if (error.status !== undefined) return formatSyncHttpStatus(error.status, error.code);
  }
  if (error instanceof LocalSafetySnapshotError) {
    switch (error.code) {
      case 'storage_unavailable': return SNAPSHOT_STORAGE_UNAVAILABLE;
      case 'checkpoint_missing': return '找不到本地安全备份，或备份校验未通过。请选择其他备份。';
      case 'checkpoint_verification_failed': return SNAPSHOT_VERIFICATION_FAILED;
    }
  }
  if (error instanceof DOMException || error instanceof Error) {
    if (error.name === 'AbortError') return '操作已取消';
    if (error.name === 'TimeoutError') return '请求超时，请检查网络连接后重试';
    if (/^(?:DatabaseClosedError|QuotaExceededError|OpenFailedError|VersionError|InvalidStateError|UnknownError|MissingAPIError)$/.test(error.name)) {
      return LOCAL_STORAGE_UNAVAILABLE;
    }
  }
}

function formatErrorMessage(message: string, fallback: string): string {
  const trimmed = message.trim();
  if (/safety checkpoint.*indexeddb/i.test(trimmed)) return SNAPSHOT_STORAGE_UNAVAILABLE;
  if (/safety checkpoint.*(?:failed verification|missing)|could not verify.*safety checkpoint/i.test(trimmed)) {
    return SNAPSHOT_VERIFICATION_FAILED;
  }
  if (/indexeddb|idbdatabase|databaseclosederror|quotaexceedederror|dexie|\bdisk full\b/i.test(trimmed)) return LOCAL_STORAGE_UNAVAILABLE;
  if (classifyNetworkError(trimmed) === 'captive_portal') return formatNetworkError(trimmed);
  if (/failed to fetch|network\s?error|load failed|err_network|econnrefused|enotfound|fetch failed/i.test(trimmed)) {
    return NETWORK_UNAVAILABLE;
  }

  const status = /(?:请求失败|状态码|\bhttp(?:\/\d(?:\.\d)?)?(?:\s+error)?|\bstatus(?:\s+code)?)\s*[:：·，,（(]?\s*([45]\d\d)\b/i.exec(trimmed);
  if (status) return formatSyncHttpStatus(Number(status[1]));
  if (isHtmlPayload(trimmed) || /<(?:!doctype|html|head|body)\b/i.test(trimmed)) return SERVER_UNAVAILABLE_MESSAGE;
  if (/<[^>]+>|\b(?:Bad Gateway|Service Unavailable|Internal Server Error)\b|\b[a-z]*(?:Error|Exception)\s*[:：]/i.test(trimmed)) {
    return fallback;
  }
  return /[\u4e00-\u9fff]/.test(trimmed) ? trimmed : fallback;
}

export function formatCanvasError(error: unknown, fallback = '操作未能完成，请稍后重试'): string {
  // Sync and download failures can wrap the original typed error in a diagnostic message.
  const visited = new Set<unknown>();
  let current = error;
  while (!visited.has(current)) {
    const message = formatKnownError(current);
    if (message) return message;
    if (!(current instanceof Error)) break;
    visited.add(current);
    current = 'httpError' in current && current.httpError instanceof SyncHttpError ? current.httpError : current.cause;
  }

  if (error instanceof DOMException || error instanceof Error) return formatErrorMessage(error.message, fallback);
  return typeof error === 'string' ? formatErrorMessage(error, fallback) : fallback;
}
