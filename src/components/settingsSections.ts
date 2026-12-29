import { Cpu, Database, HardDrive, Info, Monitor, Palette, PenLine, Plug, ScanText, type LucideIcon } from 'lucide-react';
import type { MessageKey } from '../i18n';

export type SettingsGroup = 'account' | 'preferences' | 'device' | 'about';

export type SettingsSectionId =
  | 'sync'
  | 'storage'
  | 'integrations'
  | 'appearance'
  | 'input'
  | 'ocr'
  | 'performance'
  | 'desktop'
  | 'about';

export type SettingsInitialTab =
  | number
  | SettingsSectionId
  | 'cloud';

export interface SettingsEnv {
  isDesktop: boolean;
}

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  label: string;
  sub: string;
  labelKey: MessageKey;
  subKey: MessageKey;
  group: SettingsGroup;
  icon: LucideIcon;
  color: string;
  visible: (env: SettingsEnv) => boolean;
}

export const GROUP_ORDER: readonly SettingsGroup[] = ['account', 'preferences', 'device', 'about'];

export const GROUP_LABELS: Record<SettingsGroup, string> = {
  account: '账号与同步',
  preferences: '偏好设置',
  device: '设备与性能',
  about: '关于',
};

export const GROUP_LABEL_KEYS: Record<SettingsGroup, MessageKey> = {
  account: 'settings.groups.account',
  preferences: 'settings.groups.preferences',
  device: 'settings.groups.device',
  about: 'settings.groups.about',
};

const everywhere = () => true;

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: 'sync',
    label: '同步与账号',
    sub: '本机离线、官方云与自托管连接',
    labelKey: 'settings.tabs.sync',
    subKey: 'settings.tabs.syncSub',
    group: 'account',
    icon: Database,
    color: '#0A0A0A',
    visible: everywhere,
  },
  {
    id: 'storage',
    label: '存储与备份',
    sub: '启动偏好、云端空间与版本快照',
    labelKey: 'settings.tabs.storage',
    subKey: 'settings.tabs.storageSub',
    group: 'account',
    icon: HardDrive,
    color: '#0A0A0A',
    visible: everywhere,
  },
  {
    id: 'integrations',
    label: '集成与外接云盘',
    sub: 'MCP 访问令牌与 WebDAV 云盘',
    labelKey: 'settings.tabs.integrations',
    subKey: 'settings.tabs.integrationsSub',
    group: 'account',
    icon: Plug,
    color: '#0A0A0A',
    visible: everywhere,
  },
  {
    id: 'appearance',
    label: '外观',
    sub: '语言、显示与界面风格',
    labelKey: 'settings.tabs.appearance',
    subKey: 'settings.tabs.appearanceSub',
    group: 'preferences',
    icon: Palette,
    color: '#0A0A0A',
    visible: everywhere,
  },
  {
    id: 'input',
    label: '触控笔与输入',
    sub: '压感、侧键与防误触',
    labelKey: 'settings.tabs.input',
    subKey: 'settings.tabs.inputSub',
    group: 'preferences',
    icon: PenLine,
    color: '#5856D6',
    visible: everywhere,
  },
  {
    id: 'ocr',
    label: '手写识别与公式',
    sub: '手写内容识别与算式求解',
    labelKey: 'settings.tabs.ocr',
    subKey: 'settings.tabs.ocrSub',
    group: 'preferences',
    icon: ScanText,
    color: '#FF9500',
    visible: everywhere,
  },
  {
    id: 'performance',
    label: '性能与缓存',
    sub: '瓦片与缩略图缓存',
    labelKey: 'settings.tabs.performance',
    subKey: 'settings.tabs.performanceSub',
    group: 'device',
    icon: Cpu,
    color: '#34C759',
    visible: everywhere,
  },
  {
    id: 'desktop',
    label: '桌面行为',
    sub: '系统托盘与后台常驻',
    labelKey: 'settings.tabs.desktop',
    subKey: 'settings.tabs.desktopSub',
    group: 'device',
    icon: Monitor,
    color: '#0A0A0A',
    visible: (env) => env.isDesktop,
  },
  {
    id: 'about',
    label: '关于与许可证',
    sub: 'AGPL-3.0 与开源致谢',
    labelKey: 'settings.tabs.about',
    subKey: 'settings.tabs.aboutSub',
    group: 'about',
    icon: Info,
    color: '#8E8E93',
    visible: everywhere,
  },
];

const INITIAL_TAB_ALIASES: Record<Exclude<SettingsInitialTab, number>, SettingsSectionId> = {
  appearance: 'appearance',
  input: 'input',
  performance: 'performance',
  cloud: 'sync',
  sync: 'sync',
  storage: 'storage',
  integrations: 'integrations',
  desktop: 'desktop',
  ocr: 'ocr',
  about: 'about',
};

export function getVisibleSettingsSections(env: SettingsEnv): SettingsSectionMeta[] {
  return SETTINGS_SECTIONS.filter((section) => section.visible(env));
}

export function resolveInitialSettingsSection(
  initialTab: SettingsInitialTab | undefined,
  visibleSections: readonly SettingsSectionMeta[],
): SettingsSectionId {
  if (!visibleSections.length) return 'appearance';
  if (typeof initialTab === 'number') {
    const clamped = Math.max(0, Math.min(visibleSections.length - 1, initialTab));
    return visibleSections[clamped].id;
  }
  if (initialTab !== undefined) {
    const mapped = INITIAL_TAB_ALIASES[initialTab];
    if (mapped && visibleSections.some((section) => section.id === mapped)) {
      return mapped;
    }
  }
  return visibleSections.some((section) => section.id === 'appearance')
    ? 'appearance'
    : visibleSections[0].id;
}
