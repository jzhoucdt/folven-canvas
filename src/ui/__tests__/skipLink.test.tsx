// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { LibraryView } from '../../components/LibraryView';
import { SharedWorkspaceView } from '../../components/SharedWorkspaceView';
import { inkDb } from '../../db/inkDb';
import { useCollabStore } from '../../store/collabStore';
import { flushLibrary, newDocument, openTab } from '../../store/library';
import { useTransferStore } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import { prepareGuestCollabRoom } from '../../sync/collabBridge';
import { fetchShareInfo, type ShareBootstrap, type ShareInfo } from '../../sync/collabClient';
import { fetchShareSkeletonBundle } from '../../sync/shareBundle';
import { SkipLink } from '../SkipLink';

vi.mock('../../sync/collabClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/collabClient')>(),
  fetchShareInfo: vi.fn(),
  unlockShare: vi.fn(),
}));
vi.mock('../../sync/collabBridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/collabBridge')>(),
  prepareGuestCollabRoom: vi.fn(),
}));
vi.mock('../../sync/shareBundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/shareBundle')>(),
  fetchShareSkeletonBundle: vi.fn(),
}));
vi.mock('../../components/StudyWorkspaceView', () => ({
  StudyWorkspaceView: () => (
    <div data-testid="study-workspace">
      <button type="button">画布操作</button>
    </div>
  ),
}));
vi.mock('../../components/FloatingPenBox', () => ({
  FloatingPenBox: () => <div data-testid="pen-box" />,
}));

const noop = () => undefined;
const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const shareToken = 'skip-link-room-token-12345';
const shareServerUrl = 'https://sync.example.test';
const sharedDoc = newDocument('pdf', '共享微积分笔记', 'doc-shared-skip');
sharedDoc.pageCount = 3;
const participant = { clientId: 'host', nickname: '房主', color: '#3b82f6', role: 'owner' as const };
const roomInfo: ShareInfo = {
  shareId: 'share-skip-1',
  workspaceId: sharedDoc.id,
  title: sharedDoc.title,
  permission: 'view',
  allowMathOcr: false,
  requiresPassword: false,
  unlocked: true,
  expiresAt: null,
  activeCount: 1,
  participants: [participant],
};
const roomBootstrap: ShareBootstrap = {
  share: {
    id: roomInfo.shareId,
    workspaceId: sharedDoc.id,
    permission: 'view',
    allowMathOcr: false,
    hasPassword: false,
    expiresAt: null,
    activeCount: 1,
  },
  cursor: 1,
  workspace: sharedDoc,
  documents: [sharedDoc],
  strokes: [],
  notes: [],
  clips: [],
  images: [],
  spatialLinks: [],
  blobHashes: [],
  participants: [participant],
};

function firstFocusableElement(container: ParentNode): HTMLElement | null {
  return container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
}

