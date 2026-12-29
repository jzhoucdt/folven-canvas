// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { InkDocument } from '../../types/ink';
import { ScratchpadExpandTab } from '../CompanionScratchpad';
import { DockGroup } from '../DockGroup';
import { LibraryView } from '../LibraryView';
import { PdfImportDialog, rememberedPdfMode, savePdfMode } from '../PdfImportDialog';
import { toolLabels, toolTips } from '../RadialPenWheel';
import { SettingsModal } from '../SettingsModal';
import { TopBar } from '../TopBar';

vi.mock('../Dialog', () => ({
  Dialog: ({ children, title }: { children: ReactNode; title: string }) => (
    <div role="dialog" aria-label={title}>{children}</div>
  ),
}));

const noop = () => undefined;

function sampleWorkspace(): InkDocument {
  const base = newDocument('board', '研究工作区', 'ws-controls-test');
  return { ...base, workspace: resolveStudyWorkspace(base, [base]) };
}

describe('PDF import choice cards, settings, terminology, and distinct workspace controls', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    await inkDb.delete();
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    mount.remove();
    localStorage.clear();
    await useInkStore.getState().flushPersistence();
    vi.unstubAllGlobals();
  });

  it('renders two explained choice cards with previews, keyboard navigation, and persistence in PdfImportDialog', async () => {
    const onChoose = vi.fn();
    const onClose = vi.fn();
    const file = new File(['%PDF-1.4'], '2026_研究综述.pdf', { type: 'application/pdf' });

    await act(() => root.render(<PdfImportDialog files={[file]} onChoose={onChoose} onClose={onClose} />));

    expect(mount.textContent).toContain('2026_研究综述.pdf');
    const quickCard = mount.querySelector<HTMLButtonElement>('button[data-pdf-mode="quick-pdf"]')!;
    const workspaceCard = mount.querySelector<HTMLButtonElement>('button[data-pdf-mode="workspace"]')!;
    expect(quickCard).not.toBeNull();
    expect(workspaceCard).not.toBeNull();

    expect(quickCard.textContent).toContain('仅编辑 PDF');
    expect(quickCard.textContent).toContain('随时可一键转为工作区');
    expect(quickCard.querySelector('svg')).not.toBeNull();

    expect(workspaceCard.textContent).toContain('新建工作区');
    expect(workspaceCard.textContent).toContain('推荐用于多资料学习');
    expect(workspaceCard.textContent).toContain('随页笔记');
    expect(workspaceCard.textContent).toContain('块文档');
    expect(workspaceCard.querySelector('svg')).not.toBeNull();

    // Keyboard arrow navigation between choice cards
    quickCard.focus();
    expect(document.activeElement).toBe(quickCard);
    await act(() => {
      quickCard.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(workspaceCard);
    await act(() => {
      workspaceCard.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(quickCard);

    // Remember checkbox + choose mode
    const rememberBox = mount.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
    expect(rememberBox.getAttribute('aria-checked')).toBe('false');
    await act(() => rememberBox.click());
    expect(rememberBox.getAttribute('aria-checked')).toBe('true');

    await act(() => workspaceCard.click());
    expect(onChoose).toHaveBeenCalledWith('workspace', true);

    // Escape dismisses dialog
    await act(() => {
      workspaceCard.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Persistence key remains inkos.shelf.pdfImportMode
    expect(savePdfMode('quick-pdf')).toBe(true);
    expect(localStorage.getItem('inkos.shelf.pdfImportMode')).toBe('quick-pdf');
    expect(rememberedPdfMode()).toBe('quick-pdf');
  });

  it('exposes PDF import default setting in SettingsModal and removes unlabeled RotateCcw button from LibraryView', async () => {
    savePdfMode('quick-pdf');
    await act(() => root.render(<SettingsModal onClose={noop} />));

    const pdfModeGroup = mount.querySelector('[aria-label="PDF 默认打开方式"]')!;
    expect(pdfModeGroup).not.toBeNull();
    const option = (label: string) => Array.from(pdfModeGroup.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === label)!;

    expect(option('仅编辑 PDF').getAttribute('aria-checked') ?? option('仅编辑 PDF').getAttribute('aria-pressed')).toBe('true');

    await act(() => option('新建工作区').click());
    expect(rememberedPdfMode()).toBe('workspace');
    expect(localStorage.getItem('inkos.shelf.pdfImportMode')).toBe('workspace');

    await act(() => option('每次询问').click());
    expect(rememberedPdfMode()).toBeUndefined();
    expect(localStorage.getItem('inkos.shelf.pdfImportMode')).toBeNull();

    // LibraryView no longer renders the unlabeled RotateCcw reset button
    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop} />
      </CanvasInteractionProvider>,
    ));
    expect(mount.querySelector('button[aria-label="重置 PDF 打开方式"]')).toBeNull();
  });

  it('differentiates the three creation controls across TopBar and DockGroup', async () => {
    const doc = sampleWorkspace();
    useInkStore.setState({ documents: [doc], openTabIds: [doc.id], activeTabId: doc.id });

    await act(() => root.render(
      <TopBar document={doc} zoom={1} historyTarget={`board:${doc.id}`}
        onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop}
        onAbout={noop} onExport={noop} onCommand={noop} onScratchpad={noop} onAttachResource={noop} />,
    ));

    const newWorkspaceBtn = mount.querySelector<HTMLButtonElement>('button[aria-label="新建工作区"]')!;
    expect(newWorkspaceBtn).not.toBeNull();

    // Left: FolderPlus, not bare Plus
    expect(newWorkspaceBtn.querySelector('svg.lucide-folder-plus')).not.toBeNull();
    expect(newWorkspaceBtn.querySelector('svg.lucide-plus')).toBeNull();

    // Right: streamlined capsule has no bare Plus; 添加资料到工作区 lives in 更多操作 with FilePlus2
    const rightCapsule = mount.querySelector('.ws-capsule-right')!;
    expect(rightCapsule.querySelector('svg.lucide-plus')).toBeNull();
    const moreBtn = mount.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!;
    await act(() => moreBtn.click());
    const addMaterialMenuItem = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-menu-item]'))
      .find((btn) => btn.textContent?.includes('添加资料到工作区'));
    expect(addMaterialMenuItem).toBeTruthy();
    expect(addMaterialMenuItem!.querySelector('svg.lucide-file-plus-2, svg.lucide-file-plus2')).not.toBeNull();
    expect(addMaterialMenuItem!.querySelector('svg.lucide-plus')).toBeNull();

    // DockGroup: distinct tab-plus icon + visible 打开标签 cue
    const group = doc.workspace?.dockRoot;
    if (!group || group.type !== 'group') throw new Error('Expected dock group');
    await act(() => root.render(
      <DockGroup workspaceId={doc.id} group={group} resources={doc.workspace!.resources}
        tabDetails={group.tabs.map(() => ({ title: '全局画布' }))}
        focused browseOnly={false} onError={noop}>
        <div />
      </DockGroup>,
    ));

    const openTabBtn = mount.querySelector<HTMLButtonElement>('button[aria-label="打开标签"]')!;
    expect(openTabBtn).not.toBeNull();
    expect(openTabBtn.querySelector('svg.lucide-plus')).toBeNull();
    expect(openTabBtn.textContent).toContain('打开标签');
  });

  it('unifies companion notes terminology to 随页笔记 and clarifies 画布笔记卡', async () => {
    expect(toolTips.clip).toContain('随页笔记');
    expect(toolTips.clip).not.toContain('伴生笔记区');
    expect(toolLabels.note).toBe('画布笔记卡');
    expect(toolTips.note).toContain('画布笔记卡');

    await act(() => root.render(<ScratchpadExpandTab onOpen={noop} />));
    const expandBtn = mount.querySelector<HTMLButtonElement>('button[aria-label="展开随页笔记"]')!;
    expect(expandBtn).not.toBeNull();
    expect(expandBtn.textContent).toContain('随页笔记');
  });
});
