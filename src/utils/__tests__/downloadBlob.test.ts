// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { TauriRuntimeAdapter, type RuntimeAdapter } from '../../runtime/adapter';
import {
  BLOB_REVOKE_DELAY_MS,
  downloadBlob,
  sanitizeDownloadFilename,
} from '../downloadBlob';

vi.mock('@tauri-apps/api/core', () => ({
  Channel: vi.fn(),
  invoke: vi.fn(),
}));

function makeAdapter(saveExportFile: RuntimeAdapter['saveExportFile']): RuntimeAdapter {
  return {
    platform: 'web',
    pdfEngine: 'pdfjs',
    storageEngine: 'indexeddb',
    getRuntimeInfo: vi.fn(async () => ({
      platform: 'web',
      version: '0.9.3',
      capabilities: { pdfium: false, sqlite: false },
    })),
    pickPdfFile: vi.fn(async () => null),
    saveExportFile,
    setMinimizeToTray: vi.fn(async () => undefined),
    onTraySync: vi.fn(async () => () => undefined),
  };
}

describe('downloadBlob', () => {
  const originalCanShare = Object.getOwnPropertyDescriptor(navigator, 'canShare');
  const originalShare = Object.getOwnPropertyDescriptor(navigator, 'share');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalCanShare) Object.defineProperty(navigator, 'canShare', originalCanShare);
    else Reflect.deleteProperty(navigator, 'canShare');
    if (originalShare) Object.defineProperty(navigator, 'share', originalShare);
    else Reflect.deleteProperty(navigator, 'share');
    document.body.innerHTML = '';
  });

  it('sanitizes path separators, traversal sequences, control characters, and empty names', () => {
    expect(sanitizeDownloadFilename('../../secret/notes:2026\u0000\r\n.pdf')).toBe('_._secret_notes_2026.pdf');
    expect(sanitizeDownloadFilename('   ...   ')).toBe('download');
    expect(sanitizeDownloadFilename('素幅 (2).zip')).toBe('素幅 (2).zip');
    expect(sanitizeDownloadFilename(`${'a'.repeat(220)}.json`)).toHaveLength(180);
    expect(sanitizeDownloadFilename(`${'a'.repeat(220)}.json`).endsWith('.json')).toBe(true);
  });

  it('attaches anchor to document.body, clicks it, removes on next tick, and revokes blob URL after 60,000 ms', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-url');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const events: string[] = [];

    const appendSpy = vi.spyOn(document.body, 'appendChild');
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      events.push(`click:connected=${this.isConnected}:download=${this.download}`);
    });

    const blob = new Blob(['{"ok":true}'], { type: 'application/json' });
    const result = await downloadBlob(blob, 'folder/diag.json', {
      mimeType: 'application/json',
      isMobileWeb: false,
      adapter: makeAdapter(async () => ({ status: 'unsupported' })),
    });

    expect(result).toEqual({ method: 'anchor', filename: 'folder_diag.json' });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['click:connected=true:download=folder_diag.json']);

    // Anchor is still attached until the next tick, and URL is not revoked early.
    expect(document.body.querySelector('a')).not.toBeNull();
    vi.advanceTimersByTime(0);
    expect(document.body.querySelector('a')).toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(BLOB_REVOKE_DELAY_MS - 1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-url');
  });

  it('dispatches native Android bridge first before navigator.share and anchor fallback', async () => {
    const saveExportFile = vi.fn(async () => ({ status: 'saved' as const, path: '/cache/exports/doc.pdf' }));
    const canShare = vi.fn(() => true);
    const share = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare });
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unused');

    const blob = new Blob(['%PDF-1.7'], { type: 'application/pdf' });
    const result = await downloadBlob(blob, 'doc.pdf', {
      isMobileWeb: true,
      adapter: makeAdapter(saveExportFile),
    });

    expect(result).toEqual({ method: 'native', filename: 'doc.pdf' });
    expect(saveExportFile).toHaveBeenCalledTimes(1);
    expect(canShare).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('dispatches navigator.share({ files }) second on mobile web when native bridge is unsupported', async () => {
    const order: string[] = [];
    const saveExportFile = vi.fn(async () => {
      order.push('native');
      return { status: 'unsupported' as const };
    });
    const canShare = vi.fn((data?: ShareData) => {
      order.push(`canShare:${data?.files?.[0]?.name}`);
      return true;
    });
    const share = vi.fn(async (data?: ShareData) => {
      order.push(`share:${data?.files?.[0]?.type}`);
    });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare });
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unused');

    const blob = new Blob(['hello'], { type: 'application/pdf' });
    const result = await downloadBlob(blob, 'note.pdf', {
      isMobileWeb: true,
      adapter: makeAdapter(saveExportFile),
    });

    expect(result).toEqual({ method: 'share', filename: 'note.pdf' });
    expect(order).toEqual(['native', 'canShare:note.pdf', 'share:application/pdf']);
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('treats user cancellation of native share sheet as a non-error without falling back to anchor', async () => {
    const abortError = new DOMException('Share cancelled', 'AbortError');
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: vi.fn(() => true) });
    Object.defineProperty(navigator, 'share', { configurable: true, value: vi.fn(async () => { throw abortError; }) });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unused');

    const result = await downloadBlob(new Blob(['{}'], { type: 'application/json' }), 'draft.json', {
      isMobileWeb: true,
      adapter: makeAdapter(async () => ({ status: 'unsupported' })),
    });

    expect(result).toEqual({ method: 'share', filename: 'draft.json', cancelled: true });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('treats native bridge cancellation as non-error and propagates real native errors', async () => {
    const cancelledResult = await downloadBlob(new Blob(['{}']), 'draft.json', {
      isMobileWeb: true,
      adapter: makeAdapter(async () => ({ status: 'cancelled' })),
    });
    expect(cancelledResult).toEqual({ method: 'native', filename: 'draft.json', cancelled: true });

    await expect(
      downloadBlob(new Blob(['{}']), 'draft.json', {
        isMobileWeb: true,
        adapter: makeAdapter(async () => { throw new Error('disk full'); }),
      }),
    ).rejects.toThrow('disk full');
  });

  it('skips navigator.share on desktop web so desktop download workflow stays unchanged', async () => {
    const canShare = vi.fn(() => true);
    const share = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare });
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:desktop');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const result = await downloadBlob(new Blob(['zip']), 'archive.zip', {
      isMobileWeb: false,
      adapter: makeAdapter(async () => ({ status: 'unsupported' })),
    });

    expect(result).toEqual({ method: 'anchor', filename: 'archive.zip' });
    expect(canShare).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  });
});

