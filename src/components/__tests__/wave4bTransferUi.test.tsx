// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { PdfWorkspace } from '../../pdf/PdfWorkspace';
import { runtimeAdapter } from '../../runtime/adapter';
import { flushLibrary, newDocument } from '../../store/library';
import { useTransferStore, type TransferItem } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import { useCloudAccessNotice } from '../../sync/cloudAccessNotice';
import { createSyncOperation, SyncHttpError, type SyncProgress } from '../../sync/syncClient';
import * as workspaceSync from '../../sync/workspaceSync';
import { LibraryView } from '../LibraryView';
import { SettingsModal } from '../SettingsModal';
import { TopBar } from '../TopBar';
import { TransferStatusPill } from '../TransferStatusPill';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../pdf/pdfLoader', () => ({
  loadPdf: () => ({ promise: Promise.reject(new Error('Invalid PDF structure')), destroy: async () => undefined }),
}));

const noop = () => undefined;
const mb = 1024 ** 2;

function transfer(id: string, patch: Partial<TransferItem> = {}): TransferItem {
  return {
    id, name: `${id}.pdf`, direction: 'upload', channel: 'edge', status: 'active',
    loadedBytes: 12_373_196, totalBytes: 29_464_985, speedBps: 2 * mb,
    startedAt: 1, updatedAt: 2, ...patch,
  };
}

function setTransfers(...items: TransferItem[]) {
  useTransferStore.setState({ items: Object.fromEntries(items.map((item) => [item.id, item])) });
}

