// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlockQuoteLayer } from '../../blocknote/blockWorkspace';
import { BlockQuoteCard } from '../../canvas/BlockQuoteCard';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { emptySelection } from '../../canvas/geometry';
import { InkOSDB, openGuestInkDb } from '../../db/inkDb';
import { useInkStore } from '../../store/useInkStore';
import { clearEntityImageUrlCache, maxCachedUrls } from '../../sync/clipBlobStorage';
import type {
  BBox, CanvasImage, DocRefCard, InkDocument, InkSelection, MarkdownNote, PdfClipCard, WorkspaceResource,
} from '../../types/ink';
import { MarkdownNoteLayer } from '../MarkdownNoteLayer';
import { SpatialLinkContext } from '../spatialLinkContext';

const noop = () => undefined;

function makeDoc(id: string, title: string): InkDocument {
  return {
    id,
    title,
    kind: 'board',
    folderId: null,
    tags: [],
    starred: false,
    pinned: false,
    trashedAt: null,
    coverDataUrl: null,
    sourceSha256: null,
    pageCount: 1,
    syncState: 'local-only',
    readingState: { page: 1, scrollY: 0, zoom: 1, cameraX: 0, cameraY: 0, scratchpadOpen: false, scratchpadSplitRatio: 0.5 },
    lastOpenedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeNote(id: string, x: number, y: number, content = 'Hello $x^2$'): MarkdownNote {
  return {
    id, targetId: 'board:virt', x, y, width: 220, height: 60,
    content, fontSize: 15, collapsed: false, createdAt: 1, updatedAt: 1,
  };
}

function makeImage(id: string, x: number, y: number, hash?: string): CanvasImage {
  return {
    id, targetId: 'board:virt', x, y, width: 160, height: 120, createdAt: 1,
    imageDataUrl: hash ? '' : 'data:image/png;base64,AQID',
    ...(hash ? { imageSha256: hash, imageMime: 'image/png', imageBytes: 3 } : {}),
  };
}

function makeClip(id: string, x: number, y: number, hash?: string): PdfClipCard {
  return {
    id, targetId: 'board:virt', x, y, width: 160, height: 120, createdAt: 1,
    imageDataUrl: hash ? '' : 'data:image/png;base64,AQID',
    ...(hash ? { imageSha256: hash, imageMime: 'image/png', imageBytes: 3 } : {}),
    sourceDocId: 'pdf-1', sourcePage: 1, sourceRect: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
  };
}

function makeDocRef(id: string, docId: string, x: number, y: number): DocRefCard {
  return {
    id, targetId: 'board:virt', docId, titleSnapshot: `Snapshot ${docId}`,
    x, y, width: 200, height: 160, previewHeight: 120, createdAt: 1, updatedAt: 1,
  };
}

describe('mixed-media canvas layer virtualization and cleanup', () => {
  const initialDocs = useInkStore.getState().documents;

  beforeEach(() => {
    useInkStore.setState({ documents: [makeDoc('doc-a', 'Alpha Doc'), makeDoc('doc-b', 'Beta Doc')] });
  });

  afterEach(() => {
    cleanup();
    clearEntityImageUrlCache();
    useInkStore.setState({ documents: initialDocs });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('disconnects ResizeObserver and removes document.fonts listener when an offscreen MarkdownCard unmounts', () => {
    let activeObservers = 0;
    const disconnectSpy = vi.fn(() => { activeObservers--; });
    const observeSpy = vi.fn(() => { activeObservers++; });
    class FakeResizeObserver {
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    let activeFontListeners = 0;
    const addFontListener = vi.fn(() => { activeFontListeners++; });
    const removeFontListener = vi.fn(() => { activeFontListeners--; });
    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { addEventListener: addFontListener, removeEventListener: removeFontListener },
    });

    try {
      const noteA = makeNote('note-a', 0, 0);
      const noteB = makeNote('note-b', 4000, 4000);
      const paper = { pattern: 'ruled' as const, tone: 'white' as const, spacing: 28, opacity: 1 };

      const { rerender } = render(
        <MarkdownNoteLayer
          objects={{ ...emptySelection, notes: [noteA, noteB] }}
          interactive={false} readOnly paper={paper}
          onNoteUpdate={noop} onClipUpdate={noop}
        />,
      );
      expect(activeObservers).toBe(2);
      expect(activeFontListeners).toBe(2);

      // Simulate culling noteB offscreen
      rerender(
        <MarkdownNoteLayer
          objects={{ ...emptySelection, notes: [noteA] }}
          interactive={false} readOnly paper={paper}
          onNoteUpdate={noop} onClipUpdate={noop}
        />,
      );
      expect(activeObservers).toBe(1);
      expect(activeFontListeners).toBe(1);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(removeFontListener).toHaveBeenCalledTimes(1);

      // Unmount remaining note
      rerender(
        <MarkdownNoteLayer
          objects={emptySelection}
          interactive={false} readOnly paper={paper}
          onNoteUpdate={noop} onClipUpdate={noop}
        />,
      );
      expect(activeObservers).toBe(0);
      expect(activeFontListeners).toBe(0);
    } finally {
      if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
      else Reflect.deleteProperty(document, 'fonts');
    }
  });

  it('notifies onGestureActiveChange when a card drag starts and finishes', () => {
    const onGestureActiveChange = vi.fn();
    const onImageUpdate = vi.fn();
    const image = makeImage('img-drag', 20, 20);
    const objects: InkSelection = { ...emptySelection, images: [image] };

    const { container } = render(
      <MarkdownNoteLayer
        objects={objects} interactive zoom={1}
        onNoteUpdate={noop} onClipUpdate={noop} onImageUpdate={onImageUpdate}
        onGestureActiveChange={onGestureActiveChange}
      />,
    );

    const figure = container.querySelector<HTMLElement>('.ink-canvas-image')!;
    figure.setPointerCapture = vi.fn();
    fireEvent.pointerDown(figure, { button: 0, pointerId: 7, clientX: 20, clientY: 20 });
    expect(onGestureActiveChange).toHaveBeenCalledWith('img-drag', true);

    fireEvent.pointerMove(figure, { pointerId: 7, clientX: 60, clientY: 50 });
    fireEvent.pointerUp(figure, { pointerId: 7, clientX: 60, clientY: 50 });
    expect(onGestureActiveChange).toHaveBeenCalledWith('img-drag', false);
    expect(onImageUpdate).toHaveBeenCalledWith('img-drag', { x: 60, y: 50 });
  });

  it('resolves DocumentReferenceCard titles via O(1) map and updates when the target doc changes', () => {
    const docRefA = makeDocRef('ref-a', 'doc-a', 0, 0);
    const docRefB = makeDocRef('ref-b', 'doc-b', 240, 0);
    const objects: InkSelection = { ...emptySelection, docRefs: [docRefA, docRefB] };

    const { container } = render(
      <MarkdownNoteLayer
        objects={objects} interactive={false} readOnly
        onNoteUpdate={noop} onClipUpdate={noop}
      />,
    );
    expect(container.textContent).toContain('Alpha Doc');
    expect(container.textContent).toContain('Beta Doc');

    // Updating doc-a updates ref-a while keeping doc-b intact
    act(() => {
      useInkStore.setState({
        documents: [makeDoc('doc-a', 'Alpha Renamed'), useInkStore.getState().documents[1]],
      });
    });
    expect(container.textContent).toContain('Alpha Renamed');
    expect(container.textContent).toContain('Beta Doc');
  });

  it('wraps MarkdownNoteLayer, BlockQuoteLayer, and BlockQuoteCard in React.memo', () => {
    const reactMemo = Symbol.for('react.memo');
    expect((MarkdownNoteLayer as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemo);
    expect((BlockQuoteLayer as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemo);
    expect((BlockQuoteCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemo);
  });

  it('culls offscreen BlockQuoteLayer cards and pins actively dragged and search-focused cards', () => {
    const targetId = 'board:quotes' as const;
    const resources: WorkspaceResource[] = [
      { id: 'canvas-1', kind: 'canvas', label: 'Board', targetId, createdAt: 1 },
      {
        id: 'blockdoc-1',
        kind: 'blockdoc',
        label: 'Study Notes',
        createdAt: 1,
        blockDoc: {
          blocks: [
            { id: 'b-vis', type: 'paragraph', text: 'Visible paragraph' },
            { id: 'b-math', type: 'math', text: 'E = mc^2' },
            { id: 'b-far', type: 'paragraph', text: 'Far offscreen paragraph' },
          ],
          quoteCards: [
            { id: 'q-vis', blockId: 'b-vis', canvasResourceId: 'canvas-1', targetId, bounds: { x: 40, y: 40, width: 200, height: 120 } },
            // Math card starts at x=-500 with stored width 320, but math maxWidth=620 reaches x=120 (inside worldBounds minX=0)
            { id: 'q-math', blockId: 'b-math', canvasResourceId: 'canvas-1', targetId, bounds: { x: -500, y: 40, width: 320, height: 120 } },
            { id: 'q-far', blockId: 'b-far', canvasResourceId: 'canvas-1', targetId, bounds: { x: 5000, y: 5000, width: 200, height: 120 } },
          ],
        },
      },
    ];
    const linkContext = {
      workspaceId: 'ws-1',
      resources,
      allDocs: [],
      jumpToLink: vi.fn(async () => undefined),
      jumpToAnchor: vi.fn(async () => undefined),
      linkRegion: vi.fn(),
    };

    const renderQuotes = (worldBounds: BBox, pinnedBounds?: BBox, zoom = 1) => (
      <CanvasInteractionProvider onOpenPdf={noop}>
        <SpatialLinkContext.Provider value={linkContext}>
          <BlockQuoteLayer targetId={targetId} readOnly={false} zoom={zoom}
            worldBounds={worldBounds} pinnedBounds={pinnedBounds} />
        </SpatialLinkContext.Provider>
      </CanvasInteractionProvider>
    );

    const { container, rerender } = render(renderQuotes({ minX: 0, minY: 0, maxX: 800, maxY: 600 }));
    const mountedIds = () => Array.from(container.querySelectorAll<HTMLElement>('.block-quote-card')).map((el) => el.dataset.cardId);

    expect(mountedIds()).toEqual(['q-vis', 'q-math']);

    // Start dragging q-vis, then pan far away: q-vis stays pinned while dragged
    const header = container.querySelector<HTMLElement>('[data-card-id="q-vis"] header')!;
    header.setPointerCapture = vi.fn();
    fireEvent.pointerDown(header, { button: 0, pointerId: 3, clientX: 50, clientY: 50 });

    rerender(renderQuotes({ minX: 2000, minY: 2000, maxX: 2800, maxY: 2600 }));
    expect(mountedIds()).toEqual(['q-vis']);

    // Release drag: q-vis unmounts now that it is offscreen and no longer dragged
    fireEvent.pointerUp(header, { pointerId: 3, clientX: 50, clientY: 50 });
    expect(mountedIds()).toEqual([]);

    // Search focus pinnedBounds intersecting q-far keeps q-far mounted
    rerender(renderQuotes(
      { minX: 0, minY: 0, maxX: 800, maxY: 600 },
      { minX: 5010, minY: 5010, maxX: 5100, maxY: 5080 },
    ));
    expect(mountedIds()).toEqual(['q-vis', 'q-math', 'q-far']);
  });

  it('releases clipBlobStorage leases on offscreen unmount and evicts URLs past maxCachedUrls', async () => {
    const db = new InkOSDB('MixedMediaVirtualizationBlobTest');
    await db.open();
    const roomDb = openGuestInkDb();
    await roomDb.db.open();
    roomDb.activate();

    let nextUrlId = 0;
    const createObjectURL = vi.fn(() => `blob:virt-${++nextUrlId}`);
    const revokeObjectURL = vi.fn();
    const TestURL = class extends URL {};
    Object.defineProperties(TestURL, {
      createObjectURL: { value: createObjectURL },
      revokeObjectURL: { value: revokeObjectURL },
    });
    vi.stubGlobal('URL', TestURL);

    try {
      const total = maxCachedUrls + 10;
      const hashes = Array.from({ length: total }, (_, index) => index.toString(16).padStart(64, '0'));
      await roomDb.db.blobs.bulkPut(
        hashes.map((sha256, index) => ({ sha256, blob: new Blob([new Uint8Array([index & 0xff, 1, 2])], { type: 'image/png' }) })),
      );

      const entities = hashes.map((hash, index) => (index % 2 === 0
        ? makeImage(`img-${index}`, index * 300, 0, hash)
        : makeClip(`clip-${index}`, index * 300, 0, hash)));

      const sliceSelection = (start: number, count: number): InkSelection => {
        const windowItems = entities.slice(start, start + count);
        return {
          ...emptySelection,
          images: windowItems.filter((item): item is CanvasImage => !('sourceDocId' in item)),
          clips: windowItems.filter((item): item is PdfClipCard => 'sourceDocId' in item),
        };
      };

      const { rerender, container } = render(
        <MarkdownNoteLayer objects={sliceSelection(0, 20)} interactive={false} readOnly
          onNoteUpdate={noop} onClipUpdate={noop} />,
      );

      for (let start = 0; start < total; start += 20) {
        const batch = sliceSelection(start, 20);
        const expectedImgs = batch.images.length + batch.clips.length;
        rerender(
          <MarkdownNoteLayer objects={batch} interactive={false} readOnly
            onNoteUpdate={noop} onClipUpdate={noop} />,
        );
        await waitFor(() => {
          expect(container.querySelectorAll('.ink-object img')).toHaveLength(expectedImgs);
        });
      }

      // Visiting maxCachedUrls + 10 unique blobs while unmounting offscreen cards must evict >= 10 zero-reference URLs
      expect(createObjectURL).toHaveBeenCalledTimes(total);
      expect(revokeObjectURL.mock.calls.length).toBeGreaterThanOrEqual(total - maxCachedUrls);

      // Panning back to the very first evicted batch reloads cleanly from local IndexedDB
      const firstBatch = sliceSelection(0, 4);
      rerender(
        <MarkdownNoteLayer objects={firstBatch} interactive={false} readOnly
          onNoteUpdate={noop} onClipUpdate={noop} />,
      );
      await waitFor(() => {
        expect(container.querySelectorAll('.ink-object img')).toHaveLength(4);
      });
    } finally {
      cleanup();
      clearEntityImageUrlCache();
      await roomDb.dispose();
      await db.delete();
    }
  }, 15000);
});
