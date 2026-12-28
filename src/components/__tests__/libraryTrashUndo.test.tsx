// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument } from '../../types/ink';
import { LibraryView, type LibraryFilter } from '../LibraryView';

const noop = () => undefined;

describe('LibraryView trash undo snackbar', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let docA: InkDocument;
  let docB: InkDocument;
  let filter: LibraryFilter;
  const onFilter = vi.fn((next: LibraryFilter) => { filter = next; });
  const onExport = vi.fn();

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    docA = newDocument('board', '微积分笔记', 'calc-notes');
    docB = newDocument('board', '线代笔记', 'linalg-notes');
    filter = { kind: 'all' };
    onFilter.mockClear();
    onExport.mockClear();
    await inkDb.documents.bulkPut([docA, docB]);
    useInkStore.setState({ documents: [docA, docB], folders: [], libraryReady: true });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(() => root.unmount());
    await inkDb.delete();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render() {
    await act(async () => {
      root.render(
        <CanvasInteractionProvider onOpenPdf={noop}>
          <LibraryView filter={filter} onFilter={onFilter} onOpen={noop} onExport={onExport} onSync={noop} onCloudAuth={noop} />
        </CanvasInteractionProvider>,
      );
    });
  }

  function button(label: string) {
    const match = [...mount.querySelectorAll<HTMLButtonElement>('button'), ...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label);
    expect(match, `button ${label}`).toBeDefined();
    return match!;
  }

  it('shows an undo snackbar after trashing a single document and restores it on Undo', async () => {
    await render();

    await act(() => button('文档操作 微积分笔记').click());
    await act(() => button('移到回收站').click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();
    });
    const toast = mount.querySelector('.lib-trash-undo-toast')!;
    expect(toast.getAttribute('role')).toBe('status');
    expect(toast.textContent).toContain('微积分笔记');
    expect(useInkStore.getState().documents.find((d) => d.id === docA.id)?.trashedAt).not.toBeNull();

    await act(() => button('撤销').click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(useInkStore.getState().documents.find((d) => d.id === docA.id)?.trashedAt).toBeNull();
      expect(mount.querySelector('.lib-trash-undo-toast')).toBeNull();
    });
  });

  it('shows an undo snackbar after batch trashing and restores all affected documents on Undo', async () => {
    await render();

    await act(() => button('选择').click());
    await act(() => {
      const cards = mount.querySelectorAll<HTMLButtonElement>('.ink-library-workspace-card button.lib-card-main, .ink-library-workspace-card > button');
      for (const card of cards) card.click();
    });

    // Batch bar separates Close from destructive Delete with a visual divider
    expect(mount.querySelector('.lib-batch-bar .lib-batch-bar-divider')).not.toBeNull();

    await act(() => button('删除').click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();
    });
    const toast = mount.querySelector('.lib-trash-undo-toast')!;
    expect(toast.textContent).toContain('2 份文档');
    expect(useInkStore.getState().documents.every((d) => d.trashedAt !== null)).toBe(true);

    await act(() => button('撤销').click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(useInkStore.getState().documents.every((d) => d.trashedAt === null)).toBe(true);
      expect(mount.querySelector('.lib-trash-undo-toast')).toBeNull();
    });
  });

  it('auto-dismisses after 5 seconds and pauses countdown on hover and keyboard focus', async () => {
    vi.useFakeTimers();
    await render();

    await act(() => button('文档操作 微积分笔记').click());
    await act(async () => {
      button('移到回收站').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Flush microtasks for Dexie/updateDocument
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const toast = mount.querySelector<HTMLElement>('.lib-trash-undo-toast');
    expect(toast).not.toBeNull();

    // Advance 3s, then hover to pause
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();

    await act(() => {
      toast!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(toast!.getAttribute('data-paused')).toBe('true');

    // Waiting 6 seconds while hovered must NOT dismiss
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();

    // Mouse leave resumes remaining ~2s countdown; focus pauses again
    await act(() => {
      toast!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(toast!.getAttribute('data-paused')).toBeNull();

    const undoBtn = button('撤销');
    await act(() => {
      undoBtn.focus();
      undoBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(toast!.getAttribute('data-paused')).toBe('true');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();

    // Blurring outside the toast resumes and dismisses after remaining time
    await act(() => {
      undoBtn.blur();
      undoBtn.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(mount.querySelector('.lib-trash-undo-toast')).toBeNull();
  });
});
