// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportDocuments } from '../../export/exportEngine';
import { useCollabStore } from '../../store/collabStore';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument } from '../../types/ink';
import { ExportModal } from '../ExportModal';
import exportModalCss from '../exportModal.css?raw';

vi.mock('../Dialog', () => ({
  Dialog: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}><div className="ink-dialog-body">{children}</div></div>
  ),
}));

vi.mock('../../export/exportEngine', () => ({
  exportDocuments: vi.fn(),
  downloadExport: vi.fn(),
}));

function makeDocument(): InkDocument {
  return {
    id: 'export-layout-test', title: 'Export layout', kind: 'pdf', pageCount: 2,
    createdAt: 1, updatedAt: 1,
  } as InkDocument;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useCollabStore.setState(useCollabStore.getInitialState(), true);
});

describe('ExportModal flex scrolling', () => {
  it('keeps header, scrollable options, and footer as form siblings', () => {
    const { container } = render(<ExportModal documents={[makeDocument()]} onClose={vi.fn()} />);
    const form = container.querySelector('form.export-form')!;
    const header = container.querySelector('header.export-header')!;
    const body = container.querySelector('div.export-body')!;
    const footer = container.querySelector('footer.export-footer')!;
    const fieldset = container.querySelector('fieldset.export-fieldset')!;

    expect(Array.from(form.children)).toEqual([header, body, footer]);
    expect(fieldset.parentElement).toBe(body);
    expect(fieldset.contains(header)).toBe(false);
    expect(fieldset.contains(footer)).toBe(false);
  });

  it('defines a bounded flex form with a vertically scrollable options body', () => {
    expect(exportModalCss).toMatch(/\.ink-export-dialog \.ink-dialog-body,\s*\.export-form\s*\{[^}]*flex: 1 1 auto;[^}]*overflow: hidden;/s);
    expect(exportModalCss).toMatch(/\.export-body\s*\{[^}]*flex: 1 1 auto;[^}]*overflow-y: auto;/s);
    expect(exportModalCss).toMatch(/\.export-fieldset\s*\{[^}]*display: flex;[^}]*gap: 16px;/s);
  });

  it('keeps the normal export form available to the owner when guest export is disabled', () => {
    useInkStore.setState({ isSharedWorkspace: true, allowForkExport: false });
    useCollabStore.setState({ mode: 'owner' });

    const { getByRole, queryByText } = render(<ExportModal documents={[makeDocument()]} onClose={vi.fn()} />);

    expect(getByRole('button', { name: '导出' })).toBeTruthy();
    expect(queryByText('房主已关闭另存与导出。')).toBeNull();
  });

  it('continues blocking guests when export is disabled by the owner', () => {
    useInkStore.setState({ isSharedWorkspace: true, allowForkExport: false });
    useCollabStore.setState({ mode: 'guest' });

    const { getByRole, queryByRole } = render(<ExportModal documents={[makeDocument()]} onClose={vi.fn()} />);

    expect(getByRole('status').textContent).toContain('房主已关闭另存与导出。');
    expect(queryByRole('button', { name: '导出' })).toBeNull();
  });

  it('wires AbortSignal and progress updates and cancels cleanly without showing an error', async () => {
    let capturedSignal: AbortSignal | undefined;
    let reportProgress: ((p: number) => void) | undefined;
    vi.mocked(exportDocuments).mockImplementation((_docs, opts) => new Promise((_resolve, reject) => {
      capturedSignal = opts.signal;
      reportProgress = opts.onProgress;
      opts.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    }));

    const { getByRole, getAllByRole, queryByRole } = render(<ExportModal documents={[makeDocument()]} onClose={vi.fn()} />);
    fireEvent.click(getByRole('button', { name: '导出' }));

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    reportProgress?.(0.45);
    await waitFor(() => expect(getByRole('status').textContent).toContain('45%'));

    fireEvent.click(getAllByRole('button', { name: '取消导出' })[1]);
    await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
    await waitFor(() => expect(queryByRole('alert')).toBeNull());
  });
});
