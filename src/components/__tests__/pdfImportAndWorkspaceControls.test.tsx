// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { useI18nStore } from '../../i18n';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { ScratchpadExpandTab } from '../CompanionScratchpad';
import { DockGroup } from '../DockGroup';
import { PdfImportDialog, rememberedPdfMode, savePdfMode } from '../PdfImportDialog';
import { toolTip } from '../RadialPenWheel';
import { SettingsModal } from '../SettingsModal';
import { TopBar } from '../TopBar';

const noop = () => undefined;
const pdf = new File(['%PDF-1.7'], 'Research.pdf', { type: 'application/pdf' });

describe('PDF import and distinct workspace controls', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    savePdfMode();
    await inkDb.open();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: noop, removeEventListener: noop }));
  });

  afterEach(async () => {
    cleanup();
    savePdfMode();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.unstubAllGlobals();
  });

  it('renders explained PDF mode cards in a native dialog and supports keyboard navigation and dismissal', () => {
    const choose = vi.fn();
    const close = vi.fn();
    render(<PdfImportDialog files={[pdf]} onChoose={choose} onClose={close} />);

    const dialog = screen.getByRole('dialog', { name: '打开 PDF' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(within(dialog).getByText(pdf.name)).toBeTruthy();
    const quick = within(dialog).getByRole('button', { name: '仅编辑 PDF' });
    const workspace = within(dialog).getByRole('button', { name: '新建工作区' });
    expect(quick.textContent).toContain('一键转为工作区');
    expect(workspace.textContent).toContain('推荐用于多资料学习');
    expect(workspace.textContent).toContain('块文档与随页笔记');
    expect(quick.querySelector('svg')).toBeTruthy();
    expect(workspace.querySelector('svg')).toBeTruthy();

    quick.focus();
    fireEvent.keyDown(quick, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(workspace);
    fireEvent.keyDown(workspace, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(quick);

    fireEvent.click(quick);
    expect(choose).toHaveBeenLastCalledWith('quick-pdf', false);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /记住我的选择/ }));
    fireEvent.click(workspace);
    expect(choose).toHaveBeenLastCalledWith('workspace', true);

    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(close).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('localizes the cards and displays the number of PDFs when opening multiple files', () => {
    useI18nStore.getState().setLanguage('en-US');
    render(<PdfImportDialog files={[pdf, pdf]} onChoose={noop} onClose={noop} />);
    const dialog = screen.getByRole('dialog', { name: 'Open PDF' });
    expect(within(dialog).getByText('2 PDF files')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Edit PDF only' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Create workspace' })).toBeTruthy();
  });

  it('reads, changes, and clears the existing PDF preference in Settings', () => {
    localStorage.setItem('inkos.shelf.pdfImportMode', 'quick-pdf');
    render(<SettingsModal onClose={noop} initialTab="appearance" />);

    const choices = screen.getByRole('radiogroup', { name: 'PDF 默认打开方式' });
    expect(within(choices).getByRole('radio', { name: '仅编辑 PDF', checked: true })).toBeTruthy();
    fireEvent.click(within(choices).getByRole('radio', { name: '新建工作区' }));
    expect(rememberedPdfMode()).toBe('workspace');
    expect(localStorage.getItem('inkos.shelf.pdfImportMode')).toBe('workspace');

    fireEvent.click(within(choices).getByRole('radio', { name: '每次询问' }));
    expect(rememberedPdfMode()).toBeUndefined();
    expect(localStorage.getItem('inkos.shelf.pdfImportMode')).toBeNull();
  });

  it('differentiates new workspace, attach resources, and open-tab controls', () => {
    const base = newDocument('board', '研究工作区', 'ws-controls-test');
    const config = resolveStudyWorkspace(base, [base]);
    const doc = { ...base, workspace: config };
    const group = config.dockRoot;
    if (group?.type !== 'group') throw new Error('Expected a dock group');
    useInkStore.setState({ documents: [doc], openTabIds: [doc.id], activeTabId: doc.id });

    render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <TopBar document={doc} zoom={1} historyTarget={`board:${doc.id}`}
          onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop}
          onAbout={noop} onExport={noop} onCommand={noop} onScratchpad={noop} onAttachResource={noop} />
        <DockGroup workspaceId={doc.id} group={group} resources={config.resources}
          tabDetails={group.tabs.map(() => ({ title: '全局画布' }))}
          focused browseOnly={false} onError={noop}>
          <div />
        </DockGroup>
      </CanvasInteractionProvider>,
    );

    expect(screen.getByRole('button', { name: '新建工作区' }).querySelector('.lucide-folder-plus')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    const attach = screen.getByRole('button', { name: '添加资料到工作区' });
    expect(attach.querySelector('.lucide-file-plus-2, .lucide-file-plus2')).toBeTruthy();
    const openTab = screen.getByRole('button', { name: '打开标签' });
    expect(openTab.querySelector('.lucide-panel-top-open')).toBeTruthy();
    expect(openTab.textContent).toContain('打开标签');
  });

  it('uses the localized companion notes and canvas note card terminology', () => {
    render(<ScratchpadExpandTab onOpen={noop} />);
    expect(screen.getByRole('button', { name: '展开随页笔记' }).textContent).toContain('随页笔记');
    expect(toolTip('clip')).toContain('随页笔记');
    expect(toolTip('note')).toContain('画布笔记卡');
    act(() => useI18nStore.getState().setLanguage('en-US'));
    expect(screen.getByRole('button', { name: 'Expand companion notes' })).toBeTruthy();
  });
});
