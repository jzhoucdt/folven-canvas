// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { convertDocx, type ConvertedDocx } from '../../engine/docxConverter';
import { DocxWorkspace } from '../../docx/DocxWorkspace';
import { loadPdf } from '../../pdf/pdfLoader';
import { useI18nStore } from '../../i18n';
import { PdfWorkspace } from '../../pdf/PdfWorkspace';
import { useCollabStore } from '../../store/collabStore';
import { createDockGroup, listAllTabs } from '../../store/dockLayout';
import { newDocument, relinkDocumentSource } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import * as workspaceModel from '../../store/workspaceModel';
import type { CanvasTargetId, Stroke } from '../../types/ink';
import { sha256Bytes } from '../../utils/folderDropImport';
import { DocumentErrorCard } from '../DocumentErrorCard';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

vi.mock('../../pdf/pdfLoader', () => ({
  loadPdf: vi.fn(),
}));

vi.mock('../../engine/docxConverter', () => ({
  convertDocx: vi.fn(),
  DOCX_PAGE_WIDTH: 794,
  DOCX_PAGE_HEIGHT: 1123,
}));

vi.mock('../../pdf/PdfPageFrame', () => ({
  PdfPageFrame: ({ pageNumber }: { pageNumber: number }) => <div data-testid={`pdf-page-${pageNumber}`}>Page {pageNumber}</div>,
}));

vi.mock('../../canvas/InkCanvas', () => ({
  InkCanvas: ({ targetId }: { targetId: string }) => <div data-testid={`ink-canvas-${targetId}`} />,
}));

const noop = () => undefined;

function fakePdfProxy(numPages = 1) {
  return {
    numPages,
    getPage: vi.fn().mockResolvedValue({
      getViewport: () => ({ width: 612, height: 792 }),
      cleanup: vi.fn(),
    }),
    destroy: vi.fn().mockResolvedValue(undefined),
  };
}

function makePasswordError(code = 1): Error & { code: number } {
  const err = new Error(code === 2 ? 'Incorrect Password' : 'No password given') as Error & { code: number };
  err.name = 'PasswordException';
  err.code = code;
  return err;
}

