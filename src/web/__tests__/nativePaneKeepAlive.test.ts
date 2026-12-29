// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TauriRuntimeAdapter, type WebPaneNavigation } from '../../runtime/adapter';
import { clearNativeWebPanePool, evictNativeWebPane, hitTestVisibleWebPane, mountNativePane } from '../nativePane';

const invoke = vi.hoisted(() => vi.fn<(command: string, args?: unknown) => Promise<void>>());

vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    constructor(readonly onmessage: (state: WebPaneNavigation) => void) {}
  },
}));
const bridge = new TauriRuntimeAdapter().webPane;
const startUrl = 'https://example.test';
const hidden = { x: 0, y: 0, width: 0, height: 0 };
const ttl = 10 * 60 * 1000;

function calls(command: string) {
  return invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
}

function opened(index = 0) {
  return calls('web_pane_open')[index] as {
    paneId: string; profileScope?: string; onNavigation: { onmessage: (state: WebPaneNavigation) => void };
  };
}

function mount(resourceId: string, options: { x?: number; width?: number; frozen?: boolean; profileScope?: string } = {}) {
  const host = document.createElement('div');
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(options.x ?? 20, 40, options.width ?? 200, 100));
  const onNavigation = vi.fn();
  const onError = vi.fn();
  const pane = mountNativePane(bridge, host, startUrl, onError, onNavigation, {
    resourceId, frozen: options.frozen, profileScope: options.profileScope ?? 'first-account',
  });
  return { pane, onNavigation, onError };
}

async function park(resourceId: string) {
  const { pane } = mount(resourceId);
  await pane.control('reload');
  pane.dispose();
  await vi.advanceTimersByTimeAsync(0);
}

