// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { inkDb } from '../../db/inkDb';
import { generateSamplePdfBytes } from '../../engine/samplePdf';
import { installDesktopDiagnostics } from '../../runtime/desktopDiagnostics';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useTransferStore, type TransferItem } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import { LocalSafetySnapshotError } from '../../sync/localSafetySnapshot';
import { SyncHttpError } from '../../sync/syncClient';
import { CloudAuthModal } from '../CloudAuthModal';
import { CloudStorageManager } from '../CloudStorageManager';
import { SettingsModal } from '../SettingsModal';
import { TransferStatusPill } from '../TransferStatusPill';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => null }));

function deferred<T>() {
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((_, fail) => { reject = fail; });
  return { promise, reject };
}

function button(name: string | RegExp) {
  return screen.getByRole<HTMLButtonElement>('button', { name });
}

describe('plain language and error mapping', () => {
  const originalCloud = suiteConfig.cloud;

  beforeEach(async () => {
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
    useTransferStore.getState().resetTransferStore();
  });

  afterEach(async () => {
    vi.useRealTimers();
    cleanup();
    suiteConfig.cloud = originalCloud;
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['input', 'performance', 'sync', 'ocr'] as const)('uses plain language in the primary %s settings', (tab) => {
    const { container } = render(<SettingsModal initialTab={tab} onClose={vi.fn()} />);
    const panel = container.querySelector('.ink-settings-panel');
    expect(panel).toBeTruthy();
    expect(panel?.textContent).not.toMatch(/Tauri 侧车|RapidOCR|Pix2Text|Apple Math Notes|卡西欧|压感 γ|One-Euro|IndexedDB|\bPAT\b|\bOIDC\b|\.inkos/);
  });

  it('keeps a saved OCR server address behind the advanced disclosure', () => {
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        ocrProvider: 'pix2text',
        ocrBackendUrl: 'https://ocr.example.test/api/ocr',
      },
    });

    render(<SettingsModal initialTab="ocr" onClose={vi.fn()} />);
    const ocrLabel = '自定义网页端识别服务地址';
    expect(screen.queryByLabelText(ocrLabel)).toBeNull();
    const ocrToggle = button(/高级设置.*自定义网页端识别服务地址/);
    expect(ocrToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(ocrToggle);
    expect(ocrToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText<HTMLInputElement>(ocrLabel).value).toBe('https://ocr.example.test/api/ocr');
    fireEvent.click(ocrToggle);
    expect(screen.queryByLabelText(ocrLabel)).toBeNull();
    fireEvent.click(ocrToggle);
    expect(screen.getByLabelText<HTMLInputElement>(ocrLabel).value).toBe('https://ocr.example.test/api/ocr');
  });

  it('keeps pressure curve fine-tuning behind the advanced disclosure', () => {
    useInkStore.setState({ stylusSettings: { ...useInkStore.getState().stylusSettings, pressureGamma: 1.35 } });
    render(<SettingsModal initialTab="input" onClose={vi.fn()} />);
    expect(screen.queryByText('压感灵敏度曲线')).toBeNull();
    fireEvent.click(button(/高级设置.*压感响应曲线微调/));
    expect(screen.getByRole<HTMLInputElement>('slider', { name: '压感灵敏度曲线' }).value).toBe('1.35');
  });

  it('keeps storage details behind the cache disclosure', () => {
    render(<SettingsModal initialTab="performance" onClose={vi.fn()} />);
    const cacheDescription = /画布显示缓存保存在运行内存中/;
    expect(screen.queryByText(cacheDescription)).toBeNull();
    fireEvent.click(button(/高级设置.*缓存存储位置与重建说明/));
    expect(screen.getByText(cacheDescription)).toBeTruthy();
  });

  it('keeps a saved self-hosted token behind the advanced disclosure', () => {
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings, syncMode: 'self-hosted', serverUrl: 'https://sync.example.test', authToken: 'saved-secret-token',
      },
    });
    render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
    const tokenLabel = '个人访问令牌（可选）';
    expect(screen.queryByLabelText(tokenLabel)).toBeNull();
    const tokenToggle = button(/高级设置.*使用访问令牌连接/);
    fireEvent.click(tokenToggle);
    expect(screen.getByLabelText<HTMLInputElement>(tokenLabel).value).toBe('saved-secret-token');
    fireEvent.click(tokenToggle);
    fireEvent.click(tokenToggle);
    expect(screen.getByLabelText<HTMLInputElement>(tokenLabel).value).toBe('saved-secret-token');
  });

  it('shows pending recovery actions and mapped transfer errors inline', async () => {
    const local = deferred<void>();
    const retry = deferred<void>();
    const item: TransferItem = {
      id: 'quota', name: 'notes.pdf', direction: 'upload', channel: 'edge', status: 'error',
      loadedBytes: 1024, totalBytes: 4096, speedBps: 0, startedAt: 1, updatedAt: 2,
      terminal: true, errorCode: 'QUOTA_EXCEEDED', error: '同步请求失败 502 (Bad Gateway)',
      makeLocalOnly: vi.fn(() => local.promise), retry: vi.fn(() => retry.promise),
    };
    useTransferStore.setState({ items: { [item.id]: item } });

    render(<TransferStatusPill />);
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-transfer-pill]')!);
    expect(screen.getByText(/服务器短暂维护中/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('502');

    fireEvent.click(button('改为仅本地'));
    expect(button('处理中…').disabled).toBe(true);
    expect(button('重试').disabled).toBe(true);
    await act(async () => local.reject(new LocalSafetySnapshotError('storage_unavailable', 'IndexedDB is unavailable')));
    expect((await screen.findByRole('alert')).textContent).toContain('无法写入本地安全备份');
    expect(screen.getByRole('alert').textContent).not.toMatch(/IndexedDB/i);

    fireEvent.click(button('重试'));
    expect(button('重试中…').disabled).toBe(true);
    expect(button('改为仅本地').disabled).toBe(true);
    await act(async () => retry.reject(new SyncHttpError(503, 'Service Unavailable')));
    expect((await screen.findByRole('alert')).textContent).toBe('云端服务暂时不可用，请稍后重试');
    expect(button('重试').disabled).toBe(false);
  });

  it('keeps an alert visible while retrying the phone configuration and maps a retry failure', async () => {
    suiteConfig.cloud = {
      enabled: true,
      authMode: 'phone-sms',
      phoneAuthBasePath: '/api/auth/phone',
      defaultServerUrl: 'https://cloud.example.test',
    };
    const retry = deferred<Response>();
    const phoneConfig = vi.fn(() => retry.promise).mockResolvedValueOnce(
      new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }),
    );
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/auth/phone/config')) return phoneConfig();
      return Response.json({}, { status: 404 });
    }));

    render(<CloudAuthModal onClose={vi.fn()} onSuccess={vi.fn()} serverUrl="https://cloud.example.test" />);
    expect((await screen.findByRole('alert')).textContent).toContain('服务器短暂维护中');
    expect(screen.getByRole('alert').textContent).not.toContain('502');

    fireEvent.click(button('重试'));
    expect(button('重试中…').disabled).toBe(true);
    await waitFor(() => expect(phoneConfig).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alert').textContent).toContain('服务器短暂维护中');
    await act(async () => retry.reject(new SyncHttpError(503, 'Upstream down')));
    await waitFor(() => expect(button('重试').disabled).toBe(false));
    expect(screen.getByRole('alert').textContent).toContain('服务器短暂维护中');
    expect(screen.getByRole('alert').textContent).not.toContain('503');

    phoneConfig.mockResolvedValueOnce(Response.json({ smsEnabled: true }));
    fireEvent.click(button('重试'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(phoneConfig).toHaveBeenCalledTimes(3);
  });

  it('shows 行板 storage from the existing dailyos_used_bytes response key', async () => {
    useInkStore.setState({
      workspaceSettings: { ...defaultWorkspaceSettings, syncEnabled: true, serverUrl: 'https://sync.example.test' },
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      quota_bytes: 1000, unlimited: false, used_bytes: 500, inkos_used_bytes: 300, dailyos_used_bytes: 200,
      trash_bytes: 0, max_file_bytes: 500 * 1024 ** 2, workspaces: [],
    })));
    render(<CloudStorageManager />);
    expect(await screen.findByText('行板 200 B')).toBeTruthy();
    expect(screen.queryByText(/DailyOS/)).toBeNull();
  });

  it('uses Folven Canvas branding in the sample PDF and diagnostics download', () => {
    const pdf = new TextDecoder().decode(generateSamplePdfBytes(2));
    expect(pdf).toContain('FOLVEN CANVAS RESEARCH NOTES');
    expect(pdf).toContain('Folven Canvas sample paper');
    expect(pdf).not.toMatch(/inkos/i);

    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diag');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    installDesktopDiagnostics();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F8', ctrlKey: true, shiftKey: true }));
    expect(downloads).toEqual([expect.stringMatching(/^Folven-Canvas-diagnostics-.*\.json$/)]);
    vi.runOnlyPendingTimers();
    expect(revoke).toHaveBeenCalledWith('blob:diag');
  });
});
