import type { SyncProgressState } from '../sync/syncProgress';
import type { WorkspaceSettings } from '../types/ink';

type WelcomeSyncSettings = Pick<WorkspaceSettings, 'syncEnabled'> & {
  syncMode?: WorkspaceSettings['syncMode'];
  serverUrl?: string;
  officialServerUrl?: string;
  origin?: string;
  isInitialCloudHydrating?: boolean;
  syncStatus?: string;
};

function comparableServerUrl(value: string, origin?: string): string {
  try { return new URL(value.trim(), origin).href.replace(/\/+$/, ''); }
  catch { return value.trim().replace(/\/+$/, ''); }
}

export function resolveLibraryWelcomeState({ syncEnabled, syncMode, isInitialCloudHydrating,
  serverUrl, officialServerUrl, origin, syncStatus }: WelcomeSyncSettings) {
  if (!syncEnabled) return 'local';
  if (isInitialCloudHydrating) return 'hydrating';
  if (syncMode === 'self-hosted') return 'self-hosted';
  if (/^正在同步(?:\s|·|$)/.test(syncStatus ?? '') || /^syncing(?:\s|·|$)/i.test(syncStatus ?? '')) return 'hydrating';
  if (officialServerUrl?.trim() && serverUrl?.trim()) {
    return comparableServerUrl(serverUrl, origin) === comparableServerUrl(officialServerUrl, origin) ? 'cloud' : 'self-hosted';
  }
  return syncMode === 'cloud' ? 'cloud' : 'self-hosted';
}

export function resolveLibraryWelcomeLocale(language: string): 'zh' | 'en' {
  return /^en\b/i.test(language.trim()) ? 'en' : 'zh';
}

export function resolveLibrarySidebarStatus(settings: WelcomeSyncSettings & {
  authToken?: string;
  syncProgress?: SyncProgressState;
}, locale: 'zh' | 'en') {
  const english = locale === 'en';
  if (!settings.syncEnabled) return {
    state: 'local', primary: english ? 'Local-only' : '仅本机运行',
    secondary: english ? 'Sync · Collab · AI Assistant →' : '开启同步 · 协作 · AI 助手 →',
  };
  const mode = resolveLibraryWelcomeState({ ...settings, syncStatus: undefined, isInitialCloudHydrating: false });
  const cloud = mode === 'cloud';
  const label = cloud ? english ? 'Folven Cloud' : '织野云' : english ? 'Self-hosted' : '自托管';
  const failed = settings.syncProgress?.stage === 'failed' || /失败|异常|error|failed/i.test(settings.syncStatus ?? '');
  const attention = !settings.authToken?.trim() || settings.syncProgress?.conflictBlocked || settings.syncProgress?.aborted
    || /过期|取消|请输入|attention|expired|cancel/i.test(settings.syncStatus ?? '');
  if (failed || attention) return {
    state: 'attention', primary: english ? `${label} ${failed ? 'sync error' : 'needs attention'}`
      : `${label}${failed ? '同步异常' : '待处理'}`, secondary: undefined,
  };
  const syncing = /^正在同步|^syncing/i.test(settings.syncStatus ?? '') || Boolean(settings.syncProgress
    && !['idle', 'done', 'pending', 'aborted', 'failed'].includes(settings.syncProgress.stage));
  if (syncing) return { state: 'syncing', primary: english ? `Syncing ${label}…` : `${label}同步中…`, secondary: undefined };
  return { state: 'ready', primary: english ? `${label} synced${cloud ? ' · AI ready' : ''}`
    : `${label}已同步${cloud ? ' · AI 助手就绪' : ''}`, secondary: undefined };
}