function makeLoadTask(promise: Promise<unknown>) {
  return {
    promise,
    destroy: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof loadPdf>;
}

beforeEach(async () => {
  useI18nStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  await inkDb.open();
  await Promise.all([inkDb.documents.clear(), inkDb.blobs.clear(), inkDb.kv.clear()]);
});

afterEach(() => {
  cleanup();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  useInkStore.setState(useInkStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(loadPdf).mockReset();
  vi.mocked(convertDocx).mockReset();
});

describe('DocumentErrorCard', () => {
  it('renders an accessible alert card with LiquidSurface icon badge, retry, relink, and inline password unlock', () => {
    const onRetry = vi.fn();
    const onRelink = vi.fn();
    const onSubmit = vi.fn();

    const view = render(
      <DocumentErrorCard
        title="PDF 精读"
        message="这份 PDF 需要密码，请解锁后继续阅读。"
        onRetry={onRetry}
        onRelink={onRelink}
        passwordPrompt={{
          resetKey: 'doc-1',
          error: '密码不正确，请重试',
          onSubmit,
        }}
      />,
    );

    const alert = view.getByRole('alert');
    expect(alert.querySelector('.lg-control.document-error-badge')).not.toBeNull();
    expect(alert.textContent).toContain('PDF 精读');
    expect(alert.textContent).toContain('密码不正确，请重试');
    expect(alert.textContent).toContain('重新关联将保留已有批注与阅读进度');

    const input = view.getByPlaceholderText('输入 PDF 密码') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'secret-123' } });
    fireEvent.click(view.getByRole('button', { name: '解锁 PDF' }));
    expect(onSubmit).toHaveBeenCalledWith('secret-123');
    expect(input.value).toBe('');

    fireEvent.click(view.getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    fireEvent.click(view.getByRole('button', { name: '重新关联文件' }));
    expect(onRelink).toHaveBeenCalledTimes(1);
  });

  it('hides relink button and helper copy when onRelink is omitted', () => {
    const view = render(
      <DocumentErrorCard
        title="DOCX 精读"
        message="无法打开 DOCX，请重新选择文件。"
        onRetry={noop}
      />,
    );
    expect(view.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(view.queryByRole('button', { name: '重新关联文件' })).toBeNull();
    expect(view.queryByText('重新关联将保留已有批注与阅读进度')).toBeNull();
  });
});

describe('PdfWorkspace recovery', () => {
  it('retries failed PDF load with loading spinner and renders on success', async () => {
    let attempt = 0;
    let resolveSecond!: (value: unknown) => void;
    vi.mocked(loadPdf).mockImplementation(() => {
      attempt += 1;
      if (attempt === 1) return makeLoadTask(Promise.reject(new Error('Corrupt PDF')));
      return makeLoadTask(new Promise((resolve) => { resolveSecond = resolve; }));
    });

    const onRetry = vi.fn();
    const onRelink = vi.fn();
    const source = { id: 'pdf-retry-1', name: 'paper.pdf', bytes: new Uint8Array([1, 2, 3]) };
    const view = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onRetry={onRetry} onRelink={onRelink} />
      </CanvasInteractionProvider>,
    );

    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('无法打开 PDF，请重新选择文件。');
    expect(view.getByRole('button', { name: '重新关联文件' })).toBeTruthy();

    fireEvent.click(view.getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(view.getByRole('status', { name: '正在打开 PDF' })).toBeTruthy();

    await waitFor(() => {
      expect(resolveSecond).toBeDefined();
    });
    await act(async () => {
      resolveSecond(fakePdfProxy(1));
    });
    expect(await view.findByTestId('pdf-page-1')).toBeTruthy();
    expect(attempt).toBe(2);
  });

  it('handles PasswordException with wrong password feedback, successful unlock, and clears password on doc change', async () => {
    vi.mocked(loadPdf).mockImplementation((_input, password) => {
      if (!password) return makeLoadTask(Promise.reject(makePasswordError(1)));
      if (password !== 'open-sesame') return makeLoadTask(Promise.reject(makePasswordError(2)));
      return makeLoadTask(Promise.resolve(fakePdfProxy(1)));
    });

    const sourceA = { id: 'pdf-locked-a', name: 'locked-a.pdf', bytes: new Uint8Array([4, 5, 6]) };
    const view = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <PdfWorkspace source={sourceA} zoom={1} setZoom={noop} registerFit={noop} onRelink={noop} />
      </CanvasInteractionProvider>,
    );

    expect(await view.findByRole('alert', undefined, { timeout: 5000 })).toBeTruthy();
    const input = view.getByPlaceholderText('输入 PDF 密码');
    fireEvent.change(input, { target: { value: 'wrong-pw' } });
    fireEvent.click(view.getByRole('button', { name: '解锁 PDF' }));

    await waitFor(
      () => {
        expect(view.getByRole('alert').textContent).toContain('密码不正确，请重试');
      },
      { timeout: 5000 },
    );

    fireEvent.change(view.getByPlaceholderText('输入 PDF 密码'), { target: { value: 'open-sesame' } });
    fireEvent.click(view.getByRole('button', { name: '解锁 PDF' }));

    expect(await view.findByTestId('pdf-page-1', undefined, { timeout: 5000 })).toBeTruthy();
    expect(vi.mocked(loadPdf)).toHaveBeenLastCalledWith(expect.any(Uint8Array), 'open-sesame');

    // Switching to another PDF must NOT reuse the previous document's password.
    const sourceB = { id: 'pdf-locked-b', name: 'locked-b.pdf', bytes: new Uint8Array([7, 8, 9]) };
    view.rerender(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <PdfWorkspace source={sourceB} zoom={1} setZoom={noop} registerFit={noop} onRelink={noop} />
      </CanvasInteractionProvider>,
    );

    await waitFor(() => {
      expect(view.getByRole('alert').textContent).toContain('这份 PDF 需要密码');
    });
    expect(vi.mocked(loadPdf)).toHaveBeenLastCalledWith(expect.any(Uint8Array), undefined);
  });

  it('keeps retry and inline PDF unlock in readOnly mode while hiding relink', async () => {
    vi.mocked(loadPdf).mockImplementation((_input, password) => {
      if (password === 'viewer-ok') return makeLoadTask(Promise.resolve(fakePdfProxy(1)));
      return makeLoadTask(Promise.reject(makePasswordError(1)));
    });

    const source = { id: 'pdf-readonly-1', name: 'shared.pdf', bytes: new Uint8Array([9, 9, 9]) };
    const view = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onRelink={noop} readOnly />
      </CanvasInteractionProvider>,
    );

    await view.findByRole('alert');
    expect(view.queryByRole('button', { name: '重新关联文件' })).toBeNull();
    expect(view.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(view.getByRole('button', { name: '解锁 PDF' })).toBeTruthy();

    fireEvent.change(view.getByPlaceholderText('输入 PDF 密码'), { target: { value: 'viewer-ok' } });
    fireEvent.click(view.getByRole('button', { name: '解锁 PDF' }));

    expect(await view.findByTestId('pdf-page-1')).toBeTruthy();
  });
});

