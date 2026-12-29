// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
});
