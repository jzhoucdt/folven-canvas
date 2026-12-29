// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../canvas/canvasInteraction';
import { InkCanvas } from '../canvas/InkCanvas';
import { inkDb } from '../db/inkDb';
import { DocxWorkspace } from '../docx/DocxWorkspace';
import { ImageWorkspace } from '../image/ImageWorkspace';
import { PdfThumbnailGrid } from '../pdf/PdfThumbnailGrid';
import { PdfWorkspace } from '../pdf/PdfWorkspace';
import { useInkStore } from '../store/useInkStore';
import type { WorkspaceResource } from '../types/ink';

vi.mock('../engine/docxConverter', async (importOriginal) => ({
  ...await importOriginal<typeof import('../engine/docxConverter')>(),
  convertDocx: async () => ({ pages: ['<p>Document content</p>'], warnings: [] }),
}));

vi.mock('../pdf/pdfLoader', () => ({
  loadPdf: () => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: async () => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 640 * scale, height: 360 * scale }),
        cleanup: () => undefined,
      }),
    }),
    destroy: async () => undefined,
  }),
}));

const noop = () => undefined;
const readerProps = { zoom: 1, setZoom: noop, registerFit: noop, readOnly: true, isFocusedPane: false, embeddedInMultiPane: true };

describe('views without ResizeObserver', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', undefined);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sizes InkCanvas on mount and on window resize', () => {
    const { container } = render(<CanvasInteractionProvider onOpenPdf={noop}>
      <InkCanvas targetId="board:test-ro" paper={{ pattern: 'blank', tone: 'auto', spacing: 24, opacity: 1 }} zoom={1} />
    </CanvasInteractionProvider>);
    const canvas = container.querySelector('canvas.ink-paper-canvas');
    expect(canvas).toHaveProperty('width', 800);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
    fireEvent(window, new Event('resize'));
    expect(canvas).toHaveProperty('width', 640);
  });

  it('renders a loaded DOCX viewport', async () => {
    const source = { id: 'compat-docx', name: 'Compatibility.docx', bytes: new Uint8Array() };
    render(<CanvasInteractionProvider onOpenPdf={noop}>
      <DocxWorkspace {...readerProps} source={source} />
    </CanvasInteractionProvider>);
    expect(await screen.findByText('Document content')).toBeTruthy();
  });

  it('lays out PDF thumbnails on mount and on window resize', () => {
    const pdf = { numPages: 0 } as PDFDocumentProxy;
    const { container } = render(<PdfThumbnailGrid
      pdf={pdf} pages={[{ id: 1, paper: 'blank' }]} currentPage={1} annotated={new Set()}
      concurrency={1} onClose={noop} onJump={noop}
    />);
    const grid = container.querySelector<HTMLElement>('.pdf-thumbnail-grid');
    expect(grid?.style.gridTemplateColumns).toBe('repeat(3, minmax(0, 1fr))');
    expect(grid?.querySelectorAll('button')).toHaveLength(1);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
    fireEvent(window, new Event('resize'));
    expect(grid?.style.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))');
  });

  it('fits an image on mount and on window resize', async () => {
    const resource: WorkspaceResource = {
      id: 'compat-img', kind: 'image', label: 'Compatibility image', blobId: 'a'.repeat(64), createdAt: 1,
    };
    const size = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:compat-img';
      static revokeObjectURL = noop;
    });
    await inkDb.blobs.put({ sha256: resource.blobId!, blob: new Blob(['image']) });
    try {
      const { unmount } = render(<ImageWorkspace workspaceId="compat-images" paneId="p0" resource={resource} />);
      const image = await screen.findByAltText(resource.label);
      Object.defineProperties(image, { naturalWidth: { value: 800 }, naturalHeight: { value: 400 } });
      fireEvent.load(image);
      expect(image.parentElement?.style.width).toBe('768px');
      size.mockReturnValue(new DOMRect(0, 0, 400, 600));
      fireEvent(window, new Event('resize'));
      expect(image.parentElement?.style.width).toBe('384px');
      unmount();
    } finally {
      await inkDb.blobs.delete(resource.blobId!);
    }
  });

  it('renders a loaded PDF viewport', async () => {
    const source = { id: 'compat-pdf', name: 'Compatibility.pdf', bytes: new Uint8Array() };
    render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfWorkspace {...readerProps} source={source} onOpen={noop} />
    </CanvasInteractionProvider>);
    expect(await screen.findByLabelText('PDF 阅读区')).toBeTruthy();
    expect(screen.getByLabelText('第 1 页')).toBeTruthy();
  });
});
