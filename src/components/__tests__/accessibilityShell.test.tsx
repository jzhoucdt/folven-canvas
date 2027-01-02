// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { initializeI18n, useI18n, useI18nStore } from '../../i18n';
import { useDocumentTitle } from '../../runtime/useDocumentTitle';
import { getLibraryFilterTitle, type LibraryFilter } from '../LibraryView';
import { announceLiveMessage, LiveAnnouncer } from '../LiveAnnouncer';
import markdownNoteStyles from '../markdownNoteLayer.css?raw';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('keeps the active page title when the locale changes and restores the app name on exit', () => {
  const stop = initializeI18n();
  try {
    function Page({ filter, title }: { filter: LibraryFilter; title?: string }) {
      const { t } = useI18n();
      useDocumentTitle(title ?? getLibraryFilterTitle(filter, [], t));
      return null;
    }
    const view = render(<Page filter={{ kind: 'recent' }} />);
    expect(document.title).toBe('最近打开 · 素幅 · Folven Canvas');
    act(() => useI18nStore.getState().setLanguage('en-US'));
    expect(document.title).toBe('Recent · Folven Canvas');

    view.rerender(<Page filter={{ kind: 'recent' }} title="  线性代数  " />);
    expect(document.title).toBe('线性代数 · Folven Canvas');
    act(() => useI18nStore.getState().setLanguage('zh-CN'));
    expect(document.title).toBe('线性代数 · 素幅 · Folven Canvas');
    view.unmount();
    expect(document.title).toBe('素幅 · Folven Canvas');
  } finally {
    stop();
  }
});

it('announces repeated canvas notifications and assertive errors in their own live regions', () => {
  vi.useFakeTimers();
  function Notify() {
    const { notify } = useCanvasInteraction();
    return <button type="button" onClick={() => notify('Workspace saved')}>Save</button>;
  }
  render(<>
    <LiveAnnouncer />
    <CanvasInteractionProvider onOpenPdf={vi.fn()}><Notify /></CanvasInteractionProvider>
  </>);
  const button = screen.getByRole('button', { name: 'Save' });
  const status = screen.getByRole('status');
  const alert = screen.getByRole('alert');
  expect(status.textContent).toBe('');
  expect(alert.textContent).toBe('');
  fireEvent.click(button);
  expect(status.textContent).toBe('Workspace saved');
  fireEvent.click(button);
  expect(status.textContent).toBe('');
  act(() => { vi.advanceTimersByTime(20); });
  expect(status.textContent).toBe('Workspace saved');
  act(() => announceLiveMessage('Unable to synchronize', 'assertive'));
  expect(alert.textContent).toBe('Unable to synchronize');
});

it('disables image loading shimmer for reduced motion', () => {
  expect(markdownNoteStyles).toMatch(
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.ink-image-state\.is-loading::before\s*\{\s*animation:\s*none/,
  );
});
