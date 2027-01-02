// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import overlayCss from '../../canvas/collabOverlay.css?raw';
import { SafeFrameOverlay } from '../../canvas/SafeFrameOverlay';
import type { DirectorPaneInfo } from '../../canvas/collabViewportSync';
import { bindCollabRoom, registerLiveViewportCapturer, useCollabStore, type RemoteViewportEvent } from '../../store/collabStore';
import { createDockGroup, type DockNode } from '../../store/dockLayout';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { createNamedCanvasResource, dockTabForResource, resolveStudyWorkspace, withDockLayout } from '../../store/workspaceModel';
import type { CollabEvents, CollabParticipant, CollabRoomClient } from '../../sync/collabClient';
import { CollabFollowStatus } from '../CollabPresence';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

vi.mock('../../canvas/InkCanvas', () => ({ InkCanvas: () => null }));
vi.mock('../../pdf/PdfWorkspace', () => ({ PdfWorkspace: () => null }));

const presenter: CollabParticipant = { clientId: 'host', nickname: 'Host', color: '#527d9a', role: 'owner' };
const viewer: CollabParticipant = { clientId: 'viewer', nickname: 'Viewer', color: '#8172ac', role: 'guest' };
const writing: DirectorPaneInfo = { paneId: 'writing', tabId: 'writing-resource', kind: 'canvas', title: '手写画布' };
const reference: DirectorPaneInfo = { paneId: 'reference', tabId: 'book', docId: 'book', kind: 'pdf', title: '参考讲义' };
const examples: DirectorPaneInfo = { paneId: 'examples', tabId: 'examples-resource', kind: 'canvas', title: '例题' };
const notes: DirectorPaneInfo = { paneId: 'notes', tabId: 'notes-resource', kind: 'canvas', title: '笔记' };

beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }));

