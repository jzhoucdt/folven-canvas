// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHelpShortcutEvent } from '../../App';
import { AboutModal, libraries } from '../AboutModal';
import { CommandPalette } from '../CommandPalette';
import { ALL_KEYBOARD_SHORTCUTS, GESTURE_GROUPS, HELP_MODAL_TABS, QUICK_START_CARDS } from '../helpCatalog';
import { SettingsModal } from '../SettingsModal';

let mount: HTMLDivElement;
let root: Root;

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  HTMLElement.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.createElement('div');
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function clickTab(label: string) {
  const tab = Array.from(mount.querySelectorAll<HTMLButtonElement>('[role="radio"], [role="tab"]'))
    .find((button) => button.textContent?.trim() === label);
  if (!tab) throw new Error(`Tab not found: ${label}`);
  return act(async () => { tab.click(); });
}

describe('AboutModal (tabbed Help, Shortcuts, Gestures, and About)', () => {
  it('renders four tabs and switches across Quick Start, Keyboard Shortcuts, Gestures, and About', async () => {
    await act(async () => root.render(<AboutModal initialTab="quickstart" onClose={vi.fn()} />));

    const tabLabels = Array.from(mount.querySelectorAll('[role="radiogroup"] [role="radio"]'), (el) => el.textContent?.trim());
    expect(tabLabels).toEqual(HELP_MODAL_TABS.map(({ label }) => label));

    // Quick Start tab
    const quickStartPanel = mount.querySelector('[data-help-panel="quickstart"]');
    expect(quickStartPanel).not.toBeNull();
    for (const card of QUICK_START_CARDS) {
      expect(quickStartPanel?.textContent).toContain(card.title);
    }

    // Keyboard Shortcuts tab
    await clickTab('键盘快捷键');
    const shortcutsPanel = mount.querySelector('[data-help-panel="shortcuts"]');
    expect(shortcutsPanel).not.toBeNull();
    const text = shortcutsPanel?.textContent ?? '';
    expect(text).toContain('切换工作区资料栏');
    expect(text).toContain('导出当前文档或工作区');
    expect(text).toContain('打开帮助与快捷键');
    expect(text).toContain('放大视图');
    expect(text).toContain('缩小视图');
    expect(text).toContain('适配视图 / 重置缩放');
    const kbds = Array.from(shortcutsPanel!.querySelectorAll('kbd'), (el) => el.textContent?.trim());
    expect(kbds).toEqual(expect.arrayContaining(['\\', 'E', '+', '-', '0', '?', '/']));
    for (const entry of ALL_KEYBOARD_SHORTCUTS) {
      expect(text).toContain(entry.action);
    }

    // Gestures & Stylus tab
    await clickTab('手势与触控笔');
    const gesturesPanel = mount.querySelector('[data-help-panel="gestures"]');
    expect(gesturesPanel).not.toBeNull();
    const gesturesText = gesturesPanel?.textContent ?? '';
    for (const group of GESTURE_GROUPS) {
      for (const item of group.items) {
        expect(gesturesText).toContain(item.title);
      }
    }
    expect(gesturesText).toContain('笔轮');
    expect(gesturesText).toContain('双指');
    expect(gesturesText).toContain('0.4s');
    expect(gesturesText).toContain('拖拽');

    // About & Licenses tab
    await clickTab('关于与许可证');
    const aboutPanel = mount.querySelector('[data-help-panel="about"]');
    expect(aboutPanel).not.toBeNull();
    expect(aboutPanel?.textContent).toContain('AGPL-3.0-only');
    expect(aboutPanel?.querySelectorAll('tbody tr').length).toBe(libraries.length);
  });

  it('closes on Escape via Dialog cancel event', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<AboutModal initialTab="shortcuts" onClose={onClose} />));
    const dialog = mount.querySelector('dialog')!;
    await act(async () => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('isHelpShortcutEvent', () => {
  function keyEvent(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, 'target', { value: target });
    return event;
  }

  it('matches ? and Ctrl+/ or Cmd+/ when idle', () => {
    expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }), null)).toBe(true);
    expect(isHelpShortcutEvent(keyEvent('/', { ctrlKey: true, code: 'Slash' }), null)).toBe(true);
    expect(isHelpShortcutEvent(keyEvent('/', { metaKey: true, code: 'Slash' }), null)).toBe(true);
  });

  it('ignores ? and Ctrl+/ when focus is inside text inputs or contenteditable', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    document.body.append(input, textarea, editable);
    try {
      expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }, input), null)).toBe(false);
      expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }, textarea), null)).toBe(false);
      expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }, editable), null)).toBe(false);
      expect(isHelpShortcutEvent(keyEvent('/', { ctrlKey: true, code: 'Slash' }, input), null)).toBe(false);
    } finally {
      input.remove();
      textarea.remove();
      editable.remove();
    }
  });

  it('ignores shortcuts while another modal dialog is open, but allows toggling the Help modal closed', () => {
    expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }), 'settings')).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('/', { ctrlKey: true, code: 'Slash' }), 'command')).toBe(false);
    expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }), 'about')).toBe(true);
    expect(isHelpShortcutEvent(keyEvent('/', { ctrlKey: true, code: 'Slash' }), 'about')).toBe(true);

    const otherDialog = document.createElement('dialog');
    otherDialog.setAttribute('open', '');
    document.body.append(otherDialog);
    try {
      expect(isHelpShortcutEvent(keyEvent('?', { shiftKey: true }), null)).toBe(false);
      expect(isHelpShortcutEvent(keyEvent('/', { ctrlKey: true, code: 'Slash' }), null)).toBe(false);
    } finally {
      otherDialog.remove();
    }
  });
});

describe('SettingsModal and CommandPalette help integration', () => {
  it('renders shared shortcuts in SettingsModal and links to the Help shortcuts tab', async () => {
    const onOpenShortcuts = vi.fn();
    await act(async () => root.render(<SettingsModal initialTab="about" onClose={vi.fn()} onOpenShortcuts={onOpenShortcuts} />));
    expect(mount.textContent).toContain('切换工作区资料栏');
    expect(mount.textContent).toContain('打开帮助与快捷键');

    const openBtn = Array.from(mount.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === '打开帮助与快捷键');
    expect(openBtn).toBeDefined();
    await act(async () => openBtn!.click());
    expect(onOpenShortcuts).toHaveBeenCalledOnce();
  });

  it('surfaces Help & Shortcuts action in CommandPalette for both English and Chinese queries', async () => {
    const runHelp = vi.fn();
    const onClose = vi.fn();
    await act(async () => root.render(
      <CommandPalette
        onClose={onClose}
        onFilter={vi.fn()}
        onJump={vi.fn()}
        actions={[
          { label: '设置', keywords: 'settings', run: vi.fn() },
          { label: '帮助与快捷键', keywords: 'help shortcuts gestures guide about 帮助 快捷键 手势 快速上手 关于', run: runHelp },
        ]}
      />,
    ));

    const input = mount.querySelector<HTMLInputElement>('input')!;
    const setQuery = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    await setQuery('help');
    expect(mount.textContent).toContain('帮助与快捷键');

    await setQuery('快捷键');
    const helpBtn = Array.from(mount.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.includes('帮助与快捷键'));
    expect(helpBtn).toBeDefined();
    await act(async () => helpBtn!.click());
    expect(runHelp).toHaveBeenCalledOnce();
  });
});
