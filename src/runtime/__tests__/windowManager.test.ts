// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { closeCurrentPopoutWindow } from '../windowManager';

const { closeAll, close } = vi.hoisted(() => ({ closeAll: vi.fn(), close: vi.fn() }));

vi.mock('../adapter', () => ({ runtimeAdapter: { webPane: { closeAll } } }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ getCurrentWebviewWindow: () => ({ close }) }));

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