describe('DocxWorkspace recovery', () => {
  it('supports retry with spinner and relink in editable mode, and hides relink in readOnly mode', async () => {
    let attempt = 0;
    let resolveSecond!: (value: ConvertedDocx) => void;
    vi.mocked(convertDocx).mockImplementation(() => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error('Invalid DOCX'));
      return new Promise<ConvertedDocx>((resolve) => { resolveSecond = resolve; });
    });

    const onRetry = vi.fn();
    const onRelink = vi.fn();
    const source = { id: 'docx-1', name: 'notes.docx', sha256: 'docx-sha-1', bytes: new Uint8Array([1, 2]) };
    const view = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <DocxWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onRetry={onRetry} onRelink={onRelink} />
      </CanvasInteractionProvider>,
    );

    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('无法打开 DOCX，请重新选择文件。');
    fireEvent.click(view.getByRole('button', { name: '重新关联文件' }));
    expect(onRelink).toHaveBeenCalledTimes(1);

    // Switch to readOnly: relink should be hidden while retry stays visible.
    view.rerender(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <DocxWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onRetry={onRetry} onRelink={onRelink} readOnly />
      </CanvasInteractionProvider>,
    );
    expect(view.queryByRole('button', { name: '重新关联文件' })).toBeNull();
    expect(view.getByRole('button', { name: '重试' })).toBeTruthy();

    fireEvent.click(view.getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(view.getByRole('status', { name: '正在打开 DOCX' })).toBeTruthy();

    await act(async () => {
      resolveSecond({ pages: ['<p>Recovered DOCX</p>'], warnings: [] });
    });
    expect(await view.findByText('Recovered DOCX')).toBeTruthy();
  });
});

