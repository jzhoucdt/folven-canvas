import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/en-US';
import { zhCN } from '../../i18n/zh-CN';
import { resolveLibrarySidebarStatus, resolveLibraryWelcomeLocale, resolveLibraryWelcomeState } from '../libraryWelcomeState';

describe('library welcome state', () => {
  it('offers the three starter templates in both languages', () => {
    expect(zhCN['library.welcome.sampleTitle']).toBe('论文精读示例');
    expect(zhCN['library.welcome.blankTitle']).toBe('空白无限画布');
    expect(zhCN['library.welcome.notesTitle']).toBe('结构化阅读笔记');
    expect(enUS['library.welcome.sampleTitle']).toBe('Sample Paper');
    expect(enUS['library.welcome.blankTitle']).toBe('Blank Canvas');
    expect(enUS['library.welcome.notesTitle']).toBe('Reading Notes');
  });

  it.each([
    [{ syncEnabled: false }, 'local', '仅本机运行'],
    [{ syncEnabled: true, syncMode: 'cloud' as const, authToken: 'token' }, 'ready', '织野云已同步 · AI 助手就绪'],
    [{ syncEnabled: true, syncMode: 'self-hosted' as const, authToken: 'token' }, 'ready', '自托管已同步'],
    [{ syncEnabled: true, syncMode: 'cloud' as const, authToken: 'token', syncStatus: '正在同步 · 拉取' }, 'syncing', '织野云同步中…'],
    [{ syncEnabled: true, syncMode: 'self-hosted' as const, authToken: 'token', syncStatus: 'Syncing' }, 'syncing', '自托管同步中…'],
    [{ syncEnabled: true, syncMode: 'cloud' as const }, 'attention', '织野云待处理'],
    [{ syncEnabled: true, syncMode: 'cloud' as const, authToken: 'token', syncStatus: '同步失败 · 网络不可用' }, 'attention', '织野云同步异常'],
    [{ syncEnabled: true, syncMode: 'self-hosted' as const, authToken: 'token', syncStatus: '登录已过期' }, 'attention', '自托管待处理'],
  ])('resolves a quiet sidebar connection state %s', (settings, state, primary) => {
    expect(resolveLibrarySidebarStatus(settings, 'zh')).toMatchObject({ state, primary });
  });

  it('uses English sidebar copy and respects non-official self-hosted endpoints', () => {
    expect(resolveLibrarySidebarStatus({ syncEnabled: false }, 'en')).toMatchObject({
      primary: 'Local-only', secondary: 'Sync · Collab · AI Assistant →',
    });
    expect(resolveLibrarySidebarStatus({ syncEnabled: true, syncMode: 'cloud', authToken: 'token' }, 'en').primary)
      .toBe('Folven Cloud synced · AI ready');
    expect(resolveLibrarySidebarStatus({ syncEnabled: true, syncMode: 'cloud', authToken: 'token',
      serverUrl: 'https://custom.example', officialServerUrl: 'https://cloud.example' }, 'en').primary).toBe('Self-hosted synced');
  });

  it.each([
    [{ syncEnabled: false, syncMode: 'local' as const }, 'local'],
    [{ syncEnabled: true, syncMode: 'cloud' as const, serverUrl: 'https://cloud.example', officialServerUrl: 'https://cloud.example' }, 'cloud'],
    [{ syncEnabled: true, syncMode: 'self-hosted' as const, serverUrl: 'https://ink.example' }, 'self-hosted'],
    [{ syncEnabled: true, syncMode: 'cloud' as const, serverUrl: 'https://cloud.example', officialServerUrl: 'https://cloud.example', isInitialCloudHydrating: true }, 'hydrating'],
  ])('resolves %s', (settings, expected) => {
    expect(resolveLibraryWelcomeState(settings)).toBe(expected);
  });

  it('treats an enabled non-official endpoint as self-hosted', () => {
    expect(resolveLibraryWelcomeState({ syncEnabled: true, syncMode: 'cloud', serverUrl: 'https://other.example', officialServerUrl: 'https://cloud.example' })).toBe('self-hosted');
  });

  it('recognizes the sync display status as a hydration signal', () => {
    expect(resolveLibraryWelcomeState({ syncEnabled: true, syncMode: 'cloud', serverUrl: 'https://cloud.example',
      officialServerUrl: 'https://cloud.example', syncStatus: '正在同步 · 刷新本地数据' })).toBe('hydrating');
  });

  it('does not hold a self-hosted welcome in loading state because its sync UI is active', () => {
    expect(resolveLibraryWelcomeState({ syncEnabled: true, syncMode: 'self-hosted', serverUrl: 'https://ink.example',
      syncStatus: '正在同步 · 刷新本地数据' })).toBe('self-hosted');
  });

  it.each([
    ['zh-CN', 'zh'], ['zh-TW', 'zh'], ['en-US', 'en'], ['en', 'en'], ['ja-JP', 'zh'],
  ] as const)('resolves %s locale as %s', (language, expected) => {
    expect(resolveLibraryWelcomeLocale(language)).toBe(expected);
  });

  it.each(['local', 'cloud', 'self-hosted', 'hydrating'] as const)('keeps %s welcome copy single-language', (state) => {
    const key = `library.welcome.${state}` as const;
    expect(zhCN[key]).toMatch(/[\u4e00-\u9fff]/);
    expect(zhCN[key]).not.toMatch(/\bWelcome\b|Folven/);
    expect(enUS[key]).toMatch(/[a-z]/i);
    expect(enUS[key]).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
