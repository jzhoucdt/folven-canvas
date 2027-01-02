// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, isHelpShortcutEvent } from '../../App';
import { inkDb } from '../../db/inkDb';
import { useI18nStore } from '../../i18n';
import { flushLibrary } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { AboutModal, libraries } from '../AboutModal';
import { SettingsModal } from '../SettingsModal';

const initialLanguage = useI18nStore.getState();

function HelpModalHost() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)}>Open help</button>
    {open && <AboutModal initialTab="shortcuts" onClose={() => setOpen(false)} />}
  </>;
}

beforeEach(() => {
  useI18nStore.setState({ preference: 'en-US', locale: 'en-US' });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  useI18nStore.setState(initialLanguage, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Help modal', () => {
  it('switches between four localized tabs and preserves the About information', async () => {
    render(<AboutModal initialTab="quickstart" onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'Help & Shortcuts' });
    const tablist = within(dialog).getByRole('tablist', { name: 'Help sections' });
    const tabs = within(tablist);
    const quickStart = tabs.getByRole('tab', { name: 'Quick Start', selected: true });
    const shortcuts = tabs.getByRole('tab', { name: 'Keyboard Shortcuts', selected: false });
    const lens = tablist.querySelector<HTMLElement>('.lg-segmented-lens')!;
    vi.spyOn(shortcuts, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 0, 80, 32));
    expect(screen.getByRole('tabpanel', { name: 'Quick Start' }).textContent).toContain('Create a workspace and import files');
    expect(quickStart.tabIndex).toBe(0);

    quickStart.focus();
    fireEvent.keyDown(quickStart, { key: 'ArrowDown' });
    expect(quickStart.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(quickStart, { key: 'ArrowRight' });
    const shortcutsPanel = screen.getByRole('tabpanel', { name: 'Keyboard Shortcuts' });
    expect(shortcuts.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(shortcuts);
    expect(shortcuts.getAttribute('aria-controls')).toBe(shortcutsPanel.id);
    expect(quickStart.tabIndex).toBe(-1);
    expect(shortcutsPanel.textContent).toContain('Toggle workspace sidebar');
    expect(shortcutsPanel.textContent).toContain('Export current document or workspace');
    expect(Array.from(shortcutsPanel.querySelectorAll('kbd'), (element) => element.textContent))
      .toEqual(expect.arrayContaining(['?', 'Ctrl/Cmd', '/', '+', '-', '0', 'Drag', 'Scroll']));
    await waitFor(() => {
      expect(lens.style.width).not.toBe('0px');
      expect(lens.classList.contains('is-liquid-open')).toBe(false);
    });

    fireEvent.click(tabs.getByRole('tab', { name: 'Gestures & Stylus' }));
    expect(screen.getByRole('tabpanel', { name: 'Gestures & Stylus' }).textContent).toContain('Palm rejection');

    fireEvent.click(tabs.getByRole('tab', { name: 'About & Licenses' }));
    const about = screen.getByRole('tabpanel', { name: 'About & Licenses' });
    expect(about.textContent).toContain('AGPL-3.0-only');
    expect(about.querySelectorAll('tbody tr')).toHaveLength(libraries.length);

    act(() => useI18nStore.setState({ preference: 'zh-CN', locale: 'zh-CN' }));
    expect(screen.getByRole('dialog', { name: '帮助与快捷键' })).toBe(dialog);
    expect(tabs.getByRole('tab', { name: '关于与许可证', selected: true })).toBeDefined();
    expect(within(dialog).getByRole('button', { name: '关闭' })).toBeDefined();
    fireEvent.click(tabs.getByRole('tab', { name: '键盘快捷键' }));
    expect(screen.getByRole('tabpanel', { name: '键盘快捷键' }).textContent).toContain('切换工作区资料栏');
  });

  it('moves focus into the native dialog and restores it when canceled', () => {
    render(<HelpModalHost />);
    const trigger = screen.getByRole('button', { name: 'Open help' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Help & Shortcuts' });
    expect(dialog).toBeInstanceOf(HTMLDialogElement);
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close' }));

    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it.each(['input', 'about'] as const)('links to all shortcuts from the Settings %s page', (initialTab) => {
    const onOpenShortcuts = vi.fn();
    render(<SettingsModal initialTab={initialTab} onClose={vi.fn()} onOpenShortcuts={onOpenShortcuts} />);
    fireEvent.click(screen.getByRole('button', { name: 'View All Shortcuts' }));
    expect(onOpenShortcuts).toHaveBeenCalledOnce();
    if (initialTab === 'about') expect(screen.getByText('Toggle workspace sidebar')).toBeDefined();
  });
});

describe('Help keyboard shortcut', () => {
  function keyEvent(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
    const event = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
    Object.defineProperty(event, 'target', { value: target });
    return event;
  }

  it('supports ?, Ctrl+/, and Cmd+/ with the single-key preference', () => {
    expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }), null)).toBe(true);
    expect(isHelpShortcutEvent(keyEvent('/', { ctrlKey: true }), null)).toBe(true);
    expect(isHelpShortcutEvent(keyEvent('/', { metaKey: true }), null)).toBe(true);
    const settings = { singleKeyShortcutsEnabled: false };
    expect(isHelpShortcutEvent(keyEvent('?'), null, settings)).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('/', { metaKey: true }), null, settings)).toBe(true);
  });

  it('ignores editing, composition, repeat, and other open dialogs', () => {
    const input = document.createElement('input');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    expect(isHelpShortcutEvent(keyEvent('/', { ctrlKey: true }, input), null)).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('?', {}, editable), null)).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('?', { isComposing: true }), null)).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('?', { repeat: true }), null)).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('?'), 'settings')).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('?'), 'command')).toBe(false);

    const dialog = document.createElement('dialog');
    dialog.open = true;
    document.body.append(dialog);
    try {
      expect(isHelpShortcutEvent(keyEvent('?'), null)).toBe(false);
      dialog.className = 'ink-about-dialog';
      expect(isHelpShortcutEvent(keyEvent('?'), 'about')).toBe(true);
    } finally {
      dialog.remove();
    }
  });

  it('opens Quick Start from the library and Shortcuts from the hotkey and command palette', async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    const app = render(<App />);
    try {
      const libraryHelp = await screen.findByRole('button', { name: 'Help & Shortcuts' });
      fireEvent.click(libraryHelp);
      expect(screen.getByRole('tabpanel', { name: 'Quick Start' })).toBeDefined();
      fireEvent.keyDown(window, { key: '?' });
      expect(screen.queryByRole('dialog', { name: 'Help & Shortcuts' })).toBeNull();
      fireEvent.keyDown(window, { key: '/', ctrlKey: true });
      expect(screen.getByRole('tabpanel', { name: 'Keyboard Shortcuts' })).toBeDefined();
      fireEvent.keyDown(window, { key: '/', metaKey: true });
      expect(screen.queryByRole('dialog', { name: 'Help & Shortcuts' })).toBeNull();

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const search = screen.getByRole('textbox');
      fireEvent.change(search, { target: { value: 'help' } });
      expect(screen.getByText('Help & Shortcuts', { selector: '.ink-spotlight-option span' })).toBeDefined();
      fireEvent.change(search, { target: { value: '快捷键' } });
      fireEvent.click(within(screen.getByRole('option', { name: /Help & Shortcuts/ })).getByRole('button'));
      expect(screen.getByRole('tabpanel', { name: 'Keyboard Shortcuts' })).toBeDefined();
    } finally {
      app.unmount();
      await flushLibrary();
      await inkDb.delete();
    }
  });
});
