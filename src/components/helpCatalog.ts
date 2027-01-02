import type { MessageKey } from '../i18n';

export const HELP_MODAL_TABS = [
  { value: 'quickstart', label: 'help.tab.quickstart' },
  { value: 'shortcuts', label: 'settings.about.shortcutsSection' },
  { value: 'gestures', label: 'help.tab.gestures' },
  { value: 'about', label: 'help.tab.about' },
] as const satisfies readonly { value: string; label: MessageKey }[];

export type HelpModalTab = (typeof HELP_MODAL_TABS)[number]['value'];

export const QUICK_START_CARDS = [
  { title: 'help.quickstart.workspace.title', description: 'help.quickstart.workspace.description', tip: 'help.quickstart.workspace.tip' },
  { title: 'help.quickstart.pdf.title', description: 'help.quickstart.pdf.description', tip: 'help.quickstart.pdf.tip' },
  { title: 'help.quickstart.math.title', description: 'help.quickstart.math.description', tip: 'help.quickstart.math.tip' },
  { title: 'help.quickstart.zen.title', description: 'help.quickstart.zen.description', tip: 'help.quickstart.zen.tip' },
] as const satisfies readonly { title: MessageKey; description: MessageKey; tip: MessageKey }[];

type ShortcutKey = string | { label: MessageKey };

export interface ShortcutEntry {
  action: MessageKey;
  keys: readonly ShortcutKey[];
  altKeys?: readonly ShortcutKey[];
}

interface ShortcutGroup {
  title: MessageKey;
  items: readonly ShortcutEntry[];
}

const modifier = 'Ctrl/Cmd';

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: 'help.group.navigation',
    items: [
      { action: 'settings.about.shortcut.search', keys: [modifier, 'K'] },
      { action: 'settings.about.shortcut.find', keys: [modifier, 'F'] },
      { action: 'help.shortcut.sidebar', keys: [modifier, '\\'] },
      { action: 'settings.about.shortcut.zen', keys: [modifier, 'Shift', '\\'] },
      { action: 'help.shortcut.export', keys: [modifier, 'E'] },
      { action: 'help.title', keys: ['?'], altKeys: [modifier, '/'] },
      { action: 'settings.about.shortcut.esc', keys: ['Esc'] },
    ],
  },
  {
    title: 'help.group.zoom',
    items: [
      { action: 'settings.about.shortcut.pan', keys: ['Space', { label: 'settings.about.keyDrag' }] },
      { action: 'settings.about.shortcut.zoom', keys: [modifier, { label: 'settings.about.keyWheel' }] },
      { action: 'help.shortcut.zoomIn', keys: ['+'] },
      { action: 'help.shortcut.zoomOut', keys: ['-'] },
      { action: 'help.shortcut.zoomFit', keys: ['0'] },
    ],
  },
  {
    title: 'help.group.editing',
    items: [
      { action: 'settings.about.shortcut.undo', keys: [modifier, 'Z'] },
      { action: 'help.shortcut.redo', keys: [modifier, 'Shift', 'Z'], altKeys: [modifier, 'Y'] },
      { action: 'settings.about.shortcut.copy', keys: [modifier, 'C'] },
      { action: 'settings.about.shortcut.paste', keys: [modifier, 'V'] },
      { action: 'settings.about.shortcut.duplicate', keys: [modifier, 'D'] },
      { action: 'settings.about.shortcut.delete', keys: ['Delete'] },
      { action: 'settings.about.shortcut.note', keys: ['T'] },
      { action: 'settings.about.shortcut.math', keys: ['='] },
    ],
  },
];

interface GestureEntry {
  title: MessageKey;
  trigger: MessageKey;
  description: MessageKey;
}

export const GESTURE_GROUPS: readonly { title: MessageKey; items: readonly GestureEntry[] }[] = [
  {
    title: 'help.group.stylus',
    items: [
      { title: 'help.gesture.wheel.title', trigger: 'help.gesture.wheel.trigger', description: 'help.gesture.wheel.description' },
      { title: 'help.gesture.snap.title', trigger: 'help.gesture.snap.trigger', description: 'help.gesture.snap.description' },
    ],
  },
  {
    title: 'help.group.touch',
    items: [
      { title: 'help.gesture.touch.title', trigger: 'help.gesture.touch.trigger', description: 'help.gesture.touch.description' },
      { title: 'help.gesture.drag.title', trigger: 'help.gesture.drag.trigger', description: 'help.gesture.drag.description' },
    ],
  },
];
