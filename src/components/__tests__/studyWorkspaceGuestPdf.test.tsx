// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { useCollabStore } from '../../store/collabStore';
import { createDockGroup } from '../../store/dockLayout';
import { guestDockStorageKey, resetGuestDockOverride } from '../../store/guestDockLayout';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import * as workspaceModel from '../../store/workspaceModel';
import { openPdfSourceWithWaterfall } from '../../sync/pdfBlobSource';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

vi.mock('../../sync/pdfBlobSource', () => ({ openPdfSourceWithWaterfall: vi.fn() }));
vi.mock('../../pdf/PdfWorkspace', () => ({
  PdfWorkspace: ({ source, readOnly }: { source: { id: string }; readOnly: boolean }) =>
    <div data-testid="pdf-viewer" data-readonly={readOnly}>{source.id}</div>,
}));

afterEach(() => {
  cleanup();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  useInkStore.setState(useInkStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('loads the newly visible PDF when a read-only public share guest switches tabs', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(inkDb.blobs, 'get').mockResolvedValue(undefined);
  const visiblePanes = vi.spyOn(workspaceModel, 'getVisiblePanes');
  const loadPdf = vi.mocked(openPdfSourceWithWaterfall).mockResolvedValue({
    mode: 'bytes', bytes: new Uint8Array([1]), channel: 'direct',
  });
  const first = { ...newDocument('pdf', 'First chapter.pdf', 'guest-pdf-first'), sourceSha256: 'first-hash' };
  const second = { ...newDocument('pdf', 'Second chapter.pdf', 'guest-pdf-second'),
    parentWorkspaceId: first.id, sourceSha256: 'second-hash' };
  const config = workspaceModel.resolveStudyWorkspace(first, [first, second]);
  const group = createDockGroup('chapters', config.resources.filter(({ kind }) => kind === 'pdf')
    .map((resource) => workspaceModel.dockTabForResource(resource, config)));
  const workspace = workspaceModel.withDockLayout(config, group, group.id);
  const doc = { ...first, workspace };
  const documents = [doc, second];
  const shareToken = 'guest-pdf-share';
  const serverUrl = 'https://sync.example.test';
  const share = { serverUrl, shareHeaders: { 'X-InkOS-Share-Token': shareToken } };
  useInkStore.setState({ documents });
  useCollabStore.setState({ mode: 'guest', workspaceId: doc.id, shareToken, serverUrl, permission: 'view' });

  try {
    const view = render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <StudyWorkspaceView doc={doc} documents={documents} readOnly allowedResourceIds={null} />
    </CanvasInteractionProvider>);
    expect((await view.findByTestId('pdf-viewer')).textContent).toBe(first.id);
    expect(visiblePanes).toHaveLastReturnedWith([{ paneId: group.id, resourceId: first.id }]);
    expect(loadPdf).toHaveBeenCalledExactlyOnceWith(share, expect.objectContaining({ docId: first.id, sha256: first.sourceSha256 }));

    const tabs = within(view.getByRole('navigation', { name: '标签' }));
    const firstTab = tabs.getByRole('button', { name: 'First chapter' });
    const secondTab = tabs.getByRole('button', { name: 'Second chapter' });
    expect(firstTab.getAttribute('aria-current')).toBe('page');
    expect(secondTab.tabIndex).toBe(0);

    secondTab.focus();
    fireEvent.keyDown(secondTab, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(firstTab);
    fireEvent.keyDown(firstTab, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(secondTab);

    expect(secondTab.getAttribute('aria-current')).toBe('page');
    const pane = view.getByRole('region', { name: 'Second chapter' });
    expect(secondTab.getAttribute('aria-controls')).toBe(pane.id);
    expect(visiblePanes).toHaveLastReturnedWith([{ paneId: group.id, resourceId: second.id }]);
    const viewer = await view.findByTestId('pdf-viewer');
    expect(viewer.textContent).toBe(second.id);
    expect(viewer.dataset.readonly).toBe('true');
    expect(loadPdf).toHaveBeenLastCalledWith(share, expect.objectContaining({ docId: second.id, sha256: second.sourceSha256 }));
    expect(useInkStore.getState().documents[0].workspace?.dockRoot).toEqual(group);
  } finally {
    cleanup();
    resetGuestDockOverride(guestDockStorageKey(doc.id, shareToken), workspace);
  }
});
