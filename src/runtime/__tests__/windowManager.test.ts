// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { closeCurrentPopoutWindow, openPopoutWindow } from '../windowManager';

const { closeAll, close, createWindow } = vi.hoisted(() => ({ closeAll: vi.fn(), close: vi.fn(), createWindow: vi.fn() }));

vi.mock('../adapter', () => ({ runtimeAdapter: { webPane: { closeAll } } }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ close }),
  WebviewWindow: class {
    static getByLabel = vi.fn().mockResolvedValue(null);
    constructor(label: string, options: object) { createWindow(label, options); }
    async once(event: string, listener: () => void) { if (event === 'tauri://created') listener(); }
  },
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('awaits child pane teardown before closing the native popout window', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  let finishTeardown!: () => void;
  closeAll.mockReturnValue(new Promise<void>((resolve) => { finishTeardown = resolve; }));

  const closing = closeCurrentPopoutWindow();
  await vi.waitFor(() => expect(closeAll).toHaveBeenCalledOnce());
  expect(close).not.toHaveBeenCalled();

  finishTeardown();
  await closing;
  expect(close).toHaveBeenCalledOnce();
});

it('still requests the native popout close if child pane teardown rejects', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  closeAll.mockRejectedValue(new Error('child pane already closed'));

  await closeCurrentPopoutWindow();

  expect(close).toHaveBeenCalledOnce();
});

it('disables Tauri drag and drop interception in a detached window', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});

  await expect(openPopoutWindow({ workspaceId: 'workspace', tabId: 'web', winId: 'popout-web' }, 'Web')).resolves.toBe(true);

  expect(createWindow).toHaveBeenCalledExactlyOnceWith('popout-web', expect.objectContaining({ dragDropEnabled: false }));
});
