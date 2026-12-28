export type HelpModalTab = 'quickstart' | 'shortcuts' | 'gestures' | 'about';

export interface QuickStartCard {
  id: string;
  title: string;
  badge: string;
  description: string;
  tip: string;
}

export interface ShortcutEntry {
  id: string;
  action: string;
  keys: readonly string[];
  altKeys?: readonly string[];
  note?: string;
}

export interface ShortcutGroup {
  id: string;
  title: string;
  items: readonly ShortcutEntry[];
}

export interface GestureEntry {
  id: string;
  title: string;
  trigger: string;
  description: string;
}

export interface GestureGroup {
  id: string;
  title: string;
  items: readonly GestureEntry[];
}

export const HELP_MODAL_TABS: readonly { value: HelpModalTab; label: string }[] = [
  { value: 'quickstart', label: '快速上手' },
  { value: 'shortcuts', label: '键盘快捷键' },
  { value: 'gestures', label: '手势与触控笔' },
  { value: 'about', label: '关于与许可证' },
];

export const QUICK_START_CARDS: readonly QuickStartCard[] = [
  {
    id: 'workspace-creation',
    title: '创建工作区与导入资料',
    badge: '书架起步',
    description: '在书架点击「新建工作区」开启无限白板，或直接拖入 PDF、DOCX、.inkos 备份与本地文件夹快速整理学习资料。',
    tip: '所有笔记默认保存在本机，无需账号即可离线使用。',
  },
  {
    id: 'pdf-and-canvas',
    title: 'PDF 精读与随页画布',
    badge: '多模态分屏',
    description: '打开 PDF 后可向外拉宽页边留白作草稿纸，或在同屏打开画布与块文档，并建立可悬停预览的双向空间链接。',
    tip: '拖拽工作区标签即可分屏停靠，或将资料弹出到独立窗口。',
  },
  {
    id: 'snap-and-math',
    title: '长按规整图形与 Math Notes',
    badge: '智能书写',
    description: '画完直线、圆、矩形或三角形后停顿约 0.4 秒，笔迹会自动规整为清晰几何图形；写完算式按 = 即可直接求值。',
    tip: '可在「设置 → 触控笔与输入」调节规整延迟与压感曲线。',
  },
  {
    id: 'zen-and-command',
    title: '禅模式与全局搜索',
    badge: '专注工作流',
    description: '按 Ctrl+Shift+\\ 进入无干扰禅模式，按 Ctrl+\\ 收起或展开资料栏；随时按 Ctrl+K 呼出全局搜索与命令面板。',
    tip: '在任意界面按 ? 或 Ctrl+/ 可随时打开本帮助窗口。',
  },
];

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: 'navigation',
    title: '导航与视图',
    items: [
      { id: 'command', action: '打开搜索与命令', keys: ['Ctrl', 'K'] },
      { id: 'search', action: '全文搜索', keys: ['Ctrl', 'F'] },
      { id: 'sidebar', action: '切换工作区资料栏', keys: ['Ctrl', '\\'] },
      { id: 'zen', action: '切换禅模式', keys: ['Ctrl', 'Shift', '\\'] },
      { id: 'export', action: '导出当前文档或工作区', keys: ['Ctrl', 'E'] },
      { id: 'help', action: '打开帮助与快捷键', keys: ['?'], altKeys: ['Ctrl', '/'] },
      { id: 'escape', action: '退出当前模式或取消选择', keys: ['Esc'] },
    ],
  },
  {
    id: 'canvas-zoom',
    title: '画布与缩放',
    items: [
      { id: 'pan', action: '平移画布', keys: ['Space', '拖动'] },
      { id: 'wheel-zoom', action: '缩放画布或文档', keys: ['Ctrl', '滚轮'] },
      { id: 'zoom-in', action: '放大视图', keys: ['+'] },
      { id: 'zoom-out', action: '缩小视图', keys: ['-'] },
      { id: 'zoom-fit', action: '适配视图 / 重置缩放', keys: ['0'] },
    ],
  },
  {
    id: 'edit-notes',
    title: '编辑与笔记',
    items: [
      { id: 'undo', action: '撤销', keys: ['Ctrl', 'Z'] },
      { id: 'redo', action: '重做（也可用 Ctrl + Y）', keys: ['Ctrl', 'Shift', 'Z'] },
      { id: 'copy', action: '复制选中内容', keys: ['Ctrl', 'C'] },
      { id: 'paste', action: '粘贴内容', keys: ['Ctrl', 'V'] },
      { id: 'duplicate', action: '复制选区', keys: ['Ctrl', 'D'] },
      { id: 'delete', action: '删除选中内容', keys: ['Delete'] },
      { id: 'markdown', action: '添加 Markdown 笔记', keys: ['T'] },
      { id: 'math-notes', action: 'Math Notes 求值', keys: ['='] },
    ],
  },
];

export const ALL_KEYBOARD_SHORTCUTS: readonly ShortcutEntry[] = SHORTCUT_GROUPS.flatMap((group) => group.items);

export const GESTURE_GROUPS: readonly GestureGroup[] = [
  {
    id: 'stylus-and-wheel',
    title: '笔轮圆盘与手写笔',
    items: [
      {
        id: 'pen-wheel',
        title: '笔轮圆盘快捷切笔',
        trigger: '轻点笔位 / 再次点击展开参数',
        description: '轻点笔轮或悬浮胶囊上的笔位快速切换笔刷与工具；再次点击当前激活笔位可打开或收起粗细、颜色与预设面板。',
      },
      {
        id: 'hold-to-snap',
        title: '图形长按规整',
        trigger: '绘完停顿 0.4s',
        description: '使用钢笔、圆珠笔或铅笔绘制直线、圆、椭圆、矩形等图形后保持笔尖静止约 400ms，自动规整为精准几何图形并支持轻微磁吸。',
      },
    ],
  },
  {
    id: 'touch-and-drag',
    title: '触控导航与拖拽整理',
    items: [
      {
        id: 'two-finger-pan-zoom',
        title: '双指触控平移与缩放',
        trigger: '双指拖动 / 双指捏合',
        description: '在触控板或触屏上双指拖动平移画布与 PDF 页面，双指捏合平滑缩放；手写笔书写时自动启用手掌防误触。',
      },
      {
        id: 'drag-and-drop',
        title: '拖拽导入与工作区停靠',
        trigger: '拖入文件 / 拖拽标签或卡片',
        description: '将 PDF、DOCX、.inkos 或本地文件夹直接拖入书架或工作区即可导入；拖拽工作区面板标签可分屏停靠，拖拽书架卡片到文件夹可快速归类。',
      },
    ],
  },
];