describe('native WebPane keep-alive', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    clearNativeWebPanePool();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('parks on unmount and reuses the live pane and current navigation state', async () => {
    const first = mount('resource');
    const { paneId, onNavigation } = opened();
    const original = { url: `${startUrl}/start`, canGoBack: true };
    const parked = { url: `${startUrl}/parked`, canGoBack: true, canGoForward: false };
    const resumed = { url: `${startUrl}/resumed`, canGoBack: true, canGoForward: true };
    await first.pane.control('reload');
    onNavigation.onmessage(original);
    expect(first.onNavigation).toHaveBeenCalledWith(original);
    expect(hitTestVisibleWebPane(22, 42)).toEqual({ label: paneId, localX: 2, localY: 2 });

    first.pane.dispose();
    expect(calls('web_pane_set_bounds')).toEqual([{ paneId, bounds: hidden }]);
    expect(calls('web_pane_close')).toEqual([]);
    expect(hitTestVisibleWebPane(22, 42)).toBeNull();
    onNavigation.onmessage(parked);
    expect(first.onNavigation).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);

    const second = mount('resource', { x: 60 });
    expect(calls('web_pane_open')).toHaveLength(1);
    expect(second.onNavigation).toHaveBeenCalledWith(parked);
    expect(calls('web_pane_set_bounds')).toEqual([
      { paneId, bounds: hidden }, { paneId, bounds: { x: 60, y: 40, width: 200, height: 100 } },
    ]);
    expect(hitTestVisibleWebPane(62, 42)).toEqual({ label: paneId, localX: 2, localY: 2 });
    onNavigation.onmessage(resumed);
    expect(second.onNavigation).toHaveBeenLastCalledWith(resumed);
    expect(first.onNavigation).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(ttl);
    expect(calls('web_pane_close')).toEqual([]);
  });

  it('evicts the oldest parked pane when a fourth is parked', async () => {
    await park('one');
    await park('two');
    await park('three');
    await park('four');
    expect(calls('web_pane_close')).toEqual([{ paneId: opened(0).paneId }]);
    mount('two');
    mount('three');
    mount('four');
    expect(calls('web_pane_open')).toHaveLength(4);
    mount('one');
    expect(calls('web_pane_open')).toHaveLength(5);
  });

  it('evicts on its ten-minute TTL and opens a new pane on return', async () => {
    await park('resource');
    await vi.advanceTimersByTimeAsync(ttl - 1);
    expect(calls('web_pane_close')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls('web_pane_close')).toEqual([{ paneId: opened().paneId }]);
    mount('resource');
    expect(calls('web_pane_open')).toHaveLength(2);
    expect(opened(1).paneId).not.toBe(opened().paneId);
  });

  it('evicts active and parked panes explicitly and cancels their keep-alive', async () => {
    await park('parked');
    const { pane } = mount('active');
    await pane.control('reload');
    const evictParked = evictNativeWebPane('parked');
    const evictActive = evictNativeWebPane('active');
    expect(calls('web_pane_close')).toEqual([{ paneId: opened(0).paneId }, { paneId: opened(1).paneId }]);
    expect(hitTestVisibleWebPane(22, 42)).toBeNull();
    await Promise.all([evictParked, evictActive]);
    pane.dispose();
    await vi.advanceTimersByTimeAsync(ttl);
    expect(calls('web_pane_close')).toHaveLength(2);
    mount('parked');
    mount('active');
    expect(calls('web_pane_open')).toHaveLength(4);
  });

  it('clears active and parked panes and their timers before invoking native close-all', async () => {
    await park('parked');
    const { pane } = mount('active');
    await pane.control('reload');
    const closeAll = bridge.closeAll();
    expect(hitTestVisibleWebPane(22, 42)).toBeNull();
    pane.dispose();
    await closeAll;
    expect(calls('web_pane_close_all')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(ttl);
    expect(calls('web_pane_set_bounds')).toHaveLength(1);
    expect(calls('web_pane_close')).toEqual([]);
    mount('parked');
    mount('active');
    expect(calls('web_pane_open')).toHaveLength(4);
  });

  it('waits for a pending open before close-all and defers subsequent opens', async () => {
    let finishOpen!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { finishOpen = resolve; }));
    const { pane } = mount('pending');
    pane.dispose();
    const closeAll = bridge.closeAll();
    mount('after-close');
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['web_pane_open']);
    finishOpen();
    await closeAll;
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['web_pane_open', 'web_pane_close_all', 'web_pane_open']);
  });

  it('hides a pending pane as soon as it opens and cancels an unmeasurable mount', async () => {
    let finishOpen!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { finishOpen = resolve; }));
    const { pane } = mount('pending');
    pane.dispose();
    mount('unmeasurable', { width: 0 }).pane.dispose();
    expect(calls('web_pane_set_bounds')).toEqual([]);
    expect(calls('web_pane_open')).toHaveLength(1);
    finishOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('web_pane_set_bounds')).toEqual([{ paneId: opened().paneId, bounds: hidden }]);
    expect(calls('web_pane_close')).toEqual([]);
  });

  it('keeps a resumed pane hidden until its overlay is released and rebinds errors', async () => {
    const first = mount('resource');
    await first.pane.control('reload');
    first.pane.dispose();
    await vi.advanceTimersByTimeAsync(0);

    const second = mount('resource', { frozen: true });
    expect(calls('web_pane_open')).toHaveLength(1);
    expect(calls('web_pane_set_bounds')).toHaveLength(1);
    expect(hitTestVisibleWebPane(22, 42)).toBeNull();
    invoke.mockRejectedValueOnce(new Error('Resize failed'));
    second.pane.freeze(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls('web_pane_set_bounds')).toHaveLength(2);
    expect(second.onError).toHaveBeenCalledOnce();
    expect(first.onError).not.toHaveBeenCalled();
  });

  it('evicts a parked pane from another profile and opens with the new scope', async () => {
    await park('resource');
    mount('resource', { profileScope: 'second-account' });
    expect(calls('web_pane_close')).toEqual([{ paneId: opened().paneId }]);
    expect(calls('web_pane_open')).toHaveLength(2);
    expect(opened(1)).toMatchObject({ profileScope: 'second-account' });
    expect(opened(1).paneId).not.toBe(opened().paneId);
  });
});
