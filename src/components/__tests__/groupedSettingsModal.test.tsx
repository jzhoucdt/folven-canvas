// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { runtimeAdapter } from '../../runtime/adapter';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../CloudStorageManager', () => ({ CloudStorageManager: () => <div data-testid="cloud-storage-manager">云端存储管理</div> }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => <div data-testid="external-drive-section">外接云盘</div> }));
vi.mock('../McpTokensSection', () => ({ McpTokensSection: () => <div data-testid="mcp-tokens-section">MCP 令牌</div> }));

describe('grouped SettingsModal section registry and existing confirmation routes', () => {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(runtimeAdapter, 'platform');
  const nativeInkOverlayLabel = '原生低延迟落墨叠层（实验性）';

  function setPlatform(platform: 'web' | 'tauri') {
    Object.defineProperty(runtimeAdapter, 'platform', { configurable: true, value: platform });
  }

  function mockNativeStylusPlatform(platform: string) {
    setPlatform('tauri');
    vi.stubGlobal('__TAURI_INTERNALS__', {
      invoke: vi.fn().mockResolvedValue({ tabletHardwareDetected: false, wintabInstalled: false, platform }),
    });
  }

  beforeEach(async () => {
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
    setPlatform('web');
  });

  afterEach(async () => {
    cleanup();
    if (originalPlatformDescriptor) {
      Object.defineProperty(runtimeAdapter, 'platform', originalPlatformDescriptor);
    } else {
      delete (runtimeAdapter as { platform?: string }).platform;
    }
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('groups navigation into Account, Preferences, Device, and About and hides Desktop Behavior on web', () => {
    const { container } = render(<SettingsModal onClose={vi.fn()} />);

    const groupLabels = Array.from(container.querySelectorAll('.settings-rail-group-label'))
      .map((el) => el.textContent?.trim());
    expect(groupLabels).toEqual(['账号与同步', '偏好设置', '设备与性能', '关于']);

    // Web hides Desktop Behavior (tray toggle)
    expect(screen.queryByRole('tab', { name: '桌面行为' })).toBeNull();
    expect(screen.getByRole('tab', { name: '同步与账号' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '存储与备份' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '集成与外接云盘' })).toBeTruthy();

    // Verify separated contents in Storage & Backups and Integrations
    fireEvent.click(screen.getByRole('tab', { name: '存储与备份' }));
    expect(screen.getByTestId('cloud-storage-manager')).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: '启动时打开' })).toBeTruthy();

    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        syncMode: 'cloud',
        syncEnabled: true,
        serverUrl: 'https://cloud.example.com',
        authToken: 'token-123',
      },
    });
    fireEvent.click(screen.getByRole('tab', { name: '集成与外接云盘' }));
    expect(screen.getByTestId('external-drive-section')).toBeTruthy();
    expect(screen.getByTestId('mcp-tokens-section')).toBeTruthy();
  });

  it('shows Desktop Behavior with tray toggle when runtimeAdapter.platform is tauri', () => {
    setPlatform('tauri');
    render(<SettingsModal onClose={vi.fn()} />);

    const desktopTab = screen.getByRole('tab', { name: '桌面行为' });
    expect(desktopTab).toBeTruthy();
    fireEvent.click(desktopTab);
    expect(screen.getByText('关闭窗口时最小化到系统托盘')).toBeTruthy();
  });

  it.each(['web', 'macos', 'linux'])('hides the native ink overlay setting on %s', async (platform) => {
    if (platform !== 'web') mockNativeStylusPlatform(platform);
    await act(async () => {
      render(<SettingsModal initialTab="input" onClose={vi.fn()} />);
    });

    expect(screen.queryByRole('switch', { name: nativeInkOverlayLabel })).toBeNull();
  });

  it('shows the unchecked native ink overlay setting on Windows and updates the workspace setting', async () => {
    mockNativeStylusPlatform('windows');
    render(<SettingsModal initialTab="input" onClose={vi.fn()} />);

    const toggle = await screen.findByRole<HTMLInputElement>('switch', { name: nativeInkOverlayLabel });
    expect(toggle.checked).toBe(false);
    expect(useInkStore.getState().workspaceSettings.experimentalNativeInkOverlay).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(useInkStore.getState().workspaceSettings.experimentalNativeInkOverlay).toBe(true);

    fireEvent.click(toggle);
    expect(useInkStore.getState().workspaceSettings.experimentalNativeInkOverlay).toBe(false);
  });

  it.each([
    ['appearance', '外观'],
    ['input', '触控笔与输入'],
    ['performance', '性能与缓存'],
    ['cloud', '同步与账号'],
    ['sync', '同步与账号'],
    ['ocr', '手写识别与公式'],
    ['about', '关于与许可证'],
  ] as const)('maps legacy initialTab alias "%s" to "%s"', (alias, expectedLabel) => {
    render(<SettingsModal initialTab={alias} onClose={vi.fn()} />);
    const selectedTab = screen.getByRole('tab', { name: expectedLabel });
    expect(selectedTab.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the guided offline-detach wizard route for disconnects', () => {
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        syncEnabled: true,
        syncMode: 'self-hosted',
        serverUrl: 'https://sync.example.test',
        authToken: 'saved-token',
      },
    });
    const modalEventSpy = vi.fn();
    window.addEventListener('inkos:request-offline-detach', modalEventSpy);

    render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '断开同步，退回仅本机模式' }));

    expect(modalEventSpy).toHaveBeenCalledTimes(1);
    window.removeEventListener('inkos:request-offline-detach', modalEventSpy);
  });

  it('keeps the existing account logout confirmation route', () => {
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        syncEnabled: true,
        syncMode: 'self-hosted',
        serverUrl: 'https://sync.example.test',
        authToken: 'saved-token',
      },
    });
    const modalEventSpy = vi.fn();
    window.addEventListener('inkos:request-account-logout', modalEventSpy);

    render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }));

    expect(modalEventSpy).toHaveBeenCalledTimes(1);
    window.removeEventListener('inkos:request-account-logout', modalEventSpy);
  });
});