describe('SkipLink primitive and shell integration (WCAG 2.2 SC 2.4.1)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    useTransferStore.getState().resetTransferStore();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: noop, removeEventListener: noop }));
    vi.mocked(fetchShareInfo).mockResolvedValue(roomInfo);
    vi.mocked(fetchShareSkeletonBundle).mockImplementation(async (_server, _token, _session, _signal, { onSnapshot }) => {
      await onSnapshot(roomBootstrap);
      return { cursor: roomBootstrap.cursor, source: 'bootstrap', skeleton: false };
    });
    vi.mocked(prepareGuestCollabRoom).mockImplementation(async ({ bootstrap, token, onSnapshotReady }) => {
      useCollabStore.setState({
        mode: 'guest',
        shareToken: token,
        shareId: bootstrap.share.id,
        workspaceId: bootstrap.workspace.id,
        permission: bootstrap.share.permission,
        participants: bootstrap.participants,
        connectionStatus: 'connected',
      });
      useInkStore.setState({ documents: bootstrap.documents });
      onSnapshotReady?.();
      return {
        leave: vi.fn(),
        connect: vi.fn(),
        applyIncremental: vi.fn(async () => undefined),
        replaceBootstrap: vi.fn(async () => undefined),
        hydrateTargetChunk: vi.fn(async () => undefined),
        applyMetaChunk: vi.fn(async () => undefined),
      };
    });
  });

  afterEach(async () => {
    cleanup();
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('renders a visually hidden anchor by default, transfers focus to #main-content, and preserves URL hash', () => {
    window.history.replaceState(null, '', '/#existing-route');
    render(
      <div>
        <SkipLink />
        <header><button type="button">工具栏按钮</button></header>
        <main id="main-content" tabIndex={-1}>
          <button type="button">正文按钮</button>
        </main>
      </div>,
    );

    const link = screen.getByRole('link', { name: '跳到主要内容' });
    expect(link.getAttribute('href')).toBe('#main-content');
    expect(link.className).toContain('sr-only');
    expect(link.className).toContain('focus:not-sr-only');
    expect(link.className).toContain('focus:z-[120]');
    expect(link.hasAttribute('data-no-drag')).toBe(true);

    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(clickEvent);

    expect(clickEvent.defaultPrevented).toBe(true);
    expect(window.location.hash).toBe('#existing-route');
    expect(document.activeElement).toBe(document.getElementById('main-content'));
  });

  it('supports custom label and targetId (with or without #) and handles missing targets safely', () => {
    render(
      <div>
        <SkipLink targetId="#custom-stage" label="Skip to workspace" />
        <div id="custom-stage" tabIndex={-1} />
      </div>,
    );
    const link = screen.getByRole('link', { name: 'Skip to workspace' });
    expect(link.getAttribute('href')).toBe('#custom-stage');
    fireEvent.click(link);
    expect(document.activeElement).toBe(document.getElementById('custom-stage'));

    cleanup();
    render(<SkipLink targetId="non-existent-id" />);
    expect(() => fireEvent.click(screen.getByRole('link', { name: '跳到主要内容' }))).not.toThrow();
  });

  it('LibraryView exposes a single <main id="main-content"> after sidebar/topbar and focuses it via SkipLink', () => {
    const doc = newDocument('board', '书架画布', 'doc-lib-1');
    useInkStore.setState({ documents: [doc], libraryReady: true });

    const { container } = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop} />
      </CanvasInteractionProvider>,
    );

    const mains = container.querySelectorAll('main');
    const targets = container.querySelectorAll('#main-content');
    expect(mains).toHaveLength(1);
    expect(targets).toHaveLength(1);
    expect(mains[0]).toBe(targets[0]);
    expect(mains[0]?.getAttribute('tabindex')).toBe('-1');

    const skipLink = screen.getByRole('link', { name: '跳到主要内容' });
    expect(firstFocusableElement(container)).toBe(skipLink);

    const sidebar = container.querySelector('#library-sidebar')!;
    const topbar = container.querySelector('header.lib-floating-topbar')!;
    expect(Boolean(sidebar.compareDocumentPosition(mains[0]!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(topbar.compareDocumentPosition(mains[0]!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(mains[0]);
    expect(window.location.hash).toBe('');
  });

  it('App library view eliminates nested <main> landmarks and focuses #main-content without mutating hash', async () => {
    const { container } = render(<App />);
    await waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true));

    expect(container.querySelectorAll('main')).toHaveLength(1);
    expect(container.querySelectorAll('#main-content')).toHaveLength(1);
    expect(container.querySelectorAll('a.fv-skip-link')).toHaveLength(1);

    const skipLink = screen.getByRole('link', { name: '跳到主要内容' });
    expect(firstFocusableElement(container)).toBe(skipLink);

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(container.querySelector('main#main-content'));
    expect(window.location.hash).toBe('');
  });

  it('App workspace shell renders SkipLink before TopBar and focuses single <main id="main-content">', async () => {
    const doc = newDocument('board', '工作区测试', 'doc-ws-skip');
    await inkDb.documents.put(doc);

    const { container } = render(<App />);
    await waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true));
    openTab(doc.id);
    await waitFor(() => expect(container.querySelector('header.ink-top-bar')).not.toBeNull());

    const mains = container.querySelectorAll('main');
    const targets = container.querySelectorAll('#main-content');
    expect(mains).toHaveLength(1);
    expect(targets).toHaveLength(1);
    expect(mains[0]).toBe(targets[0]);
    expect(mains[0]?.getAttribute('tabindex')).toBe('-1');
    expect(container.querySelectorAll('a.fv-skip-link')).toHaveLength(1);

    const skipLink = screen.getByRole('link', { name: '跳到主要内容' });
    const topBar = container.querySelector('header.ink-top-bar')!;
    expect(firstFocusableElement(container)).toBe(skipLink);
    expect(Boolean(skipLink.compareDocumentPosition(topBar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(mains[0]);
    expect(window.location.hash).toBe('');
  });

  it('SharedWorkspaceView standalone shell renders one SkipLink before shared-toolbar and focuses #main-content', async () => {
    window.localStorage.setItem('inkos-share-nickname', '访客');
    const { container } = render(<SharedWorkspaceView token={shareToken} serverUrl={shareServerUrl} />);

    const joinButton = await screen.findByRole('button', { name: /进入协作房间/ });
    fireEvent.click(joinButton);
    await waitFor(() => expect(container.querySelector('header.shared-toolbar')).not.toBeNull());

    const mains = container.querySelectorAll('main');
    const targets = container.querySelectorAll('#main-content');
    expect(mains).toHaveLength(1);
    expect(targets).toHaveLength(1);
    expect(mains[0]).toBe(targets[0]);
    expect(mains[0]?.getAttribute('tabindex')).toBe('-1');
    expect(container.querySelectorAll('a.fv-skip-link')).toHaveLength(1);

    const skipLink = screen.getByRole('link', { name: '跳到主要内容' });
    const toolbar = container.querySelector('header.shared-toolbar')!;
    expect(firstFocusableElement(container)).toBe(skipLink);
    expect(Boolean(skipLink.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(mains[0]);
    expect(window.location.hash).toBe('');
  });

  it('Embedded SharedWorkspaceView inside ink-collab-shell exposes one SkipLink and one #main-content', async () => {
    window.localStorage.setItem('inkos-share-nickname', '协作者');
    const { container } = render(
      <div className="ink-collab-shell">
        <SkipLink />
        <div className="ink-collab-shell-bar">
          <button type="button">书架</button>
          <button type="button">加入协作</button>
        </div>
        <div className="ink-collab-shell-content">
          <SharedWorkspaceView token={shareToken} serverUrl={shareServerUrl} embedded />
        </div>
      </div>,
    );

    const joinButton = await screen.findByRole('button', { name: /进入协作房间/ });
    fireEvent.click(joinButton);
    await waitFor(() => expect(container.querySelector('header.shared-toolbar')).not.toBeNull());

    const mains = container.querySelectorAll('main');
    const targets = container.querySelectorAll('#main-content');
    expect(mains).toHaveLength(1);
    expect(targets).toHaveLength(1);
    expect(mains[0]).toBe(targets[0]);
    expect(container.querySelectorAll('a.fv-skip-link')).toHaveLength(1);

    const skipLink = screen.getByRole('link', { name: '跳到主要内容' });
    const collabBar = container.querySelector('.ink-collab-shell-bar')!;
    expect(firstFocusableElement(container)).toBe(skipLink);
    expect(Boolean(skipLink.compareDocumentPosition(collabBar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(mains[0]);
    expect(window.location.hash).toBe('');
  });
});
