import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { useInkStore } from '../useInkStore';

const persistedSettings = () => inkDb.kv.get('settings');

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
  await useInkStore.getState().hydrateFromDb();
});

afterEach(async () => {
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

describe('workspace settings token persistence', () => {
  it('preserves fresher persisted tokens during non-auth workspace setting writes', async () => {
    await inkDb.kv.put({ key: 'settings', value: {
      settingsVersion: 18,
      workspaceSettings: { ...useInkStore.getState().workspaceSettings, authToken: 'fresh-access', refreshToken: 'fresh-refresh' },
    } });

    useInkStore.getState().setWorkspaceSettings({ singleKeyShortcutsEnabled: false });
    useInkStore.getState().setPenBoxStyle('capsule');
    await useInkStore.getState().flushPersistence();

    expect((await persistedSettings())?.value).toMatchObject({
      workspaceSettings: {
        authToken: 'fresh-access',
        refreshToken: 'fresh-refresh',
        singleKeyShortcutsEnabled: false,
      },
      penBoxStyle: 'capsule',
    });
  });

  it('merges multiple workspace setting patches before flushing', async () => {
    useInkStore.getState().setWorkspaceSettings({ singleKeyShortcutsEnabled: false });
    useInkStore.getState().setWorkspaceSettings({ handedness: 'left' });
    await useInkStore.getState().flushPersistence();

    expect((await persistedSettings())?.value).toMatchObject({
      workspaceSettings: { singleKeyShortcutsEnabled: false, handedness: 'left' },
    });
  });

  it('persists explicit refresh token updates and explicit token clears', async () => {
    useInkStore.getState().setWorkspaceSettings({ authToken: 'login-access', refreshToken: 'login-refresh', accountId: 'account-a' });
    await useInkStore.getState().flushPersistence();
    expect((await persistedSettings())?.value).toMatchObject({
      workspaceSettings: { authToken: 'login-access', refreshToken: 'login-refresh', accountId: 'account-a' },
    });

    expect(useInkStore.getState().replaceRefreshedTokens({ authToken: 'rotated-access', refreshToken: 'rotated-refresh' })).toBe(true);
    await useInkStore.getState().flushPersistence();
    expect((await persistedSettings())?.value).toMatchObject({
      workspaceSettings: { authToken: 'rotated-access', refreshToken: 'rotated-refresh' },
    });

    useInkStore.getState().setWorkspaceSettings({ authToken: '', refreshToken: undefined, accountId: undefined });
    await useInkStore.getState().flushPersistence();
    const stored = (await persistedSettings())?.value as { workspaceSettings: Record<string, unknown> };
    expect(stored.workspaceSettings.authToken).toBe('');
    expect(stored.workspaceSettings.refreshToken).toBeUndefined();
    expect(stored.workspaceSettings.accountId).toBeUndefined();
  });

  it('does not flush pending stale token writes after an externally persisted session adoption', async () => {
    useInkStore.getState().setWorkspaceSettings({ authToken: 'old-access', refreshToken: 'old-refresh' });
    expect(useInkStore.getState().replaceRefreshedTokens({
      authToken: 'new-access', refreshToken: 'new-refresh', persist: false,
    })).toBe(true);
    await inkDb.kv.put({ key: 'settings', value: {
      settingsVersion: 18,
      workspaceSettings: { ...useInkStore.getState().workspaceSettings, authToken: 'new-access', refreshToken: 'new-refresh' },
    } });
    await useInkStore.getState().flushPersistence();

    expect((await persistedSettings())?.value).toMatchObject({
      workspaceSettings: { authToken: 'new-access', refreshToken: 'new-refresh' },
    });
  });
});