describe('Wave 4B transfer UI', () => {
  let mount: HTMLDivElement;
  let root: Root;

  const pill = () => mount.querySelector<HTMLButtonElement>('[data-transfer-pill]')!;
  const queue = () => document.querySelector<HTMLElement>('[data-transfer-popover]');

  function button(label: string, scope: ParentNode = mount) {
    const match = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) =>
      (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label);
    expect(match, `button ${label}`).toBeDefined();
    return match!;
  }

  async function render(children: ReactNode) {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>{children}</CanvasInteractionProvider>));
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    useInkStore.setState(useInkStore.getInitialState(), true);
    useTransferStore.getState().resetTransferStore();
    useCloudAccessNotice.getState().dismiss();
    await inkDb.open();
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    vi.useRealTimers();
    // 托盘同步触发的 runSync 是 fire-and-forget，全量并行跑时会晚于 unmount 才落库；
    // 先给它几拍收敛，避免 inkDb.delete() 之后冒出 DatabaseClosedError 的 unhandled rejection。
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows upload progress and opens a queue with channel badges, speeds and progress bars', async () => {
    const upload = transfer('lecture');
    setTransfers(upload);
    await render(<TransferStatusPill />);
    expect(pill().getAttribute('data-transfer-state')).toBe('active');
    expect(pill().textContent).toContain('42%');
    expect(pill().textContent).toContain('11.8 MB / 28.1 MB');

    await act(() => pill().click());
    await act(() => setTransfers(upload,
      transfer('reference', { channel: 'direct', direction: 'download', speedBps: mb, updatedAt: 3 }),
      transfer('notes', { channel: 'range', direction: 'download', backgroundCache: true, speedBps: 512 * 1024, updatedAt: 4 }),
    ));
    const popover = queue()!;
    expect(popover.textContent).toContain('3 项进行中');
    expect([...popover.querySelectorAll('[data-transfer-channel]')].map((row) => row.getAttribute('data-transfer-channel')))
      .toEqual(['range', 'direct', 'edge']);
    for (const label of ['云端加速', '云端下载', '正在从云端下载 PDF…', '2 MB/s', '1 MB/s', '512 KB/s']) {
      expect(popover.textContent).toContain(label);
    }
    const bars = [...popover.querySelectorAll('[role="progressbar"]')];
    expect(bars).toHaveLength(3);
    expect(bars.map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['42', '42', '42']);
    await act(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(queue()).toBeNull();
    await act(() => pill().click());
    await act(() => pill().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(queue()).toBeNull();
  });

  it('labels direct uploads and downloads directionally and translates fetch failures', async () => {
    setTransfers(
      transfer('upload', { channel: 'direct', direction: 'upload' }),
      transfer('download', { channel: 'direct', direction: 'download', status: 'error', error: 'TypeError: Failed to fetch' }),
    );
    await render(<TransferStatusPill />);
    await act(() => pill().click());
    const rows = [...queue()!.querySelectorAll<HTMLElement>('[data-transfer-row-status]')];
    expect(rows.map((row) => row.querySelector('.transfer-queue-channel')?.textContent)).toContain('云端上传');
    expect(rows.map((row) => row.querySelector('.transfer-queue-channel')?.textContent)).toContain('云端下载');
    expect(queue()!.textContent).toContain('网络连接中断，请检查网络后重试');
    expect(queue()!.textContent).not.toContain('Failed to fetch');
  });

  it('sanitizes 503 HTML maintenance pages and captive-portal errors in the transfer queue', async () => {
    setTransfers(
      transfer('maintenance', {
        status: 'error',
        error: '503 Service Unavailable <!doctype html><html><body>nginx maintenance</body></html>',
      }),
      transfer('portal', {
        status: 'error',
        error: 'captive_portal: redirect mode is set to error',
      }),
    );
    await render(<TransferStatusPill />);
    await act(() => pill().click());
    const text = queue()!.textContent ?? '';
    expect(text).toContain('服务器短暂维护中，笔记已安全留在本地，稍后将自动重试');
    expect(text).toContain('当前网络需要网页认证（如校园网或酒店 Wi-Fi），笔记已安全留在本地');
    expect(text).not.toMatch(/<!doctype|<html|<body|nginx|captive_portal/i);
  });

  it('prioritizes uploads and distinguishes background cache from direct downloads', async () => {
    const range = transfer('cache', { channel: 'range', direction: 'download', backgroundCache: true });
    setTransfers(transfer('upload'), range);
    await render(<TransferStatusPill />);
    expect(pill().getAttribute('data-transfer-tone')).toBe('upload');
    await act(() => setTransfers(range));
    expect(pill().textContent).toContain('缓存中');
    await act(() => setTransfers(range, transfer('download', { channel: 'direct', direction: 'download' })));
    expect(pill().textContent).toContain('11.8 MB / 28.1 MB');
  });

  it('keeps failed rows retryable when clearing completed transfers', async () => {
    const retry = vi.fn();
    setTransfers(transfer('failed', { status: 'error', error: '网络已断开', retry }), transfer('finished', { status: 'done' }));
    await render(<TransferStatusPill />);
    expect(pill().getAttribute('data-transfer-state')).toBe('error');
    expect(pill().textContent).toContain('传输失败');
    await act(() => pill().click());
    expect(queue()?.textContent).toContain('网络已断开');
    await act(() => button('清除已完成', queue()!).click());
    expect(queue()?.textContent).not.toContain('finished.pdf');
    await act(() => button('重试', queue()!).click());
    expect(retry).toHaveBeenCalledOnce();
  });

  it('offers only local retention for a terminal size error without replacing healthy sync feedback', async () => {
    const retry = vi.fn();
    const makeLocalOnly = vi.fn(() => useTransferStore.getState().removeTransfer('oversized'));
    const name = `${'long-video-name'.repeat(30)}.mp4`;
    setTransfers(transfer('oversized', {
      name, status: 'error', terminal: true, errorCode: 'FILE_TOO_LARGE',
      error: '超过单文件 500 MB 上限', retry, makeLocalOnly,
    }), transfer('finished', { status: 'done' }));
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } });
    await render(<TransferStatusPill syncStatus="云端已最新" />);
    await act(() => pill().click());

    const popover = queue()!;
    const row = popover.querySelector<HTMLElement>('[data-transfer-row-status="error"]')!;
    const heading = row.querySelector('.transfer-queue-row-heading');
    expect(heading?.querySelector('.transfer-queue-filename')?.getAttribute('title')).toBe(name);
    expect(heading?.querySelector('.transfer-queue-channel')?.textContent).toBe('云端加速');
    const error = row.querySelector<HTMLElement>('[data-transfer-error-code="FILE_TOO_LARGE"]')!;
    expect(error.querySelector('.transfer-queue-error-message')?.textContent).toBe('超过单文件 500 MB 上限');
    expect(popover.querySelector('.transfer-queue-details')?.textContent).toContain('云端已最新');
    expect([...row.querySelectorAll('button')].map((action) => action.textContent)).toEqual(['改为仅本地']);
    await act(() => button('改为仅本地', row).click());
    expect(makeLocalOnly).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(popover.querySelector('[data-transfer-row-status="error"]')).toBeNull();
    expect(popover.querySelector('[data-transfer-row-status="done"]')).toBeTruthy();
  });

  it('offers explicit retry alongside local retention for a terminal quota error', async () => {
    const retry = vi.fn();
    const makeLocalOnly = vi.fn();
    setTransfers(transfer('quota', {
      status: 'error', terminal: true, errorCode: 'QUOTA_EXCEEDED', error: '云空间已满', retry, makeLocalOnly,
    }));
    await render(<TransferStatusPill />);
    await act(() => pill().click());
    const error = queue()!.querySelector<HTMLElement>('[data-transfer-error-code="QUOTA_EXCEEDED"]')!;
    expect(error.textContent).toContain('云空间已满');
    expect(button('改为仅本地', error).disabled).toBe(false);
    await act(() => button('重试', error).click());
    expect(retry).toHaveBeenCalledOnce();
    expect(makeLocalOnly).not.toHaveBeenCalled();
  });

  it('shows a receipt for 2.5 seconds, then returns to the idle cloud indicator', async () => {
    vi.useFakeTimers();
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } });
    await render(<TransferStatusPill />);
    expect(pill().title).toBe('尚未同步');
    await act(() => useTransferStore.getState().markSynced());
    expect(pill().getAttribute('data-transfer-state')).toBe('synced');
    expect(pill().textContent).toContain('已同步');
    await act(() => { vi.advanceTimersByTime(2499); });
    expect(pill().getAttribute('data-transfer-state')).toBe('synced');
    await act(() => { vi.advanceTimersByTime(101); });
    expect(useTransferStore.getState().justSyncedUntil).toBeNull();
    expect(pill().getAttribute('data-transfer-state')).toBe('idle');
    expect(pill().title).toContain('云端已最新 · 上次同步');
    expect(pill().querySelector('svg.lucide-cloud')).toBeTruthy();
  });

  it('replaces sync and download receipts while the focused PDF cannot open and restores them on a healthy tab', async () => {
    const broken = newDocument('pdf', '损坏文件', 'broken');
    const healthy = newDocument('pdf', '正常文件', 'healthy');
    const source = { id: broken.id, name: broken.title, bytes: new Uint8Array([1, 2, 3]) };
    useInkStore.setState({ documents: [broken, healthy], workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } });
    setTransfers(transfer('broken', { documentId: broken.id, direction: 'download', status: 'done' }));
    useTransferStore.getState().markSynced();
    const showReader = (reader: typeof broken) => render(<>
      <TopBar document={reader} activeReader={reader} zoom={1} historyTarget={`pdf-page:${reader.id}:1`} onZoomChange={noop}
        onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop} onAbout={noop}
        onExport={noop} onCommand={noop} onScratchpad={noop} syncStatus="已同步"
        syncProgress={{ stage: 'done', stageLabel: '已完成', retries: 0, conflictBlocked: false, aborted: false }} />
      <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop}
        embeddedInMultiPane isFocusedPane={reader === broken} />
    </>);

    await showReader(broken);
    expect(mount.querySelector('.pdf-empty [role="alert"]')?.textContent).toContain('无法打开 PDF');
    expect(pill().getAttribute('data-transfer-state')).toBe('error');
    expect(pill().textContent).toContain('PDF 无法打开');
    expect(pill().title).toContain('重新选择文件');
    expect(pill().textContent).not.toMatch(/已同步|云端已最新|已完成/);
    await act(() => pill().click());
    expect(queue()?.textContent).toContain('重新选择文件');
    expect(queue()?.textContent).not.toMatch(/已同步|云端已最新|100%/);
    const row = queue()?.querySelector('[data-transfer-row-status="error"]');
    expect(row?.textContent).toContain('PDF 无法打开');
    expect(row?.textContent).not.toContain('已完成');

    await act(() => useTransferStore.getState().clearJustSynced());
    expect(pill().getAttribute('data-transfer-state')).toBe('error');
    await showReader(healthy);
    expect(pill().getAttribute('data-transfer-state')).toBe('idle');
    expect(pill().title).toContain('云端已最新');
    expect(queue()?.textContent).not.toContain('PDF 无法打开');
    await showReader(broken);
    expect(pill().getAttribute('data-transfer-state')).toBe('error');
    await render(null);
    expect(useTransferStore.getState().pdfOpenError).toBeNull();
  });

  it('prioritizes changes made since the last sync over the transient success indicator', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } });
    useTransferStore.getState().markSynced();
    await render(<TransferStatusPill syncStatus="2 条更改待上传" />);
    expect(pill().title).toBe('2 条更改待上传');
    expect(pill().textContent).not.toContain('已同步');
  });

  it('shows metadata sync and exposes the manual sync action with an empty queue', async () => {
    const onSync = vi.fn();
    await render(<TransferStatusPill onSync={onSync} />);
    expect(pill()).toBeNull();
    await act(() => useInkStore.setState({
      documents: [{ ...newDocument('board', '笔记'), syncState: 'syncing' }],
      workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true },
    }));
    expect(pill().getAttribute('data-transfer-state')).toBe('syncing');
    await act(() => pill().click());
    expect(queue()?.textContent).toContain('同步中');
    expect(queue()?.textContent).toContain('尚未同步');
    expect(queue()?.textContent).not.toContain('在线节点');
    await act(() => button('立即同步', queue()!).click());
    expect(onSync).toHaveBeenCalledOnce();
  });

  it('shows queued feedback when manual sync is requested during an active sync', async () => {
    const onSync = vi.fn(() => new Promise<void>(() => undefined));
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    await render(<TransferStatusPill onSync={onSync} syncStatus="正在同步 · 推送" />);
    await act(() => pill().click());
    await act(() => button('立即同步', queue()!).click());
    expect(onSync).toHaveBeenCalledOnce();
    expect(queue()?.textContent).toContain('已排队，当前完成后立即同步');
    expect(queue()?.querySelector('.transfer-manual-feedback-queued .transfer-sync-spin')).toBeTruthy();
  });

  it('pauses the isolated sync ring while the window is unfocused or hidden', async () => {
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    await render(<TransferStatusPill syncStatus="正在同步 · 推送" />);

    const layer = pill().nextElementSibling;
    const ring = layer?.querySelector<SVGSVGElement>('.transfer-pill-ring');
    expect(layer?.classList.contains('transfer-pill-ring-layer')).toBe(true);
    expect(pill().querySelector('.transfer-pill-ring')).toBeNull();
    expect(pill().querySelector('.lg-refract-backdrop')).not.toBeNull();
    expect(ring?.style.animationPlayState).toBe('paused');
    await act(() => window.dispatchEvent(new Event('focus')));
    expect(ring?.style.animationPlayState).toBe('running');
    await act(() => window.dispatchEvent(new Event('blur')));
    expect(ring?.style.animationPlayState).toBe('paused');

    visibility = 'hidden';
    await act(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
    expect(ring?.style.animationPlayState).toBe('paused');
    visibility = 'visible';
    await act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(ring?.style.animationPlayState).toBe('running');
  });

  it('keeps the accessible name and progress announcement stable as elapsed time updates', async () => {
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    const stage = {
      stage: 'pull', stageLabel: '拉取', page: 1, pageOps: 3, retries: 0, conflictBlocked: false, aborted: false,
    } as const;
    await render(<TransferStatusPill syncProgress={{ ...stage, elapsedSeconds: 1 }} />);
    await act(() => pill().click());
    const announcement = queue()?.querySelector('.transfer-queue-sync-progress [role="status"]');
    const name = pill().getAttribute('aria-label');
    expect(announcement?.textContent).toContain('第 1 页 · 3 条');
    const announcementText = announcement?.textContent;

    await render(<TransferStatusPill syncProgress={{ ...stage, elapsedSeconds: 2 }} />);
    expect(pill().getAttribute('aria-label')).toBe(name);
    expect(announcement?.textContent).toBe(announcementText);
    expect(queue()?.textContent).toContain('已耗时 2 秒');
  });

  it.each([
    [{ repairedBlobs: 0 }, '已同步 · 云端已是最新'],
    [{ repairedBlobs: 3 }, '已同步 · 补传 3 个文件'],
  ])('shows the completed manual sync result %s and clears it after four seconds', async (result, expected) => {
    vi.useFakeTimers();
    let finish!: (value: typeof result) => void;
    const onSync = vi.fn(() => new Promise<typeof result>((resolve) => { finish = resolve; }));
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    await render(<TransferStatusPill onSync={onSync} syncStatus="上次同步" />);
    await act(() => pill().click());
    await act(() => button('立即同步', queue()!).click());
    expect(queue()?.textContent).toContain('正在检查云端同步…');
    expect(queue()?.querySelector('.transfer-manual-feedback-checking .transfer-sync-spin')).toBeTruthy();
    await act(async () => { finish(result); await Promise.resolve(); });
    expect(queue()?.textContent).toContain(expected);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(queue()?.textContent).not.toContain(expected);
  });

  it('shows returned sync errors as inline alerts', async () => {
    const onSync = vi.fn().mockResolvedValue('服务器连接失败');
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    await render(<TransferStatusPill onSync={onSync} syncStatus="上次同步" />);
    await act(() => pill().click());
    await act(() => button('立即同步', queue()!).click());
    await act(async () => { await Promise.resolve(); });
    expect(queue()?.querySelector('[role="alert"]')?.textContent).toContain('服务器连接失败');
    expect(queue()?.querySelector('.transfer-manual-feedback-error')).toBeTruthy();
  });

  it('completes standalone prop driven feedback when syncStatus leaves the in-flight state', async () => {
    const onSync = vi.fn();
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    await render(<TransferStatusPill onSync={onSync} syncStatus="正在同步 · 推送" />);
    await act(() => pill().click());
    await act(() => button('立即同步', queue()!).click());
    expect(queue()?.textContent).toContain('已排队，当前完成后立即同步');
    await render(<TransferStatusPill onSync={onSync} syncStatus="上次同步" syncProgress={{
      stage: 'done', stageLabel: '完成', retries: 0, conflictBlocked: false, aborted: false,
    }} />);
    expect(queue()?.textContent).toContain('已同步 · 云端已是最新');
  });

  it('shows sync stage progress and structured failure details in the status popover', async () => {
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    await render(<TransferStatusPill syncStatus="正在同步 · 推送 3/12 批 · 214/880 条 · 已耗时 42 秒"
      syncDiagnostic={['stage: push', 'code: http_409', 'requestId: req-123', 'opId 摘要: 01234567…']} />);
    expect(pill().textContent).toContain('推送 3/12 批');
    await act(() => pill().click());
    expect(queue()?.textContent).toContain('推送 3/12 批');
    await render(<TransferStatusPill syncStatus="同步失败 · 409 冲突 · 重试次数 1"
      syncDiagnostic={['stage: push', 'code: http_409', 'requestId: req-123', 'opId 摘要: 01234567…']} />);
    await act(() => button('查看详情', queue()!).click());
    expect(queue()?.textContent).toContain('requestId: req-123');
    expect(queue()?.textContent).toContain('opId 摘要: 01234567…');
  });

  it('shows structured sync progress, failure and retry controls', async () => {
    const onSync = vi.fn();
    const onCancelSync = vi.fn();
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncEnabled: true } }));
    const batch = { batchIndex: 3, batchCount: 12, opsProcessed: 214, opsTotal: 880 };
    await render(<TransferStatusPill onCancelSync={onCancelSync} syncProgress={{
      stage: 'push', stageLabel: '推送', ...batch, retries: 1, conflictBlocked: false, aborted: false,
    }} />);
    await act(() => pill().click());
    expect(queue()?.textContent).toContain('推送 · 批次 3/12 · 条 214/880');
    expect(pill().title).toContain('推送 · 批次 3/12 · 条 214/880');
    await act(() => button('取消同步', queue()!).click());
    expect(onCancelSync).toHaveBeenCalledOnce();

    await render(<TransferStatusPill onSync={onSync} syncProgress={{
      stage: 'failed', stageLabel: '失败', ...batch, reason: '同步请求停滞', retries: 2, conflictBlocked: true, aborted: false,
    }} />);
    for (const details of [queue()?.textContent, pill().title]) {
      expect(details).toContain('同步请求停滞');
      expect(details).toContain('重试次数 2');
      expect(details).toContain('409 冲突 · 已阻断推送');
    }
    await act(() => button('重试', queue()!).click());
    expect(onSync).toHaveBeenCalledOnce();
  });

  it('protects against unloading during an upload and releases the guard when it completes', async () => {
    const beforeUnload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await act(() => root.render(<App />));
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });
    expect(beforeUnload()).toBe(false);
    await act(() => setTransfers(transfer('download', { direction: 'download' }), transfer('upload')));
    expect(beforeUnload()).toBe(true);
    await act(() => useTransferStore.getState().completeTransfer('upload'));
    expect(beforeUnload()).toBe(false);
  });

  it('shows progress for a child resource on the parent workspace card in grid and list views', async () => {
    const workspace = newDocument('board', '热学工作区', 'thermodynamics');
    const child = { ...newDocument('pdf', '热学讲义', 'lecture'), parentWorkspaceId: workspace.id };
    const unrelated = newDocument('board', '独立画板', 'unrelated');
    useInkStore.setState({ documents: [workspace, child, unrelated] });
    setTransfers(transfer('lecture', { documentId: child.id }));
    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop} />);

    const progress = () => mount.querySelector(`[data-card-upload-progress="${workspace.id}"]`);
    expect(mount.querySelector('header [data-transfer-pill]')).toBeTruthy();
    expect(mount.querySelectorAll('[data-card-upload-progress]')).toHaveLength(1);
    expect(progress()?.textContent).toContain('上传中');
    expect(progress()?.textContent).toContain('42%');
    expect(progress()?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('42');
    await act(() => button('列表视图').click());
    expect(progress()?.textContent).toContain('42%');
    await act(() => useTransferStore.getState().completeTransfer('lecture'));
    expect(progress()).toBeNull();
  });

  it('persists the desktop tray switch', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(runtimeAdapter, 'platform');
    Object.defineProperty(runtimeAdapter, 'platform', { configurable: true, value: 'tauri' });
    const setMinimizeToTray = vi.spyOn(runtimeAdapter, 'setMinimizeToTray');
    try {
      await render(<SettingsModal onClose={noop} />);
      await act(() => button('桌面行为').click());
      expect(mount.textContent).not.toContain('在线同账号设备');

      const labeledSwitch = (name: string) => [...mount.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
        .find((input) => [...input.labels ?? []].some((label) => label.textContent?.trim().startsWith(name)))!;
      const tray = labeledSwitch('关闭窗口时最小化到系统托盘');
      expect(tray.checked).toBe(true);
      await act(() => tray.click());
      expect(useInkStore.getState().workspaceSettings).toMatchObject({ minimizeToTray: false });
      expect(setMinimizeToTray).toHaveBeenCalledWith(false);
    } finally {
      if (originalPlatform) Object.defineProperty(runtimeAdapter, 'platform', originalPlatform);
      else delete (runtimeAdapter as { platform?: string }).platform;
    }
  });

  it('omits the duplicate paper settings trigger from the board top bar', async () => {
    const board = newDocument('board', '画板', 'board');
    await render(<TopBar document={board} zoom={1} historyTarget={`board:${board.id}`} onZoomChange={noop}
      onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop} onAbout={noop}
      onExport={noop} onCommand={noop} onScratchpad={noop} />);
    expect(mount.querySelectorAll('button[aria-label="纸张背景"], button[title="纸张背景"]')).toHaveLength(0);
    expect([...mount.querySelectorAll('button')].filter((element) => element.textContent?.trim() === '纸张')).toHaveLength(0);
  });

  it('restores the last sync timestamp without flashing a receipt on app startup', async () => {
    const lastSyncedAt = new Date('2026-05-01T12:00:00Z').valueOf();
    await inkDb.kv.put({ key: 'lastSyncStatus', value: lastSyncedAt });
    await act(() => root.render(<App />));
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });
    expect(useTransferStore.getState()).toMatchObject({ lastSyncedAt, justSyncedUntil: null });
  });

  it('does not schedule automatic backoff when all queued operations are conflicted and re-keys opid_payload_mismatch on manual retry', async () => {
    const op = createSyncOperation('strokes', 'book', 'stroke', { id: 'stroke', targetId: 'pdf-page:book:2' }, 100);
    const otherOp = createSyncOperation('strokes', 'book', 'stroke-other', { id: 'stroke-other', targetId: 'pdf-page:book:2' }, 101);
    const lastConflict = { code: 'opid_payload_mismatch', opId: op.opId, at: Date.now() };
    const otherConflict = { code: 'conflict', opId: otherOp.opId, at: Date.now() };
    await inkDb.syncOps.bulkPut([{ ...op, lastConflict }, { ...otherOp, lastConflict: otherConflict }]);
    const syncWorkspace = vi.spyOn(workspaceSync, 'syncWorkspace').mockImplementation(async () => {
      const queued = await inkDb.syncOps.toArray();
      const unblocked = queued.filter((item) => !item.lastConflict);
      if (!unblocked.length) return { cursor: 0, changed: false };
      // Manual retry re-keys opid_payload_mismatch with a new opId and clears non-mismatch conflicts in place.
      expect(await inkDb.syncOps.get(op.opId)).toBeUndefined();
      const rekeyed = unblocked.find((item) => item.entityId === op.entityId);
      const inPlace = unblocked.find((item) => item.entityId === otherOp.entityId);
      expect(rekeyed?.opId).not.toBe(op.opId);
      expect(rekeyed?.timestamp).toBeGreaterThan(op.timestamp);
      expect(rekeyed).toMatchObject({ action: op.action, value: op.value, documentId: op.documentId, collection: op.collection, entityId: op.entityId });
      expect(inPlace).toEqual(otherOp);
      await inkDb.syncOps.bulkDelete(unblocked.map(({ opId }) => opId));
      return { cursor: 1, changed: true };
    });
    await act(() => root.render(<App />));
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });

    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const conflicts = vi.spyOn(inkDb.syncOps, 'filter');
    await act(() => useInkStore.getState().setWorkspaceSettings({ serverUrl: '/sync', syncEnabled: true }));
    await act(async () => {
      await vi.waitFor(() => expect(conflicts).toHaveBeenCalledTimes(3));
      const retryCheck = conflicts.mock.results[2].value;
      expect(await retryCheck.count()).toBe(2);
    });
    expect(syncWorkspace).toHaveBeenCalledOnce();
    expect(timeout.mock.calls.some(([, delay]) => delay === 20_000)).toBe(false);

    await act(() => pill().click());
    expect(queue()?.textContent).toContain('409 冲突 · 已阻断推送');
    await act(async () => {
      button('重试', queue()!).click();
      await vi.waitFor(() => expect(useTransferStore.getState().lastSyncedAt).not.toBeNull());
    });
    expect(syncWorkspace).toHaveBeenCalledTimes(2);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('handles tray sync and removes the tray listener on unmount', async () => {
    const syncWorkspace = vi.spyOn(workspaceSync, 'syncWorkspace').mockResolvedValue({ cursor: 0, changed: false });
    const unlisten = vi.fn();
    let traySync: (() => void) | undefined;
    vi.spyOn(runtimeAdapter, 'onTraySync').mockImplementation(async (handler) => { traySync = handler; return unlisten; });

    await act(() => root.render(<App />));
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });
    const serverUrl = '/sync';
    await act(async () => {
      useInkStore.getState().setWorkspaceSettings({ serverUrl, syncEnabled: true });
      traySync!();
      await vi.waitFor(() => expect(useTransferStore.getState().lastSyncedAt).not.toBeNull());
    });
    expect(useTransferStore.getState().justSyncedUntil).toBeGreaterThan(Date.now());
    expect(syncWorkspace).toHaveBeenCalled();

    await act(() => root.render(null));
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'pending local operations' },
    { name: 'remote pull', event: { stage: 'pull', pageOps: 1 } },
    { name: 'remote apply', event: { stage: 'apply', pageOps: 1 } },
    { name: 'push', event: { stage: 'push', opsTotal: 1 } },
    { name: 'workspace download', event: { stage: 'workspace' } },
  ] satisfies { name: string; event?: SyncProgress }[])('shows automatic sync during $name', async ({ event }) => {
    let finish!: () => void;
    const suspended = new Promise<void>((resolve) => { finish = resolve; });
    const operation = event ? undefined : createSyncOperation('strokes', 'book', 'stroke', { id: 'stroke' }, 100);
    if (operation) await inkDb.syncOps.put(operation);
    let report: ((progress: SyncProgress) => void) | undefined;
    const syncWorkspace = vi.spyOn(workspaceSync, 'syncWorkspace').mockImplementation(async (_config, _refresh, options) => {
      report = options?.onProgress;
      await suspended;
      if (operation) await inkDb.syncOps.delete(operation.opId);
      return { cursor: 0, changed: false };
    });
    const interval = vi.spyOn(window, 'setInterval');
    await render(<App />);
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });
    await act(() => useInkStore.getState().setWorkspaceSettings({ serverUrl: '/sync', syncEnabled: true }));
    try {
      await act(async () => { await vi.waitFor(() => expect(syncWorkspace).toHaveBeenCalledOnce()); });
      if (event) {
        expect(pill().dataset.transferState).toBe('idle');
        expect(interval.mock.calls.some(([, delay]) => delay === 1000)).toBe(false);
        await act(() => report?.(event));
      }
      expect(pill().dataset.transferState).toBe('syncing');
      expect(interval.mock.calls.some(([, delay]) => delay === 1000)).toBe(true);
    } finally {
      await act(async () => {
        finish();
        await vi.waitFor(() => expect(useTransferStore.getState().lastSyncedAt).not.toBeNull());
      });
    }
  });

  it('acknowledges automatic changes reported only in the final result', async () => {
    vi.spyOn(workspaceSync, 'syncWorkspace').mockResolvedValue({ cursor: 1, changed: true });
    const markSynced = vi.spyOn(useTransferStore.getState(), 'markSynced');
    const interval = vi.spyOn(window, 'setInterval');
    await render(<App />);
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });
    await act(() => useInkStore.getState().setWorkspaceSettings({ serverUrl: '/sync', syncEnabled: true }));
    await act(async () => { await vi.waitFor(() => expect(markSynced).toHaveBeenCalledWith(expect.any(Number), true)); });
    expect(interval.mock.calls.some(([, delay]) => delay === 1000)).toBe(true);
    expect(pill().dataset.transferState).toBe('synced');
  });

  it('surfaces a cloud access failure from a silent poll without starting the sync clock', async () => {
    vi.spyOn(workspaceSync, 'syncWorkspace').mockRejectedValue(new SyncHttpError(402, '订阅受限'));
    const interval = vi.spyOn(window, 'setInterval');
    await render(<App />);
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });
    await act(() => useInkStore.getState().setWorkspaceSettings({ serverUrl: '/sync', syncEnabled: true }));
    await act(async () => {
      await vi.waitFor(() => expect(useCloudAccessNotice.getState().notice).toMatchObject({ status: 402 }));
    });
    expect(pill().dataset.transferState).toBe('error');
    expect(interval.mock.calls.some(([, delay]) => delay === 1000)).toBe(false);
  });

  it('forces blob reconciliation for manual sync and resync even when background sync is running', async () => {
    let releaseBackground!: () => void;
    const background = new Promise<void>((resolve) => { releaseBackground = resolve; });
    let releaseManual!: () => void;
    const manual = new Promise<void>((resolve) => { releaseManual = resolve; });
    const result = { cursor: 0, changed: false };
    const syncWorkspace = vi.spyOn(workspaceSync, 'syncWorkspace').mockResolvedValue(result)
      .mockImplementationOnce(async (_config, _refresh, options) => {
        options?.onProgress?.({ stage: 'flush' });
        options?.onProgress?.({ stage: 'pull', pageOps: 0 });
        options?.onProgress?.({ stage: 'apply', pageOps: 0 });
        options?.onProgress?.({ stage: 'push', opsTotal: 0 });
        options?.onProgress?.({ stage: 'snapshot' });
        await background;
        return result;
      })
      .mockImplementationOnce(async () => { await manual; return result; });
    const markSynced = vi.spyOn(useTransferStore.getState(), 'markSynced');
    const interval = vi.spyOn(window, 'setInterval');

    await act(() => root.render(<App />));
    await act(async () => { await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true)); });
    await act(() => useInkStore.getState().setWorkspaceSettings({ serverUrl: '/sync', syncEnabled: true }));
    try {
      await act(async () => { await vi.waitFor(() => expect(syncWorkspace).toHaveBeenCalledOnce()); });
      expect(syncWorkspace.mock.calls[0][2]).toMatchObject({ forceBlobReconcile: false });
      expect(pill().dataset.transferState).toBe('idle');
      expect(pill().parentElement?.querySelector('.transfer-pill-ring')).toBeNull();
      expect(interval.mock.calls.some(([, delay]) => delay === 1000)).toBe(false);

      await act(() => pill().click());
      await act(() => button('立即同步', queue()!).click());
      expect(syncWorkspace).toHaveBeenCalledOnce();
    } finally {
      releaseBackground();
    }
    try {
      await act(async () => { await vi.waitFor(() => expect(syncWorkspace).toHaveBeenCalledTimes(2)); });
      expect(markSynced).toHaveBeenCalledExactlyOnceWith(expect.any(Number), false);
      expect(useTransferStore.getState().justSyncedUntil).toBeNull();
      expect(pill().dataset.transferState).toBe('syncing');
      expect(interval.mock.calls.some(([, delay]) => delay === 1000)).toBe(true);
    } finally {
      releaseManual();
    }
    await act(async () => { await vi.waitFor(() => expect(markSynced).toHaveBeenCalledTimes(2)); });
    expect(syncWorkspace.mock.calls[1][2]).toMatchObject({ forceBlobReconcile: true });

    await act(async () => {
      button('重同步', queue()!).click();
      await vi.waitFor(() => expect(markSynced).toHaveBeenCalledTimes(3));
    });
    expect(syncWorkspace.mock.calls[2][2]).toMatchObject({ forceBlobReconcile: true });
  });
});