describe('relinkDocumentSource and StudyWorkspaceView missing-source recovery', () => {
  it('relinkDocumentSource stores blob and updates sourceSha256 while preserving doc ID, readingState, dock tabs, and annotations', async () => {
    const basePdf = newDocument('pdf', 'Lecture.pdf', 'doc-relink-1');
    const pdfDoc = {
      ...basePdf,
      readingState: { ...basePdf.readingState, page: 4, zoom: 1.5, scrollY: 420, cameraX: 12, cameraY: 34 },
    };
    const config = workspaceModel.resolveStudyWorkspace(pdfDoc, [pdfDoc]);
    const workspaceDoc = { ...pdfDoc, workspace: config };
    await inkDb.documents.put(workspaceDoc);

    const targetId: CanvasTargetId = `pdf-page:${workspaceDoc.id}:4`;
    const annotation: Stroke = {
      id: 'stroke-keep-1',
      targetId,
      layerId: 'base',
      brush: {
        id: 'pen-default',
        name: '钢笔',
        kind: 'fountain',
        color: '#111827',
        size: 2,
        opacity: 1,
        smoothing: 0.5,
      },
      points: [
        { x: 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
        { x: 40, y: 40, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
      ],
      bbox: { minX: 10, minY: 10, maxX: 40, maxY: 40 },
      cluster_id: null,
      dirty: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    useInkStore.setState({
      documents: [workspaceDoc],
      strokesByTarget: { [targetId]: [annotation] },
    });

    const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]); // %PDF-1.7
    const file = new File([bytes], 'Lecture-fixed.pdf', { type: 'application/pdf' });
    const expectedHash = await sha256Bytes(bytes.buffer);
    const tabsBefore = listAllTabs(workspaceDoc.workspace.dockRoot);

    const hash = await relinkDocumentSource(workspaceDoc.id, file);

    expect(hash).toBe(expectedHash);
    const storedBlob = await inkDb.blobs.get(expectedHash);
    expect(storedBlob?.sha256).toBe(expectedHash);

    const updated = useInkStore.getState().documents.find((d) => d.id === workspaceDoc.id)!;
    expect(updated.id).toBe(workspaceDoc.id);
    expect(updated.sourceSha256).toBe(expectedHash);
    expect(updated.readingState).toEqual(workspaceDoc.readingState);
    expect(listAllTabs(updated.workspace!.dockRoot!)).toEqual(tabsBefore);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([annotation]);
  });

  it('renders DocumentErrorCard for missing-source panes, supports scoped relink in editable mode, and hides relink in readOnly and previewing modes', async () => {
    vi.mocked(loadPdf).mockImplementation(() => makeLoadTask(Promise.resolve(fakePdfProxy(1))));

    const missingPdf = newDocument('pdf', 'Missing.pdf', 'missing-pdf-1');
    const config = workspaceModel.resolveStudyWorkspace(missingPdf, [missingPdf]);
    const group = createDockGroup('main-pane', config.resources
      .filter(({ kind }) => kind === 'pdf')
      .map((resource) => workspaceModel.dockTabForResource(resource, config)));
    const workspace = workspaceModel.withDockLayout(config, group, group.id);
    const rootDoc = { ...missingPdf, workspace };
    await inkDb.documents.put(rootDoc);
    useInkStore.setState({ documents: [rootDoc] });

    // Read-only mode: retry is visible, relink is hidden.
    const readOnlyView = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <StudyWorkspaceView doc={rootDoc} documents={[rootDoc]} readOnly />
      </CanvasInteractionProvider>,
    );
    expect(readOnlyView.getByRole('alert').textContent).toContain('找不到文档源文件');
    expect(readOnlyView.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(readOnlyView.queryByRole('button', { name: '重新关联文件' })).toBeNull();
    readOnlyView.unmount();

    // Previewing (Time Machine preview) mode: relink is hidden even when not readOnly.
    useInkStore.setState({
      documents: [rootDoc],
      timeMachinePreview: {
        workspaceId: rootDoc.id,
        snapshot: {
          id: 'snap-1',
          workspaceId: rootDoc.id,
          label: '备份',
          reason: 'manual',
          createdAt: Date.now(),
        },
        showDiff: false,
      } as unknown as ReturnType<typeof useInkStore.getState>['timeMachinePreview'],
    });
    const previewView = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <StudyWorkspaceView doc={rootDoc} documents={[rootDoc]} />
      </CanvasInteractionProvider>,
    );
    expect(previewView.getByRole('alert').textContent).toContain('找不到文档源文件');
    expect(previewView.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(previewView.queryByRole('button', { name: '重新关联文件' })).toBeNull();
    previewView.unmount();

    // Editable mode: relink opens a .pdf-scoped file picker, saves blob, and renders in place.
    useInkStore.setState({ documents: [rootDoc], timeMachinePreview: null });
    let capturedAccept = '';
    const replacementBytes = new Uint8Array([37, 80, 68, 70, 45, 50]);
    const replacementFile = new File([replacementBytes], 'recovered.pdf', { type: 'application/pdf' });
    Object.defineProperty(replacementFile, 'arrayBuffer', {
      value: () => Promise.resolve(replacementBytes.buffer.slice(0)),
      configurable: true,
    });
    const expectedHash = await sha256Bytes(replacementBytes.buffer);
    const originalGetBlob = inkDb.blobs.get.bind(inkDb.blobs);
    vi.spyOn(inkDb.blobs, 'get').mockImplementation((async (key: string) => {
      const stored = await originalGetBlob(key);
      if (stored && key === expectedHash) return { sha256: key, blob: replacementFile };
      return stored;
    }) as typeof inkDb.blobs.get);
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      capturedAccept = this.accept;
      Object.defineProperty(this, 'files', { value: [replacementFile], configurable: true });
      this.dispatchEvent(new Event('change'));
    });

    function LiveWorkspace() {
      const documents = useInkStore((state) => state.documents);
      const current = documents.find((d) => d.id === rootDoc.id) ?? rootDoc;
      return (
        <CanvasInteractionProvider onOpenPdf={noop}>
          <StudyWorkspaceView doc={current} documents={documents} />
        </CanvasInteractionProvider>
      );
    }

    const editableView = render(<LiveWorkspace />);
    expect(editableView.getByRole('alert').textContent).toContain('找不到文档源文件');
    fireEvent.click(editableView.getByRole('button', { name: '重新关联文件' }));

    await waitFor(() => {
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });
    expect(capturedAccept).toContain('.pdf');
    expect(capturedAccept).not.toContain('.docx');

    await waitFor(() => {
      const updated = useInkStore.getState().documents.find((d) => d.id === rootDoc.id);
      expect(updated?.sourceSha256).toBe(expectedHash);
    });
    await waitFor(() => {
      const pane = editableView.container.querySelector('.study-pane-content');
      expect(editableView.queryByTestId('pdf-page-1'), pane?.innerHTML ?? 'NO PANE').not.toBeNull();
    }, { timeout: 2500 });
  });
});
