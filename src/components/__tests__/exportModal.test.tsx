// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InkDocument } from '../../types/ink';
import { useInkStore } from '../../store/useInkStore';
import { ExportModal } from '../ExportModal';
import exportModalCss from '../exportModal.css?raw';

const { exportDocumentsMock, downloadExportMock } = vi.hoisted(() => ({
  exportDocumentsMock: vi.fn(),
  downloadExportMock: vi.fn(),
}));

vi.mock('../Dialog', () => ({
  Dialog: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div data-testid="mock-dialog" className={className}>
      <div className="ink-dialog-body">{children}</div>
    </div>
  ),
}));

vi.mock('../../export/exportEngine', () => ({
  exportDocuments: exportDocumentsMock,
  downloadExport: downloadExportMock,
}));

function makePdfDocument(): InkDocument {
  return {
    id: 'doc-pdf-1',
    title: 'Linear Algebra Notes',
    kind: 'pdf',
    pageCount: 12,
    createdAt: 1,
    updatedAt: 1,
  } as InkDocument;
}

beforeEach(() => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ isSharedWorkspace: false, allowForkExport: true });
  exportDocumentsMock.mockReset();
  downloadExportMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ExportModal layout, busy state, and flex-scroll rules', () => {
  it('renders header, body, and footer as direct children of .export-form with fieldset inside .export-body', () => {
    const doc = makePdfDocument();
    const onClose = vi.fn();

    const { container } = render(
      <ExportModal
        documents={[doc]}
        focused={{ kind: 'pdf', ownerDoc: doc, rootDoc: doc, targetId: `pdf-page:${doc.id}:1`, livePage: 1, resource: null }}
        onClose={onClose}
      />,
    );

    const form = container.querySelector('form.export-form');
    expect(form).not.toBeNull();

    const directChildren = Array.from(form!.children);
    const header = container.querySelector('header.export-header');
    const body = container.querySelector('div.export-body');
    const footer = container.querySelector('footer.export-footer');
    const fieldset = container.querySelector('fieldset.export-fieldset');

    expect(header).not.toBeNull();
    expect(body).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(fieldset).not.toBeNull();

    expect(directChildren).toEqual([header, body, footer]);
    expect(fieldset!.parentElement).toBe(body);
    expect(fieldset!.contains(header)).toBe(false);
    expect(fieldset!.contains(footer)).toBe(false);
    expect(fieldset!.querySelector('.export-mode-grid')).not.toBeNull();
  });

  it('disables both the close button and body controls while busy and renders progress ribbon as a direct child of .export-form', async () => {
    let resolveExport!: (file: { name: string; blob: Blob }) => void;
    exportDocumentsMock.mockImplementation(
      () => new Promise<{ name: string; blob: Blob }>((resolve) => {
        resolveExport = resolve;
      }),
    );

    const doc = makePdfDocument();
    const onClose = vi.fn();

    const { container } = render(
      <ExportModal
        documents={[doc]}
        focused={{ kind: 'pdf', ownerDoc: doc, rootDoc: doc, targetId: `pdf-page:${doc.id}:1`, livePage: 1, resource: null }}
        onClose={onClose}
      />,
    );

    const form = container.querySelector('form.export-form')!;
    const closeBtn = screen.getByRole('button', { name: '关闭' }) as HTMLButtonElement;
    const cancelBtn = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement;
    const submitBtn = container.querySelector('button.export-submit') as HTMLButtonElement;
    const fieldset = container.querySelector('fieldset.export-fieldset') as HTMLFieldSetElement;
    const modeCard = container.querySelector('button.export-mode-card') as HTMLButtonElement;
    const switches = screen.getAllByRole('switch') as HTMLButtonElement[];

    expect(closeBtn.disabled).toBe(false);
    expect(fieldset.disabled).toBe(false);
    expect(modeCard.matches(':disabled')).toBe(false);

    await act(async () => {
      fireEvent.submit(form);
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });

    const ribbon = container.querySelector('.export-progress-ribbon');
    expect(ribbon).not.toBeNull();
    expect(ribbon!.parentElement).toBe(form);
    expect(Array.from(form.children)).toEqual([
      container.querySelector('header.export-header'),
      container.querySelector('div.export-body'),
      ribbon,
      container.querySelector('footer.export-footer'),
    ]);

    expect(closeBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(fieldset.disabled).toBe(true);
    expect(modeCard.matches(':disabled')).toBe(true);
    for (const sw of switches) {
      expect(sw.disabled).toBe(true);
    }

    await act(async () => {
      resolveExport({ name: 'test.pdf', blob: new Blob(['pdf']) });
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });

    expect(downloadExportMock).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('preserves the !exportAllowed fallback dialog without a form or fieldset', () => {
    useInkStore.setState({ isSharedWorkspace: true, allowForkExport: false });
    const doc = makePdfDocument();

    const { container } = render(<ExportModal documents={[doc]} onClose={vi.fn()} />);

    expect(container.querySelector('form.export-form')).toBeNull();
    expect(container.querySelector('fieldset.export-fieldset')).toBeNull();
    const body = container.querySelector('.export-body');
    expect(body).not.toBeNull();
    expect(screen.getByRole('status').textContent).toContain('房主已关闭另存与导出');
  });

  it('defines clean flex-scroll CSS rules without overflow: hidden on .export-fieldset', () => {
    const dialogBodyAndFormMatch = /\.ink-export-dialog\s+\.ink-dialog-body,\s*\.export-form\s*\{([^}]*)\}/.exec(exportModalCss);
    expect(dialogBodyAndFormMatch).not.toBeNull();
    const wrapperBlock = dialogBodyAndFormMatch![1];
    expect(wrapperBlock).toContain('display: flex;');
    expect(wrapperBlock).toContain('flex: 1 1 auto;');
    expect(wrapperBlock).toContain('flex-direction: column;');
    expect(wrapperBlock).toContain('min-height: 0;');
    expect(wrapperBlock).toContain('overflow: hidden;');

    const bodyMatch = /\.export-body\s*\{([^}]*)\}/.exec(exportModalCss);
    expect(bodyMatch).not.toBeNull();
    const bodyBlock = bodyMatch![1];
    expect(bodyBlock).toContain('flex: 1 1 auto;');
    expect(bodyBlock).toContain('min-height: 0;');
    expect(bodyBlock).toContain('overflow-y: auto;');

    const fieldsetMatch = /\.export-fieldset\s*\{([^}]*)\}/.exec(exportModalCss);
    expect(fieldsetMatch).not.toBeNull();
    const fieldsetBlock = fieldsetMatch![1];
    expect(fieldsetBlock).toContain('display: flex;');
    expect(fieldsetBlock).toContain('flex-direction: column;');
    expect(fieldsetBlock).toContain('gap: 16px;');
    expect(fieldsetBlock).not.toContain('overflow: hidden');
  });
});
