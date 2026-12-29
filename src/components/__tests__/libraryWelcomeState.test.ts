import { describe, expect, it } from 'vitest';
import { libraryWelcomeCopy, resolveLibrarySidebarStatus, resolveLibraryWelcomeLocale, resolveLibraryWelcomeState } from '../libraryWelcomeState';

describe('library welcome state', () => {
  it('offers starter workspace and template copy in both languages', () => {
    expect(libraryWelcomeCopy.zh.trySample).toBe('体验示例工作区');
    expect(libraryWelcomeCopy.zh.templatesHeading).toBe('快速开始模板');
    expect(libraryWelcomeCopy.zh.templates.samplePaper.title).toBe('论文精读示例');
    expect(libraryWelcomeCopy.zh.templates.blankCanvas.title).toBe('空白无限画布');
    expect(libraryWelcomeCopy.zh.templates.readingNotes.title).toBe('结构化阅读笔记');

    expect(libraryWelcomeCopy.en.trySample).toBe('Try sample workspace');
    expect(libraryWelcomeCopy.en.templatesHeading).toBe('Quick-start templates');
    expect(libraryWelcomeCopy.en.templates.samplePaper.title).toBe('Sample Paper');
    expect(libraryWelcomeCopy.en.templates.blankCanvas.title).toBe('Blank Canvas');
    expect(libraryWelcomeCopy.en.templates.readingNotes.title).toBe('Reading Notes');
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

  it('matches the sync-state welcome copy and stays single-language', () => {
    expect(libraryWelcomeCopy.zh.local).toBe('欢迎。你的数据存在本地，第一天就是这样，之后也是。先体验示例工作区，或导入你的资料开始。');
    expect(libraryWelcomeCopy.zh.cloud).toBe('欢迎。这里已经接上织野云服务，但画布仍会先落在本机——随时可导出，也能随时退回离线。先体验示例工作区，或导入你的资料开始。');
    expect(libraryWelcomeCopy.zh['self-hosted']).toBe('欢迎。你已经连上自己的服务器，画布和资料全归你自己掌控。先体验示例工作区，或导入你的资料开始。');
    expect(libraryWelcomeCopy.zh.hydrating).toBe('正在把云端的工作区拉回这台设备，稍等片刻就好……');

    expect(libraryWelcomeCopy.en.local).toBe('Welcome. Your data lives locally on your device — day one, and every day after. Try the sample workspace or import your files to begin.');
    expect(libraryWelcomeCopy.en.cloud).toBe('Welcome. Folven Cloud is connected, and your canvases still land on this device first—export anytime, or step back offline whenever you like. Try the sample workspace or import your files.');
    expect(libraryWelcomeCopy.en['self-hosted']).toBe("Welcome. You're connected to your own server—your canvases and files stay entirely in your hands. Try the sample workspace or import your files.");
    expect(libraryWelcomeCopy.en.hydrating).toBe('Bringing your workspaces down from the cloud—just a moment…');

    for (const state of ['local', 'cloud', 'self-hosted', 'hydrating'] as const) {
      expect(libraryWelcomeCopy.zh[state]).not.toMatch(/\bWelcome\b|Folven/);
      expect(libraryWelcomeCopy.en[state]).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
});