describe('TauriRuntimeAdapter.saveExportFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns unsupported on desktop Tauri platforms so desktop exports stay unchanged', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      platform: 'windows',
      version: '0.9.3',
      capabilities: { pdfium: false, sqlite: false, tray: true, updater: true },
    });

    const adapter = new TauriRuntimeAdapter();
    const result = await adapter.saveExportFile(new Blob(['pdf']), 'report.pdf', 'application/pdf');
    expect(result).toEqual({ status: 'unsupported' });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('get_runtime_info');
  });

  it('invokes the Android export plugin with a base64 payload and a percent-encoded filename', async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        platform: 'android',
        version: '0.9.3',
        capabilities: { pdfium: false, sqlite: false, tray: false, updater: false },
      })
      .mockResolvedValueOnce({
        path: '/data/user/0/org.inkos.app/cache/exports/素幅.pdf',
        filename: '素幅.pdf',
        mimeType: 'application/pdf',
        bytes: 4,
        saved: true,
        cancelled: false,
      });

    const adapter = new TauriRuntimeAdapter();
    const blob = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' });
    const result = await adapter.saveExportFile(blob, '素幅.pdf', 'application/pdf');

    expect(result).toEqual({
      status: 'saved',
      path: '/data/user/0/org.inkos.app/cache/exports/素幅.pdf',
    });
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'plugin:android-export|save_export_file',
      { data: 'JVBERg==' },
      {
        headers: {
          'x-file-name': encodeURIComponent('素幅.pdf'),
          'x-mime-type': 'application/pdf',
        },
      },
    );
  });

  it('rejects oversized Android exports before encoding the Blob', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      platform: 'android',
      version: '0.9.3',
      capabilities: { pdfium: false, sqlite: false, tray: false, updater: false },
    });
    const readAsDataURL = vi.spyOn(FileReader.prototype, 'readAsDataURL');
    const blob = new Blob();
    Object.defineProperty(blob, 'size', { value: 256 * 1024 * 1024 + 1 });

    try {
      const adapter = new TauriRuntimeAdapter();
      await expect(adapter.saveExportFile(blob, 'large.pdf')).rejects.toThrow('maximum size');
      expect(readAsDataURL).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      readAsDataURL.mockRestore();
    }
  });
});
