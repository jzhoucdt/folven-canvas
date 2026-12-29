import { AuthError, FolvenNetworkError, getNetworkErrorMessage } from '@folven/auth';
import { describe, expect, it } from 'vitest';
import { formatCanvasError } from '../formatCanvasError';
import { LocalSafetySnapshotError } from '../localSafetySnapshot';
import { CloudQuotaError, SyncAbortError, SyncHttpError, SyncStallError } from '../syncClient';

describe('formatCanvasError', () => {
  it.each([
    [401, '登录状态已失效'],
    [403, '没有权限'],
    [404, '未找到'],
    [409, '版本冲突'],
    [429, '请求过于频繁'],
    [502, '云端服务暂时不可用'],
    [503, '云端服务暂时不可用'],
  ])('maps HTTP %i and keeps the response detail available for diagnostics', (status, expected) => {
    const detail = 'Bad Gateway <html>502</html>';
    const error = new SyncHttpError(status, detail);
    expect(formatCanvasError(error)).toContain(expected);
    expect(formatCanvasError(error)).toBe(error.message);
    expect(error.message).not.toMatch(/\b\d{3}\b|Bad Gateway|<html>/i);
    expect(error).toMatchObject({ status, detail });
  });

  it('maps quota, file size, stalled sync, and cancellation errors', () => {
    expect(formatCanvasError(new CloudQuotaError({ code: 'QUOTA_EXCEEDED', detail: 'quota full' }))).toContain('云端存储空间已满');
    expect(formatCanvasError(new CloudQuotaError({ code: 'FILE_TOO_LARGE', detail: 'too large' }))).toContain('单个文件超出云端上传大小限制');
    expect(formatCanvasError(new SyncStallError('push', 45_000, 'req-1'))).toContain('同步连接超时');
    expect(formatCanvasError(new SyncAbortError('pull'))).toBe('同步已取消');
    expect(formatCanvasError(new DOMException('', 'AbortError'))).toBe('操作已取消');
  });

  it('maps safety checkpoint failures and raw storage errors', () => {
    const raw = 'Cannot create a durable pre-cloud safety checkpoint because IndexedDB is unavailable.';
    expect(formatCanvasError(new LocalSafetySnapshotError('storage_unavailable', raw))).toContain('无法写入本地安全备份');
    expect(formatCanvasError(new LocalSafetySnapshotError('checkpoint_verification_failed', 'checksum mismatch'))).toContain('本地安全备份校验未通过');
    expect(formatCanvasError(new LocalSafetySnapshotError('checkpoint_missing', 'checkpoint missing'))).toContain('找不到本地安全备份');
    expect(formatCanvasError(new Error(raw))).toContain('无法写入本地安全备份');
    expect(formatCanvasError(new Error('Could not verify the pre-cloud local safety checkpoint.'))).toContain('本地安全备份校验未通过');
    expect(formatCanvasError(new Error('IndexedDB transaction aborted'))).toContain('本地存储暂时不可用');
    expect(formatCanvasError(new DOMException('', 'QuotaExceededError'))).toContain('本地存储暂时不可用');
  });

  it('maps Folven auth and Folven network errors with their typed fields', () => {
    const auth = new AuthError('backend detail', { status: 429 });
    expect(formatCanvasError(auth)).toContain('请求过于频繁');
    const network = new FolvenNetworkError({ kind: 'captive_portal', locale: 'en' });
    expect(formatCanvasError(network)).toBe(getNetworkErrorMessage('captive_portal', 'zh'));
  });

  it('maps typed causes of wrapped errors before reading the diagnostic text', () => {
    const cloudError = new SyncHttpError(401, 'session invalid');
    expect(formatCanvasError(new Error('下载失败', { cause: cloudError }))).toContain('登录状态已失效');
    const blobError = Object.assign(new Error('Could not upload blob'), { httpError: new CloudQuotaError({ code: 'QUOTA_EXCEEDED' }) });
    expect(formatCanvasError(blobError)).toContain('云端存储空间已满');
  });

  it.each(['同步请求失败 502 (Bad Gateway)', '请求失败 502', '请求失败 · 502', 'HTTP/1.1 502 Bad Gateway'])('maps the raw HTTP response %s', (raw) => {
    expect(formatCanvasError(new Error(raw))).toBe('云端服务暂时不可用，请稍后重试');
  });

  it('maps browser network errors while keeping plain Chinese guidance', () => {
    expect(formatCanvasError(new Error('<html><body>503 Service Unavailable</body></html>'))).toBe('云端服务暂时不可用，请稍后重试');
    expect(formatCanvasError(new TypeError('Failed to fetch'))).toContain('无法连接到服务器');
    expect(formatCanvasError(new TypeError('Failed to fetch: redirect mode is set to error'))).toContain('当前网络需要网页认证');
    expect(formatCanvasError(new Error('密码至少需要 8 位'))).toBe('密码至少需要 8 位');
    expect(formatCanvasError(new Error('原始错误 TypeError: bad input'), '请重试')).toBe('请重试');
    expect(formatCanvasError(new TypeError('undefined is not iterable'), '请重试')).toBe('请重试');
  });
});
