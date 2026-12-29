// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { t } from '../../i18n';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument } from '../../types/ink';
import { LibraryView, type LibraryFilter } from '../LibraryView';

const noop = () => undefined;

describe('LibraryView trash undo snackbar', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let docs: InkDocument[];
  let filter: LibraryFilter;
  const onFilter = vi.fn((next: LibraryFilter) => { filter = next; });
  const onExport = vi.fn();

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    docs = [newDocument('board', '微积分笔记', 'calc-notes'), newDocument('board', '线代笔记', 'linalg-notes')];
    filter = { kind: 'all' };
    onFilter.mockClear();
    onExport.mockClear();
    await inkDb.documents.bulkPut(docs);
    useInkStore.setState({ documents: docs, folders: [], libraryReady: true });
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
    await act(async () => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <LibraryView filter={filter} onFilter={onFilter} onOpen={noop} onExport={onExport} onSync={noop} onCloudAuth={noop} />
      </CanvasInteractionProvider>,
    ));
  }

  function button(label: string) {
    const match = [...mount.querySelectorAll<HTMLButtonElement>('button'), ...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label);
    expect(match, `button ${label}`).toBeDefined();
    return match!;
  }

  it('undoes a single-document trash action', async () => {
    await render();
    await act(() => button(t('library.card.actionsAria', { title: docs[0].title })).click());
    await act(() => button(t('library.card.moveToTrash')).click());
    await vi.waitFor(() => expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull());
    expect(mount.querySelector('.lib-trash-undo-toast')?.textContent).toContain(docs[0].title);
    expect(useInkStore.getState().documents.find((doc) => doc.id === docs[0].id)?.trashedAt).not.toBeNull();

    await act(() => button(t('library.trashUndo.action')).click());
    await vi.waitFor(() => expect(useInkStore.getState().documents.find((doc) => doc.id === docs[0].id)?.trashedAt).toBeNull());
    await vi.waitFor(() => expect(mount.querySelector('.lib-trash-undo-toast')).toBeNull());
  });

  it('undoes a batch trash action and dismisses the snackbar after five seconds', async () => {
    await render();
    await act(() => button(t('library.select')).click());
    await act(() => {
      const cards = mount.querySelectorAll<HTMLButtonElement>('.ink-library-workspace-card button.lib-card-main, .ink-library-workspace-card > button');
      for (const card of cards) card.click();
    });
    expect(mount.querySelector('.lib-batch-bar .lib-batch-bar-divider')).not.toBeNull();

    await act(() => button(t('app.delete')).click());
    await vi.waitFor(() => expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull());
    expect(mount.querySelector('.lib-trash-undo-toast')?.textContent).toContain('2');
    expect(useInkStore.getState().documents.every((doc) => doc.trashedAt !== null)).toBe(true);
    await act(() => button(t('library.trashUndo.action')).click());
    await vi.waitFor(() => expect(useInkStore.getState().documents.every((doc) => doc.trashedAt === null)).toBe(true));
    await vi.waitFor(() => expect(mount.querySelector('.lib-trash-undo-toast')).toBeNull());

    vi.useFakeTimers();
    await act(() => button(t('library.card.actionsAria', { title: docs[0].title })).click());
    await act(async () => {
      button(t('library.card.moveToTrash')).click();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(mount.querySelector('.lib-trash-undo-toast')).toBeNull();
  });

  it('pauses the five-second countdown while the snackbar is hovered or focused', async () => {
    vi.useFakeTimers();
    await render();
    await act(() => button(t('library.card.actionsAria', { title: docs[0].title })).click());
    await act(async () => {
      button(t('library.card.moveToTrash')).click();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
    });
    const toast = mount.querySelector<HTMLElement>('.lib-trash-undo-toast');
    expect(toast).not.toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await act(() => toast!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect(toast!.getAttribute('data-paused')).toBe('true');
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();

    await act(() => toast!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
    const undo = button(t('library.trashUndo.action'));
    await act(() => {
      undo.focus();
      undo.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(toast!.getAttribute('data-paused')).toBe('true');
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(mount.querySelector('.lib-trash-undo-toast')).not.toBeNull();

    await act(() => {
      undo.blur();
      undo.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(mount.querySelector('.lib-trash-undo-toast')).toBeNull();
  });
});
