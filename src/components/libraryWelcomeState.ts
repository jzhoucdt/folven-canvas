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

export const libraryWelcomeCopy = {
  zh: {
    label: '欢迎',
    dismiss: '关闭欢迎',
    trySample: '体验示例工作区',
    trySampleBusy: '正在准备示例…',
    create: '新建工作区',
    import: '导入 PDF / 文件',
    templatesHeading: '快速开始模板',
    templates: {
      samplePaper: { title: '论文精读示例', description: '内置 12 页研究论文 + 无限推导画布' },
      blankCanvas: { title: '空白无限画布', description: '直接提笔书写，带首次引导提示' },
      readingNotes: { title: '结构化阅读笔记', description: '块文档与画布联动整理要点' },
    },
    local: '欢迎。你的数据存在本地，第一天就是这样，之后也是。先体验示例工作区，或导入你的资料开始。',
    cloud: '欢迎。这里已经接上织野云服务，但画布仍会先落在本机——随时可导出，也能随时退回离线。先体验示例工作区，或导入你的资料开始。',
    'self-hosted': '欢迎。你已经连上自己的服务器，画布和资料全归你自己掌控。先体验示例工作区，或导入你的资料开始。',
    hydrating: '正在把云端的工作区拉回这台设备，稍等片刻就好……',
  },
  en: {
    label: 'Welcome',
    dismiss: 'Dismiss welcome',
    trySample: 'Try sample workspace',
    trySampleBusy: 'Preparing sample…',
    create: 'New workspace',
    import: 'Import PDF / files',
    templatesHeading: 'Quick-start templates',
    templates: {
      samplePaper: { title: 'Sample Paper', description: 'Built-in 12-page paper + infinite canvas' },
      blankCanvas: { title: 'Blank Canvas', description: 'Start drawing right away with quick-start hints' },
      readingNotes: { title: 'Reading Notes', description: 'Block notes paired with an infinite canvas' },
    },
    local: 'Welcome. Your data lives locally on your device — day one, and every day after. Try the sample workspace or import your files to begin.',
    cloud: 'Welcome. Folven Cloud is connected, and your canvases still land on this device first—export anytime, or step back offline whenever you like. Try the sample workspace or import your files.',
    'self-hosted': "Welcome. You're connected to your own server—your canvases and files stay entirely in your hands. Try the sample workspace or import your files.",
    hydrating: 'Bringing your workspaces down from the cloud—just a moment…',
  },
};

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
