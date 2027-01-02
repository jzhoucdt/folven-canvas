import { afterEach, expect, it, vi } from 'vitest';
import { applyHostMemoryTier, getHostMemoryTier, initializeHostMemoryTier } from '../hostMemoryTier';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()), invoke,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
});

it('applies the native memory tier through the registered IPC command', async ({ onTestFinished }) => {
  const previous = getHostMemoryTier();
  onTestFinished(() => applyHostMemoryTier(previous));
  applyHostMemoryTier('standard');
  vi.stubGlobal('isTauri', true);
  invoke.mockResolvedValue({ totalBytes: 8 * 1024 ** 3, availableBytes: 512 * 1024 ** 2 });

  await initializeHostMemoryTier();

  expect(invoke).toHaveBeenCalledExactlyOnceWith('get_host_memory_info');
  expect(getHostMemoryTier()).toBe('compact');
});

it('keeps the initial estimate if the native memory query fails', async () => {
  const initialTier = getHostMemoryTier();
  vi.stubGlobal('isTauri', true);
  invoke.mockRejectedValue(new Error('Native memory information unavailable'));

  await initializeHostMemoryTier();

  expect(getHostMemoryTier()).toBe(initialTier);
});
