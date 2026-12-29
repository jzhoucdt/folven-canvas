// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializeI18n, useI18nStore } from '../../i18n';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

let disposeI18n: () => void;

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  disposeI18n = initializeI18n();
});

afterEach(() => {
  cleanup();
  disposeI18n();
  useInkStore.setState({ workspaceSettings: useInkStore.getInitialState().workspaceSettings });
});

describe('SettingsModal Language & Region selector', () => {
  it('places language first in Appearance and updates the interface and document language immediately', () => {
    render(<SettingsModal onClose={() => undefined} />);

    const panel = within(screen.getByRole('tabpanel'));
    expect(panel.getAllByRole('heading', { level: 3 })[0].textContent).toBe('语言与地区');
    expect(panel.getByText(/^语言偏好保存在此设备/)).toBeTruthy();
    expect(document.documentElement.lang).toBe('zh-CN');

    fireEvent.click(screen.getByRole('radio', { name: 'English' }));

    expect(useI18nStore.getState().preference).toBe('en-US');
    expect(document.documentElement.lang).toBe('en');
    expect(panel.getAllByRole('heading', { level: 3 })[0].textContent).toBe('Language & Region');
    expect(panel.getByText(/^Saved on this device/)).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Appearance' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Stylus & Input' })).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '简体中文' }));

    expect(useI18nStore.getState().preference).toBe('zh-CN');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(panel.getByRole('heading', { name: '语言与地区' })).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '跟随系统' }));
    expect(useI18nStore.getState().preference).toBe('system');
  });

  it.each([
    ['cloud', 'Synced with Folven ID across Folven Day and Canvas'],
    ['self-hosted', 'Your language preference syncs with your server account.'],
  ] as const)('shows the active language sync destination in %s mode', (syncMode, note) => {
    useInkStore.setState(({ workspaceSettings }) => ({ workspaceSettings: { ...workspaceSettings, syncMode } }));
    useI18nStore.setState({ scope: 'test-account', preference: 'en-US', locale: 'en-US' });
    render(<SettingsModal onClose={() => undefined} />);

    expect(screen.getByText(note)).toBeTruthy();
  });
});
