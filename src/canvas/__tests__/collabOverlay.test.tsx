// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpatialLinkContext } from '../../components/spatialLinkContext';
import { bindCollabRoom, useCollabStore } from '../../store/collabStore';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { CollabRoomClient, type ShareSummary } from '../../sync/collabClient';
import { createSyncOperation } from '../../sync/syncClient';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { CollabOverlay } from '../CollabOverlay';
import { InkCanvas } from '../InkCanvas';
import styles from '../collabOverlay.css?raw';

class RoomSocket {
  static OPEN = 1;
  static connected: RoomSocket;
  readyState = RoomSocket.OPEN;
  onmessage?: (event: { data: string }) => void;
  messages: Array<{ type: string }> = [];

  constructor() { RoomSocket.connected = this; }
  send(data: string) { this.messages.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  receive(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const serverUrl = 'https://ink.example.test';
const workspaceId = 'workspace';
const share = { id: 'share-1', workspaceId, permission: 'edit', allowMathOcr: false, hasPassword: false,
  expiresAt: null, activeCount: 1, createdAt: 0, updatedAt: 0, revoked: false, participants: [] } satisfies ShareSummary;
const targetId = 'pdf-page:document:7';
const teammate = { clientId: 'teammate', nickname: '老王', color: '#3b82f6', ts: 0 };
const cursor = { ...teammate, type: 'cursor', targetId, x: 33, y: 61, tool: 'gel', active: true };
const stroke = { ...teammate, type: 'stroke-live', targetId, strokeId: 'stroke-1', tool: 'gel', strokeColor: '#453122', size: 2, opacity: .75 };

describe('multiplayer overlays', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let room: RoomSocket;
  let detach: () => void;
  let previousInkState: ReturnType<typeof useInkStore.getState>;
  const publishFrame = () => act(() => vi.advanceTimersByTime(16));
  const receive = (...messages: object[]) => act(() => {
    for (const message of messages) room.receive(message);
    vi.advanceTimersByTime(16);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('WebSocket', RoomSocket);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
    previousInkState = useInkStore.getState();
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    const client = new CollabRoomClient({ serverUrl, mode: 'owner', shareId: share.id, nickname: '房主' });
    detach = bindCollabRoom(client, serverUrl, { mode: 'owner', share });
    client.connect();
    room = RoomSocket.connected;
    room.receive({ type: 'welcome', clientId: 'owner', nickname: '房主', color: '#6f537d', role: 'owner', shareId: share.id, workspaceId,
      permission: 'edit', allowMathOcr: false, expiresAt: null, participants: [] });
    act(() => root.render(<CollabOverlay targetId={targetId} camera={{ x: 40, y: -6, zoom: 2 }} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    detach();
    useInkStore.setState(previousInkState, true);
    mount.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('projects teammate cursors through the local camera and scopes them to the exact target', () => {
    receive(cursor, { ...cursor, clientId: 'other-page', nickname: '其他页', targetId: 'pdf-page:document:8' },
      { ...cursor, clientId: 'owner', nickname: '本机' });
    const nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib.textContent).toBe('老王');
    expect(nib.dataset.active).toBe('true');
    expect(nib.style.transform).toBe('translate(106px, 116px)');
    expect(mount.querySelectorAll('.collab-cursor')).toHaveLength(1);
    act(() => root.render(<CollabOverlay targetId={targetId} camera={{ x: 12, y: 4, zoom: 3 }} />));
    expect(nib.style.transform).toBe('translate(111px, 187px)');
    act(() => vi.advanceTimersByTime(10_000));
    expect(mount.querySelector('.collab-overlay')).toBeNull();
  });

  it('keeps pen-up ink visible until its matching stroke is in the canvas state', () => {
    const node = () => mount.querySelector('[data-live-stroke="stroke-1"]');
    const start = { ...stroke, phase: 'start', points: [{ x: 1, y: 2, p: .6 }] };
    receive(start);
    expect(node()?.querySelector('circle')).toBeTruthy();
    receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }, { x: 6, y: 8 }] });
    expect(node()?.querySelector('polyline')?.getAttribute('points')).toBe('1,2 3,4 6,8');
    expect(node()?.parentElement?.getAttribute('transform')).toBe('translate(40 -6) scale(2)');
    receive({ ...stroke, phase: 'end', points: [{ x: 8, y: 9 }] });
    act(() => vi.advanceTimersByTime(300));
    const previews = () => useCollabStore.getState().remoteLiveStrokesByTarget[targetId];
    expect(Object.values(previews())[0].pendingCommit).toBe(true);
    expect(node()?.getAttribute('opacity')).toBe('0.75');
    expect(node()?.querySelector('[data-cancelled]')).toBeNull();
    expect(node()?.querySelector('polyline')?.getAttribute('points')).toBe('1,2 3,4 6,8 8,9');
    receive({ type: 'op', clientId: teammate.clientId,
      op: createSyncOperation('strokes', 'document', stroke.strokeId, { id: stroke.strokeId }, 1) });
    expect(node()).toBeTruthy();
    act(() => useInkStore.setState({ strokesByTarget: {
      [targetId]: [{ id: 'other' } as never], 'pdf-page:document:8': [{ id: stroke.strokeId } as never],
    } }));
    expect(node()).toBeTruthy();
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [{ id: stroke.strokeId } as never] } }));
    expect(node()).toBeNull();
    expect(previews()).toBeUndefined();
  });

  it('expires uncommitted pen-up ink after five seconds even with a late move', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
    act(() => room.receive({ ...stroke, phase: 'end', points: [] }));
    act(() => vi.advanceTimersByTime(1000));
    act(() => room.receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }] }));
    act(() => vi.advanceTimersByTime(3999));
    expect(mount.querySelector('[data-live-stroke="stroke-1"] circle')).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    publishFrame();
    expect(useCollabStore.getState().remoteLiveStrokesByTarget[targetId]).toBeUndefined();
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('removes a pending preview when an undo supersedes the commit', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] }, { ...stroke, phase: 'end', points: [] });
    receive({ type: 'op', clientId: teammate.clientId,
      op: createSyncOperation('strokes', 'another-document', stroke.strokeId, undefined, 1) });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeTruthy();
    receive({ type: 'op', clientId: teammate.clientId,
      op: createSyncOperation('strokes', 'document', stroke.strokeId, undefined, 2) });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('only fades cancelled strokes and removes them after 100ms', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
    receive({ ...stroke, phase: 'cancel', points: [] });
    expect(mount.querySelector('[data-cancelled="true"]')).toBeTruthy();
    expect(styles).toContain(".collab-stroke[data-cancelled='true']");
    act(() => vi.advanceTimersByTime(100));
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('filters hydrated strokes from the live preview for the same target', () => {
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [{ id: stroke.strokeId } as never] } }));
    receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }] });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
    expect(useCollabStore.getState().committedStrokeIdsByTarget[targetId].has(stroke.strokeId)).toBe(true);
  });

  it('keeps a committed stroke hidden when a late move or end arrives after canvas handoff', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeTruthy();
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [{ id: stroke.strokeId } as never] } }));
    receive({ ...stroke, phase: 'move', points: [{ x: 5, y: 6 }] },
      { ...stroke, phase: 'end', points: [] });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [] } }));
    expect(useCollabStore.getState().committedStrokeIdsByTarget[targetId].has(stroke.strokeId)).toBe(false);
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('publishes one frame and leaves the current overlay untouched by another target', () => {
    const onRender = vi.fn();
    act(() => root.render(<Profiler id="overlay" onRender={onRender}>
      <CollabOverlay targetId={targetId} camera={{ x: 40, y: -6, zoom: 2 }} />
    </Profiler>));
    onRender.mockClear();
    act(() => {
      room.receive(cursor);
      room.receive({ ...cursor, x: 41 });
      room.receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
      room.receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }] });
    });
    expect(onRender).not.toHaveBeenCalled();
    const publish = vi.fn();
    const unsubscribe = useCollabStore.subscribe(publish);
    try { publishFrame(); } finally { unsubscribe(); }
    expect(publish).toHaveBeenCalledTimes(1);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(122px, 116px)');
    const otherTarget = 'pdf-page:document:8';
    receive({ ...cursor, clientId: 'other-page', targetId: otherTarget },
      { ...stroke, clientId: 'other-page', targetId: otherTarget, phase: 'start', points: [{ x: 7, y: 8 }] });
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(useCollabStore.getState().remoteLiveStrokesByTarget[otherTarget]).toBeDefined();
    receive({ ...cursor, targetId: otherTarget });
    expect(mount.querySelector('.collab-cursor')).toBeNull();
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeTruthy();
  });

  it('keeps rounded chunks continuous and only re-encodes the growing tail', () => {
    const points = Array.from({ length: 260 }, (_, x) => ({ x, y: x % 2 }));
    receive({ ...stroke, phase: 'start', points: points.slice(0, 1) },
      { ...stroke, phase: 'move', points: points.slice(1, 257) });
    const node = mount.querySelector('[data-live-stroke="stroke-1"]')!;
    const [first, second, third] = Array.from(node.querySelectorAll('polyline'));
    const chunkPoints = (polyline: SVGPolylineElement) => polyline.getAttribute('points')!.split(' ');
    expect(chunkPoints(first)).toHaveLength(128);
    expect(chunkPoints(second)).toHaveLength(128);
    expect(chunkPoints(first).at(-1)).toBe(chunkPoints(second)[0]);
    expect(chunkPoints(second).at(-1)).toBe(chunkPoints(third)[0]);
    expect(node.getAttribute('opacity')).toBe('0.75');
    expect(node.querySelector('[stroke="#453122"]')?.getAttribute('stroke-width')).toBe('2');
    expect(node.querySelector('polyline[opacity]')).toBeNull();
    const previews = () => useCollabStore.getState().remoteLiveStrokesByTarget[targetId];
    const snapshot = Object.values(previews())[0];
    const encoders = [...snapshot.blocks, snapshot.tail].map((block) => vi.spyOn(block, 'map'));
    const writes = vi.spyOn(SVGElement.prototype, 'setAttribute');
    receive(cursor, { ...cursor, x: 50 });
    expect(Object.values(previews())[0]).toBe(snapshot);
    expect(writes.mock.calls.filter(([attribute]) => attribute === 'points')).toHaveLength(0);
    encoders.forEach((encode) => expect(encode).not.toHaveBeenCalled());
    receive({ ...stroke, phase: 'move', points: points.slice(257) });
    expect(Object.values(previews())[0].blocks).toBe(snapshot.blocks);
    expect(snapshot.tail).toHaveLength(3);
    expect(writes.mock.calls.filter(([attribute]) => attribute === 'points')).toEqual([
      ['points', '254,0 255,1 256,0 257,1 258,0 259,1'],
    ]);
    expect(Array.from(node.querySelectorAll('polyline'))).toEqual([first, second, third]);
    encoders.forEach((encode) => expect(encode).not.toHaveBeenCalled());
  });

  it('fades laser trails for 1800 milliseconds without intercepting canvas interactions', () => {
    receive({ ...teammate, type: 'laser', targetId, trailId: 'trail', strokeColor: '#f44', size: 4,
      points: [{ x: 5, y: 8 }, { x: 13, y: 21 }] });
    const trail = () => mount.querySelector('[data-laser-trail="trail"]');
    expect(trail()?.querySelector('polyline')?.getAttribute('points')).toBe('5,8 13,21');
    expect(styles).toMatch(/pointer-events:\s*none/);
    expect(styles).toContain('collab-laser-fade 1800ms');
    act(() => vi.advanceTimersByTime(1799));
    expect(trail()).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(trail()).toBeNull();
  });

  it('holds the camera during a pen stroke, catches up on release and suppresses viewport echo', () => {
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = 'board:workspace';
    const onOriginChange = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'gel' });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <SpatialLinkContext value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
        <InkCanvas targetId={board} zoom={1} onOriginChange={onOriginChange} collabFocused paneId="left" />
      </SpatialLinkContext>
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const pointer = { bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 1,
      button: 0, clientX: 20, clientY: 30, isPrimary: true };
    act(() => {
      useCollabStore.getState().setFollowingClientId(teammate.clientId);
      canvas.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1, pressure: .5 }));
    });
    room.messages = [];
    const movePresenter = (x: number) => receive({ ...teammate, type: 'viewport', activeTargetId: board,
      viewport: { x, y: 0, zoom: 1 } });
    movePresenter(30);
    movePresenter(120);
    act(() => vi.advanceTimersByTime(120));
    expect(onOriginChange).not.toHaveBeenCalled();
    expect(useCollabStore.getState()).toMatchObject({ followingClientId: teammate.clientId, followPaused: false });
    act(() => { canvas.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0, pressure: 0 })); });
    publishFrame();
    const first = onOriginChange.mock.lastCall![0].x;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(120);
    act(() => vi.advanceTimersByTime(500));
    expect(onOriginChange).toHaveBeenLastCalledWith({ x: 120, y: 0 });
    expect(room.messages.filter(({ type }) => type === 'viewport')).toEqual([]);
  });

  it('allows read-only navigation and pauses follow on wheel and hand gestures', () => {
    const previous = useInkStore.getState();
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = `board:${workspaceId}` as const;
    const onCameraChange = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'note' });
    try {
      act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
        <SpatialLinkContext value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
          <InkCanvas targetId={board} readOnly zoom={1} onCameraChange={onCameraChange} collabFocused paneId="left" />
        </SpatialLinkContext>
      </CanvasInteractionProvider>));
      const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
      expect(canvas.classList.contains('ink-pan')).toBe(true);
      act(() => {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1,
          button: 0, buttons: 1, clientX: 20, clientY: 30, isPrimary: true }));
        canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 1,
          button: 0, clientX: 20, clientY: 30, isPrimary: true }));
        canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
      });
      expect(useInkStore.getState().notesByTarget[board]).toBeUndefined();
      act(() => {
        useCollabStore.getState().setFollowingClientId(teammate.clientId);
        room.receive({ ...teammate, type: 'viewport', activeTargetId: board, viewport: { x: 30, y: -10, zoom: 3, paneId: 'left' } });
        room.receive({ ...cursor, targetId: board });
      });
      act(() => vi.advanceTimersByTime(16));
      expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(129px, 173px)');
      expect(onCameraChange).not.toHaveBeenCalled();
      act(() => {
        canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -80, clientX: 20, clientY: 30 }));
      });
      act(() => vi.advanceTimersByTime(120));
      publishFrame();
      expect(useCollabStore.getState()).toMatchObject({ followingClientId: teammate.clientId, followPaused: true });
      expect(onCameraChange).toHaveBeenCalledTimes(1);
      expect(onCameraChange.mock.calls[0][0].zoom).toBeGreaterThan(3);
      receive({ ...teammate, type: 'viewport', activeTargetId: board, viewport: { x: 50, y: 30, zoom: 2 } });
      act(() => useCollabStore.getState().resumeFollow());
      publishFrame();
      expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(116px, 152px)');
      expect(useCollabStore.getState().followPaused).toBe(false);
      act(() => {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse',
          pointerId: 2, button: 0, buttons: 1, clientX: 20, clientY: 30, isPrimary: true }));
        canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse',
          pointerId: 2, buttons: 1, clientX: 42, clientY: 30, isPrimary: true }));
      });
      expect(useCollabStore.getState()).toMatchObject({ followingClientId: teammate.clientId, followPaused: true });
    } finally {
      act(() => root.render(null));
      useInkStore.setState(previous);
    }
  });

  it('syncs live camera during pan without snapping back and suppresses cursor transition while panning', () => {
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = `board:${workspaceId}` as const;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(el: Element) {
        this.cb([{ target: el, contentRect: { width: 800, height: 600 } as DOMRectReadOnly } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'pan' });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <SpatialLinkContext value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
        <InkCanvas targetId={board} zoom={1} collabFocused paneId="left" />
      </SpatialLinkContext>
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    receive(
      { ...cursor, targetId: board, x: 100, y: 120 },
      { ...stroke, targetId: board, phase: 'start', points: [{ x: 10, y: 20 }] },
    );
    const overlay = () => mount.querySelector<HTMLElement>('.collab-overlay')!;
    expect(overlay().dataset.panning).toBeUndefined();
    expect(styles).toContain(".collab-overlay[data-panning='true'] .collab-cursor");

    // Start local pan drag (camera moves by +60, +40) without waiting for the 120ms settle timer.
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse',
        pointerId: 1, button: 0, buttons: 1, clientX: 50, clientY: 50, isPrimary: true }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse',
        pointerId: 1, buttons: 1, clientX: 110, clientY: 90, isPrimary: true }));
    });
    publishFrame();
    expect(overlay().dataset.panning).toBe('true');
    expect(mount.querySelector<SVGGElement>('.collab-ink > g')?.getAttribute('transform')).toBe('translate(60 40) scale(1)');
    expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(160px, 160px)');

    // Receive 30Hz remote cursor and live-ink updates while still panning: must NOT snap back to (0, 0).
    receive(
      { ...cursor, targetId: board, x: 105, y: 125 },
      { ...stroke, targetId: board, phase: 'move', points: [{ x: 15, y: 25 }] },
    );
    expect(overlay().dataset.panning).toBe('true');
    expect(mount.querySelector<SVGGElement>('.collab-ink > g')?.getAttribute('transform')).toBe('translate(60 40) scale(1)');
    expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(165px, 165px)');

    // After 120ms settle timer, panning attribute is cleared so idle cursor transitions resume.
    act(() => vi.advanceTimersByTime(120));
    expect(overlay().dataset.panning).toBeUndefined();
  });

  it('flips cursor name pills inward near viewport right and bottom edges during render and pan', () => {
    act(() => root.render(
      <CollabOverlay targetId={targetId} camera={{ x: 0, y: 0, zoom: 1 }} viewport={{ width: 600, height: 400 }} />,
    ));
    receive({ ...cursor, x: 100, y: 100 });
    const nib = () => mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib().dataset.flipX).toBeUndefined();
    expect(nib().dataset.flipY).toBeUndefined();

    // Near right edge
    receive({ ...cursor, x: 520, y: 100 });
    expect(nib().dataset.flipX).toBe('true');
    expect(nib().dataset.flipY).toBeUndefined();

    // Near bottom edge
    receive({ ...cursor, x: 100, y: 380 });
    expect(nib().dataset.flipX).toBeUndefined();
    expect(nib().dataset.flipY).toBe('true');

    // Near bottom-right corner
    receive({ ...cursor, x: 550, y: 390 });
    expect(nib().dataset.flipX).toBe('true');
    expect(nib().dataset.flipY).toBe('true');
    expect(styles).toContain(".collab-cursor[data-flip-x='true'] .collab-cursor-name");
    expect(styles).toContain(".collab-cursor[data-flip-y='true'] .collab-cursor-name");
  });

  it('accumulates a 3-second remote laser gesture into one trail, deduplicates seam points, trims old points, and reuses stable trailId in InkCanvas', () => {
    // 3 seconds of 33ms chunks (~91 ticks) with overlapping seam points and the same trailId.
    const totalTicks = 91;
    for (let i = 0; i < totalTicks; i++) {
      const prev = { x: i * 5, y: i * 2, t: i * 33 };
      const next = { x: (i + 1) * 5, y: (i + 1) * 2, t: (i + 1) * 33 };
      act(() => {
        room.receive({
          ...teammate, type: 'laser', targetId, trailId: 'stable-trail', strokeColor: '#f44', size: 4,
          points: i === 0 ? [prev, next] : [prev, next],
        });
        vi.advanceTimersByTime(33);
      });
    }
    const stored = useCollabStore.getState().remoteLasersByTarget[targetId];
    expect(Object.keys(stored)).toEqual(['teammate:stable-trail']);
    const lasers = mount.querySelectorAll('.collab-laser');
    expect(lasers).toHaveLength(1);
    // Single tip rendered as 2 concentric circles (outer glow + inner white core).
    expect(lasers[0].querySelectorAll('circle')).toHaveLength(2);
    // Old points (>1800ms) trimmed and seam points deduplicated.
    const trailPoints = Object.values(stored)[0].points;
    expect(trailPoints.length).toBeLessThan(totalTicks + 1);
    expect(trailPoints.length).toBeGreaterThan(20);
    for (let i = 1; i < trailPoints.length; i++) {
      expect(trailPoints[i].x === trailPoints[i - 1].x && trailPoints[i].y === trailPoints[i - 1].y).toBe(false);
    }
    // Expires 1800ms after the last chunk.
    act(() => vi.advanceTimersByTime(1800));
    publishFrame();
    expect(mount.querySelector('.collab-laser')).toBeNull();

    // Verify InkCanvas reuses one stable trailId across multiple 33ms publishLaser ticks.
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = `board:${workspaceId}` as const;
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'laser' });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <SpatialLinkContext value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
        <InkCanvas targetId={board} zoom={1} collabFocused paneId="left" />
      </SpatialLinkContext>
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, button: 0, buttons: 1, clientX: 10, clientY: 10, isPrimary: true }));
    });
    for (let step = 1; step <= 4; step++) {
      act(() => {
        vi.advanceTimersByTime(40);
        canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'pen',
          pointerId: 1, buttons: 1, clientX: 10 + step * 15, clientY: 10 + step * 10, isPrimary: true }));
      });
    }
    act(() => {
      vi.advanceTimersByTime(40);
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'pen',
        pointerId: 1, button: 0, buttons: 0, clientX: 90, clientY: 60, isPrimary: true }));
    });
    const laserFrames = room.messages.filter((m): m is { type: 'laser'; trailId: string } => m.type === 'laser');
    expect(laserFrames.length).toBeGreaterThanOrEqual(3);
    expect(new Set(laserFrames.map((f) => f.trailId)).size).toBe(1);
  });

  it('removes peer cursors immediately on visible:false and emits cursor-leave on leave, blur, visibilitychange, target switch, and unmount', () => {
    receive(cursor);
    expect(mount.querySelector('.collab-cursor')).toBeTruthy();
    // Stale cursor-leave for another target does not remove current cursor.
    receive({ ...cursor, targetId: 'pdf-page:document:8', visible: false });
    expect(mount.querySelector('.collab-cursor')).toBeTruthy();
    // Matching target cursor-leave removes cursor immediately without waiting 10s.
    receive({ ...cursor, visible: false });
    expect(mount.querySelector('.collab-cursor')).toBeNull();

    // Now test InkCanvas emitting cursor-leave events.
    const doc = newDocument('board', 'Shared board', workspaceId);
    const boardA = `board:${workspaceId}` as const;
    const boardB = 'pdf-page:document:2' as const;
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'gel' });
    const renderBoard = (tId: typeof boardA | typeof boardB) => act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={() => undefined}>
        <SpatialLinkContext value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
          <InkCanvas targetId={tId} zoom={1} collabFocused paneId="left" />
        </SpatialLinkContext>
      </CanvasInteractionProvider>,
    ));
    renderBoard(boardA);
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const leaveMessages = () => room.messages.filter(
      (m): m is { type: 'cursor'; targetId: string; visible?: boolean } => m.type === 'cursor' && (m as { visible?: boolean }).visible === false,
    );

    // 1. pointerleave when idle emits cursor-leave (React synthesizes onPointerLeave from pointerout)
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: 25, clientY: 35 }));
      canvas.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: 25, clientY: 35, relatedTarget: null }));
    });
    expect(leaveMessages()).toHaveLength(1);
    expect(leaveMessages()[0].targetId).toBe(boardA);

    // 2. pointerleave during an active pointer capture drag does NOT emit cursor-leave
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 2, button: 0, buttons: 1, clientX: 25, clientY: 35, isPrimary: true }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'pen',
        pointerId: 2, buttons: 1, clientX: 40, clientY: 45, isPrimary: true }));
      canvas.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'pen',
        pointerId: 2, buttons: 1, clientX: 40, clientY: 45, relatedTarget: null }));
    });
    expect(leaveMessages()).toHaveLength(0);
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'pen',
        pointerId: 2, button: 0, buttons: 0, clientX: 40, clientY: 45, isPrimary: true }));
    });

    // 3. window blur emits cursor-leave
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: 30, clientY: 40 }));
      window.dispatchEvent(new Event('blur'));
    });
    expect(leaveMessages()).toHaveLength(1);

    // 4. hidden document.visibilitychange emits cursor-leave
    room.messages = [];
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: 32, clientY: 42 }));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilitySpy.mockRestore();
    expect(leaveMessages()).toHaveLength(1);

    // 5. target switch emits cursor-leave for previous target
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: 35, clientY: 45 }));
    });
    renderBoard(boardB);
    expect(leaveMessages()).toHaveLength(1);
    expect(leaveMessages()[0].targetId).toBe(boardA);

    // 6. unmount emits cursor-leave for current target
    room.messages = [];
    const canvasB = mount.querySelector<HTMLElement>('.ink-canvas')!;
    act(() => {
      canvasB.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: 35, clientY: 45 }));
    });
    act(() => root.render(null));
    expect(leaveMessages()).toHaveLength(1);
    expect(leaveMessages()[0].targetId).toBe(boardB);
  });

  it('separates cursor staleness from live-stroke staleness, clears timers, and clears pending previews on room error', () => {
    receive(cursor, { ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
    // After 10 seconds, idle cursor expires but paused in-progress live stroke remains visible.
    act(() => vi.advanceTimersByTime(10_000));
    publishFrame();
    expect(mount.querySelector('.collab-cursor')).toBeNull();
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeTruthy();

    // After 30 seconds total, orphaned live stroke is swept.
    act(() => vi.advanceTimersByTime(20_000));
    publishFrame();
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();

    // Room op error immediately clears ended pending-commit live-stroke previews without waiting 5 seconds.
    receive(
      { ...stroke, strokeId: 'stroke-err', phase: 'start', points: [{ x: 1, y: 2 }] },
      { ...stroke, strokeId: 'stroke-err', phase: 'end', points: [{ x: 4, y: 5 }] },
    );
    expect(mount.querySelector('[data-live-stroke="stroke-err"]')).toBeTruthy();
    receive({ type: 'error', code: 'forbidden', opId: 'op-1', detail: 'Access denied' });
    expect(mount.querySelector('[data-live-stroke="stroke-err"]')).toBeNull();
    expect(useCollabStore.getState().remoteLiveStrokesByTarget[targetId]).toBeUndefined();
  });

  it('adapts dark-neutral live strokes on dark paper and applies highlighter blend modes', () => {
    const darkInk = '#111111';
    const highlightColor = '#facc15';
    const neonColor = '#111111';
    receive(
      { ...stroke, strokeId: 'dot-gel', tool: 'gel', strokeColor: darkInk, phase: 'start', points: [{ x: 1, y: 2, p: 0.5 }] },
      { ...stroke, strokeId: 'line-shape', tool: 'shape', strokeColor: darkInk, phase: 'start', points: [{ x: 1, y: 2 }] },
      { ...stroke, strokeId: 'line-shape', tool: 'shape', strokeColor: darkInk, phase: 'move', points: [{ x: 5, y: 6 }] },
      { ...stroke, strokeId: 'hl-1', tool: 'highlighter', strokeColor: highlightColor, phase: 'start', points: [{ x: 2, y: 3 }] },
      { ...stroke, strokeId: 'hl-1', tool: 'highlighter', strokeColor: highlightColor, phase: 'move', points: [{ x: 8, y: 9 }] },
      { ...stroke, strokeId: 'neon-1', tool: 'neon', strokeColor: neonColor, phase: 'start', points: [{ x: 3, y: 4 }] },
      { ...stroke, strokeId: 'neon-1', tool: 'neon', strokeColor: neonColor, phase: 'move', points: [{ x: 9, y: 10 }] },
    );

    const gelCircle = () => mount.querySelector('[data-live-stroke="dot-gel"] circle')!;
    const shapeGroup = () => mount.querySelector('[data-live-stroke="line-shape"] g[stroke]')!;
    const hlNode = () => mount.querySelector<SVGGElement>('[data-live-stroke="hl-1"]')!;
    const hlGroup = () => mount.querySelector('[data-live-stroke="hl-1"] g[stroke]')!;
    const neonGroup = () => mount.querySelector('[data-live-stroke="neon-1"] g[stroke]')!;

    // Light paper (default darkPaper=false)
    expect(gelCircle().getAttribute('fill')).toBe(darkInk);
    expect(shapeGroup().getAttribute('stroke')).toBe(darkInk);
    expect(hlNode().style.mixBlendMode).toBe('multiply');
    expect(hlGroup().getAttribute('stroke')).toBe(highlightColor);
    expect(neonGroup().getAttribute('stroke')).toBe(neonColor);
    expect(mount.querySelector<SVGGElement>('[data-live-stroke="dot-gel"]')!.style.mixBlendMode).toBe('');

    // Dark paper (darkPaper=true)
    act(() => root.render(<CollabOverlay targetId={targetId} camera={{ x: 40, y: -6, zoom: 2 }} darkPaper />));
    expect(gelCircle().getAttribute('fill')).not.toBe(darkInk);
    expect(shapeGroup().getAttribute('stroke')).toBe(gelCircle().getAttribute('fill'));
    expect(hlNode().style.mixBlendMode).toBe('screen');
    expect(hlGroup().getAttribute('stroke')).toBe(highlightColor);
    expect(neonGroup().getAttribute('stroke')).toBe(neonColor);
    expect(styles).not.toMatch(/isolation:\s*isolate/);
  });

  it('sends stroke.layerId in stroke-live frames and forwards darkPaper from InkCanvas to CollabOverlay', () => {
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = `board:${workspaceId}` as const;
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'gel' });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <SpatialLinkContext value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
        <InkCanvas targetId={board} zoom={1} darkPaper collabFocused paneId="left" />
      </SpatialLinkContext>
    </CanvasInteractionProvider>));

    receive(
      { ...stroke, targetId: board, strokeId: 'remote-hl', tool: 'highlighter', strokeColor: '#facc15', phase: 'start', points: [{ x: 1, y: 2 }] },
      { ...stroke, targetId: board, strokeId: 'remote-hl', tool: 'highlighter', strokeColor: '#facc15', phase: 'move', points: [{ x: 4, y: 5 }] },
    );
    expect(mount.querySelector<SVGGElement>('[data-live-stroke="remote-hl"]')?.style.mixBlendMode).toBe('screen');

    room.messages = [];
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const pointer = { bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 1,
      button: 0, clientX: 20, clientY: 30, isPrimary: true };
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1, pressure: .5 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0, pressure: 0 }));
    });
    const liveMessages = room.messages.filter((msg) => msg.type === 'stroke-live') as Array<{ type: string; layerId?: string }>;
    expect(liveMessages.length).toBeGreaterThanOrEqual(2);
    for (const msg of liveMessages) {
      expect(typeof msg.layerId).toBe('string');
      expect(msg.layerId!.length).toBeGreaterThan(0);
    }
  });

  it('derives remote cursor position from stroke-live and laser points while staying compatible with explicit cursors', () => {
    receive({ ...stroke, ts: 100, phase: 'start', points: [{ x: 10, y: 20 }] });
    let nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib).toBeTruthy();
    expect(nib.dataset.active).toBe('true');
    // Camera is { x: 40, y: -6, zoom: 2 } -> (40 + 10*2, -6 + 20*2) = (60, 34)
    expect(nib.style.transform).toBe('translate(60px, 34px)');

    receive({ ...stroke, ts: 133, phase: 'move', points: [{ x: 15, y: 25 }, { x: 30, y: 40 }] });
    nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    // (40 + 30*2, -6 + 40*2) = (100, 74)
    expect(nib.style.transform).toBe('translate(100px, 74px)');

    receive({ ...stroke, ts: 166, phase: 'end', points: [] });
    expect(mount.querySelector<HTMLElement>('.collab-cursor')?.dataset.active).toBeUndefined();

    receive({ ...teammate, ts: 200, type: 'laser', targetId, trailId: 'beam-1', strokeColor: '#f44', size: 4,
      points: [{ x: 5, y: 8 }, { x: 20, y: 30 }] });
    nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib.dataset.active).toBe('true');
    // (40 + 20*2, -6 + 30*2) = (80, 54)
    expect(nib.style.transform).toBe('translate(80px, 54px)');

    // Older clients sending explicit cursor frames continue to work seamlessly.
    receive({ ...cursor, ts: 250, x: 50, y: 60, active: false });
    nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib.dataset.active).toBeUndefined();
    expect(nib.style.transform).toBe('translate(140px, 114px)');
  });

  it('suppresses redundant sendCursor frames during active draw, erase, and laser gestures', () => {
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = `board:${workspaceId}` as const;
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'gel' });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <SpatialLinkContext.Provider value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
        <InkCanvas targetId={board} zoom={1} collabFocused paneId="left" />
      </SpatialLinkContext.Provider>
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;

    // Hover before drawing still emits cursor.
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, buttons: 0, pressure: 0, clientX: 10, clientY: 15, isPrimary: true }));
    });
    expect(room.messages.filter(({ type }) => type === 'cursor')).toHaveLength(1);

    // Active draw gesture suppresses cursor during pointermove, while sending stroke-live and cursor-inactive on pointerup.
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, button: 0, buttons: 1, pressure: 0.5, clientX: 20, clientY: 30, isPrimary: true }));
      vi.advanceTimersByTime(40);
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, buttons: 1, pressure: 0.5, clientX: 40, clientY: 50, isPrimary: true }));
      vi.advanceTimersByTime(40);
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, buttons: 1, pressure: 0.5, clientX: 60, clientY: 70, isPrimary: true }));
      vi.advanceTimersByTime(40);
    });
    expect(room.messages.filter(({ type }) => type === 'cursor')).toHaveLength(0);
    expect(room.messages.filter(({ type }) => type === 'stroke-live').length).toBeGreaterThan(0);

    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, button: 0, buttons: 0, pressure: 0, clientX: 60, clientY: 70, isPrimary: true }));
      vi.advanceTimersByTime(40);
    });
    const endCursors = room.messages.filter(({ type }) => type === 'cursor') as Array<{ type: string; active?: boolean }>;
    expect(endCursors.length).toBeGreaterThanOrEqual(1);
    expect(endCursors.at(-1)?.active).toBe(false);

    // Active laser gesture also suppresses cursor during pointermove.
    act(() => useInkStore.setState({ activeTool: 'laser' }));
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 2, button: 0, buttons: 1, pressure: 0.5, clientX: 15, clientY: 25, isPrimary: true }));
      vi.advanceTimersByTime(40);
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 2, buttons: 1, pressure: 0.5, clientX: 35, clientY: 45, isPrimary: true }));
      vi.advanceTimersByTime(40);
    });
    expect(room.messages.filter(({ type }) => type === 'cursor')).toHaveLength(0);
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 2, button: 0, buttons: 0, pressure: 0, clientX: 35, clientY: 45, isPrimary: true }));
    });
  });
});