afterEach(() => {
  cleanup();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  useInkStore.setState(useInkStore.getInitialState(), true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function followHost() {
  useCollabStore.setState({ workspaceId: 'book', selfClientId: viewer.clientId, participants: [presenter, viewer],
    followingClientId: presenter.clientId, presenterClientId: presenter.clientId, presentationMode: true,
    connectionStatus: 'connected', compactDirectorMode: true });
}

function viewportFor(pane: DirectorPaneInfo, target: RemoteViewportEvent['activeTargetId'],
  tier?: NonNullable<RemoteViewportEvent['viewport']['signalTier']>, legacy = false): RemoteViewportEvent {
  return { type: 'viewport', clientId: presenter.clientId, activeTargetId: target, ts: Date.now(),
    viewport: { x: 0, y: 0, zoom: 1, paneId: pane.paneId,
      ...(!legacy && { activePane: pane, openPanes: [writing, reference, examples, notes], signalTier: tier }) } };
}

function mountWorkspace() {
  const book = { ...newDocument('pdf', `${reference.title}.pdf`, 'book'), sourceSha256: 'hash', pageCount: 6,
    coverDataUrl: 'data:image/webp;base64,AA==' };
  const base = resolveStudyWorkspace(book, [book]);
  const resources = [...base.resources, ...[writing, examples, notes].map((pane) =>
    createNamedCanvasResource(book.id, pane.title, 1, pane.tabId))];
  const config = { ...base, resources };
  const groups = [writing, reference, examples, notes].map((pane) =>
    createDockGroup(pane.paneId, [dockTabForResource(resources.find(({ id }) => id === pane.tabId)!, config)]));
  const row = (id: string, start: number): DockNode =>
    ({ type: 'split', direction: 'horizontal', id, children: groups.slice(start, start + 2), sizes: [50, 50] });
  const root: DockNode = { type: 'split', direction: 'vertical', id: 'grid', children: [row('top', 0), row('bottom', 2)], sizes: [50, 50] };
  const doc = { ...book, workspace: withDockLayout(config, root, writing.paneId, 'grid-2x2') };
  useInkStore.setState({ documents: [doc] });
  return render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
    <StudyWorkspaceView doc={doc} documents={[doc]} preloadedSource={{ id: doc.id, name: doc.title, bytes: new Uint8Array([1]), sha256: 'hash' }} />
  </CanvasInteractionProvider>);
}

describe('presentation controls', () => {
  it('changes the follow camera in both viewer pills', () => {
    followHost();
    render(<CollabFollowStatus workspaceId="book" />);
    const presentation = within(screen.getByTestId('presentation-pill')).getByTestId('follow-mode-toggle');
    expect(presentation.textContent).toBe('看全局');
    fireEvent.click(presentation);
    expect(presentation.textContent).toBe('追笔尖');
    expect(presentation.getAttribute('aria-pressed')).toBe('true');
    expect(presentation.dataset.mode).toBe('smart-focus');
    act(() => useCollabStore.setState({ presentationMode: false }));
    fireEvent.click(within(screen.getByTestId('follow-pill')).getByTestId('follow-mode-toggle'));
    expect(useCollabStore.getState().followCameraMode).toBe('contain');
  });

  it('captures a strong Stage Pin update and shows and clears small-screen follower metrics', () => {
    const listeners = new Map<keyof CollabEvents, (event: never) => void>();
    const client = { on: vi.fn((event: keyof CollabEvents, listener: (event: never) => void) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    }), rememberViewport: vi.fn(), refreshViewport: vi.fn(), disconnect: vi.fn() };
    const emit = <K extends keyof CollabEvents>(name: K, event: CollabEvents[K]) => listeners.get(name)?.(event as never);
    const detach = bindCollabRoom(client as unknown as CollabRoomClient, 'https://example.test', { mode: 'owner',
      share: { id: 'share', workspaceId: 'book', permission: 'edit', activeCount: 2, participants: [presenter, viewer],
        createdAt: 0, updatedAt: 0, expiresAt: null, hasPassword: false, revoked: false, allowMathOcr: false } });
    const unregister = registerLiveViewportCapturer(() => ({ activeTargetId: 'workspace-canvas:book:writing-resource',
      viewport: { x: 0, y: 0, zoom: 1, paneId: writing.paneId } }));
    try {
      useCollabStore.setState({ selfClientId: presenter.clientId, presentationMode: true, presenterClientId: presenter.clientId,
        presenterActivePane: writing, presenterOpenPanes: [writing, reference] });
      render(<CollabFollowStatus workspaceId="book" />);
      const controls = within(screen.getByTestId('presenting-host-pill'));
      const frame = controls.getByTestId('safe-frame-aspect-toggle');
      fireEvent.change(frame, { target: { value: '4:3' } });
      expect(useCollabStore.getState().safeFrameAspect).toBe('4:3');
      fireEvent.change(frame, { target: { value: 'off' } });
      expect(useCollabStore.getState().safeFrameEnabled).toBe(false);
      const pin = controls.getByTestId('stage-pin-toggle');
      expect(pin.textContent?.trim()).toBe('锁定演示窗格');
      fireEvent.click(pin);
      expect(pin.getAttribute('aria-pressed')).toBe('true');
      expect(client.refreshViewport).toHaveBeenCalledOnce();
      expect(client.rememberViewport).toHaveBeenLastCalledWith(expect.objectContaining({ viewport: expect.objectContaining({
        signalTier: 'strong', stagePinnedPaneId: writing.paneId, openPanes: [writing, reference],
      }) }));
      fireEvent.click(pin);
      expect(client.rememberViewport).toHaveBeenLastCalledWith(expect.objectContaining({ viewport: expect.objectContaining({ stagePinnedPaneId: null }) }));
      act(() => emit('follow_state', { type: 'follow_state', clientId: viewer.clientId, followingClientId: presenter.clientId,
        effectiveScale: .49, viewportAspect: .46 }));
      expect(controls.getByTestId('small-screen-viewer-hint').textContent).toBe('当前有小屏观众');
      expect(useCollabStore.getState().followerAspectsByClient).toEqual({ viewer: .46 });
      act(() => emit('follow_state', { type: 'follow_state', clientId: viewer.clientId, followingClientId: null }));
      expect(controls.queryByTestId('small-screen-viewer-hint')).toBeNull();
      expect(useCollabStore.getState().followerAspectsByClient).toEqual({});
    } finally {
      unregister();
      cleanup();
      detach();
    }
  });

  it('renders four pointer-transparent bands without a backdrop filter', () => {
    render(<><style>{overlayCss}</style><SafeFrameOverlay width={1440} height={900} aspect="auto-min-aspect" minViewerAspect={.46} darkPaper /></>);
    const overlay = screen.getByTestId('safe-frame-overlay');
    expect(getComputedStyle(overlay).pointerEvents).toBe('none');
    expect(getComputedStyle(overlay).position).toBe('absolute');
    expect(getComputedStyle(overlay).getPropertyValue('backdrop-filter')).toBe('');
    expect(overlay.querySelectorAll('.collab-safe-frame-band')).toHaveLength(4);
    expect(overlay.textContent).toContain('Safe Frame · 自适应');
  });
});

describe('compact workspace director', () => {
  it('uses the presenter pane, allows local override and renders the pair with an adjustable divider', () => {
    followHost();
    useCollabStore.setState({ followedViewport: viewportFor(writing, 'workspace-canvas:book:writing-resource', 'strong') });
    mountWorkspace();
    const capsule = within(screen.getByTestId('collab-director-bar'));
    expect(capsule.getByRole('button', { name: writing.title }).querySelector('.collab-director-live-dot')).toBeTruthy();
    expect(screen.getByTestId('director-single-stage').querySelector('[data-pane-id="writing"]')).toBeTruthy();
    fireEvent.click(capsule.getByRole('button', { name: reference.title }));
    expect(screen.getByTestId('director-single-stage').querySelector('[data-pane-id="reference"]')).toBeTruthy();
    fireEvent.click(capsule.getByTestId('director-return-presenter'));
    expect(capsule.queryByTestId('director-return-presenter')).toBeNull();
    fireEvent.click(capsule.getByTestId('director-split-toggle'));
    const stage = screen.getByTestId('director-split-stage');
    expect(Array.from(stage.querySelectorAll('[data-pane-id]'), (item) => item.getAttribute('data-pane-id'))).toEqual(['reference', 'writing']);
    const divider = within(stage).getByRole('separator');
    expect(divider.getAttribute('aria-valuenow')).toBe('35');
    fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(divider.getAttribute('aria-valuenow')).toBe('40');
    fireEvent.doubleClick(divider);
    expect(screen.getByTestId('director-single-stage').querySelector('[data-pane-id="writing"]')).toBeTruthy();
  });

  it('builds the capsule for legacy viewports and commits a later medium signal after the dwell', () => {
    vi.useFakeTimers();
    followHost();
    useCollabStore.setState({ followedViewport: viewportFor(writing, 'workspace-canvas:book:writing-resource', undefined, true) });
    mountWorkspace();
    const capsule = within(screen.getByTestId('collab-director-bar'));
    expect(capsule.getByRole('group').querySelectorAll('button')).toHaveLength(4);
    act(() => useCollabStore.setState({ followedViewport: viewportFor(reference, 'pdf-page:book:2', 'medium') }));
    act(() => vi.advanceTimersByTime(1499));
    expect(screen.getByTestId('director-single-stage').querySelector('[data-pane-id="writing"]')).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId('director-single-stage').querySelector('[data-pane-id="reference"]')).toBeTruthy();
    expect(capsule.getByTestId('director-switch-toast').textContent).toContain('主讲人切换到：参考讲义');
  });
});
