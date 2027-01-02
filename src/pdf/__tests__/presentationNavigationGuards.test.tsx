// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { ROUTED_WHEEL_EVENT } from '../../canvas/wheelRouter';
import { SpatialLinkContext } from '../../components/spatialLinkContext';
import { DocxWorkspace } from '../../docx/DocxWorkspace';
import { useCollabStore } from '../../store/collabStore';
import { useInkStore } from '../../store/useInkStore';
import type { PdfPageFrame } from '../PdfPageFrame';
import { PdfWorkspace } from '../PdfWorkspace';

vi.mock('../pdfLoader', () => ({
  loadPdf: () => ({
    promise: Promise.resolve({ numPages: 5, getPage: async () => ({ getViewport: () => ({ width: 400, height: 540 }) }) }),
    destroy: async () => undefined,
  }),
}));

vi.mock('../PdfPageFrame', () => ({
  PdfPageFrame: ({ onPan, orderedPage, frame }: Parameters<typeof PdfPageFrame>[0]) =>
    <section className="pdf-page-frame" data-frame-page={orderedPage.id}
      style={{ top: frame.top, width: frame.width, height: frame.height }}>
      <button type="button" data-testid={`pdf-pan-${orderedPage.id}`} onClick={() => onPan?.(40, 50)}>Pan</button>
    </section>,
}));

vi.mock('../PdfThumbnailGrid', () => ({ PdfThumbnailGrid: () => null }));

vi.mock('../../engine/docxConverter', async () => {
  const actual = await vi.importActual<typeof import('../../engine/docxConverter')>('../../engine/docxConverter');
  return {
    ...actual,
    convertDocx: vi.fn(async () => ({ pages: ['<p>Page 1</p>', '<p>Page 2</p>'] })),
  };
});

vi.mock('../../canvas/InkCanvas', () => ({
  InkCanvas: ({ onPan }: { onPan?: (dx: number, dy: number) => void }) =>
    <button type="button" data-testid="docx-ink-pan" onClick={() => onPan?.(30, 40)}>Pan</button>,
}));

const initialInkStore = useInkStore.getState();
const noop = () => undefined;

function lockPresentation(workspaceId: string) {
  useCollabStore.setState({
    workspaceId,
    connectionStatus: 'connected',
    participants: [
      { clientId: 'host', nickname: 'Host', color: '#527d9a', role: 'owner' },
      { clientId: 'guest', nickname: 'Guest', color: '#64866e', role: 'guest' },
    ],
    selfClientId: 'guest',
    presentationMode: true,
    presenterClientId: 'host',
    presentationDetached: false,
    followingClientId: 'host',
    followPaused: false,
  });
}

describe('PDF and DOCX presentation lock navigation guards and DOCX resize refit', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let resizeCallbacks: ResizeObserverCallback[];
  let animationFrames: Map<number, FrameRequestCallback>;

  beforeEach(() => {
    useInkStore.setState({ ...initialInkStore, scratchpadOpen: false });
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resizeCallbacks = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; resizeCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    animationFrames = new Map();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      animationFrames.set(++frameId, cb);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => animationFrames.delete(id));
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    mount.remove();
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function flushFrames() {
    for (const [id, cb] of Array.from(animationFrames)) {
      animationFrames.delete(id);
      cb(performance.now());
    }
  }

  it('blocks wheel zoom, routed wheel, drag pan, fit, keyboard nav, and page jump in PdfWorkspace while locked', async () => {
    lockPresentation('ws-pdf');
    const setZoom = vi.fn();
    const fitRef: { current: (() => void) | null } = { current: null };
    const source = { id: 'pdf-locked', name: 'Locked.pdf', bytes: new Uint8Array() };
    await act(async () => {
      root.render(
        <CanvasInteractionProvider onOpenPdf={noop}>
          <SpatialLinkContext.Provider value={{ workspaceId: 'ws-pdf', resources: [], allDocs: [], jumpToLink: noop, linkRegion: noop }}>
            <PdfWorkspace source={source} zoom={1} setZoom={setZoom} registerFit={(fn) => { fitRef.current = fn; }} onOpen={noop} />
          </SpatialLinkContext.Provider>
        </CanvasInteractionProvider>,
      );
    });
    const pane = mount.querySelector<HTMLDivElement>('.pdf-scroll')!;
    Object.defineProperties(pane, { clientWidth: { value: 600, configurable: true }, clientHeight: { value: 400, configurable: true } });
    pane.scrollTop = 120;
    pane.scrollLeft = 30;

    // Ctrl+wheel zoom is prevented and does not call setZoom
    const wheelZoom = new WheelEvent('wheel', { ctrlKey: true, deltaY: -120, cancelable: true, bubbles: true });
    pane.dispatchEvent(wheelZoom);
    expect(wheelZoom.defaultPrevented).toBe(true);
    expect(setZoom).not.toHaveBeenCalled();

    // Routed wheel scroll is prevented and does not mutate scrollTop
    const routed = new CustomEvent(ROUTED_WHEEL_EVENT, {
      cancelable: true, bubbles: true,
      detail: { ctrlKey: false, metaKey: false, deltaX: 15, deltaY: 80, deltaMode: 0, clientX: 50, clientY: 50 },
    });
    pane.dispatchEvent(routed);
    expect(routed.defaultPrevented).toBe(true);
    expect(pane.scrollTop).toBe(120);
    expect(pane.scrollLeft).toBe(30);

    // Fit-to-width is a no-op
    fitRef.current?.();
    expect(setZoom).not.toHaveBeenCalled();

    // Pan callback is a no-op
    mount.querySelector<HTMLButtonElement>('[data-testid="pdf-pan-1"]')?.click();
    expect(pane.scrollTop).toBe(120);
    expect(pane.scrollLeft).toBe(30);

    // Drag pan (middle button) does not start panning
    pane.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 1, clientX: 50, clientY: 50 }));
    expect(pane.dataset.panning).toBeUndefined();

    // Keyboard navigation key is prevented
    const keyEvent = new KeyboardEvent('keydown', { key: 'PageDown', cancelable: true, bubbles: true });
    pane.dispatchEvent(keyEvent);
    expect(keyEvent.defaultPrevented).toBe(true);

    // Page jump request is cleared without moving scroll
    await act(async () => {
      useInkStore.getState().requestPdfJump(4, undefined, source.id);
    });
    expect(pane.scrollTop).toBe(120);
    expect(useInkStore.getState().pdfJumpRequest).toBeNull();
  });

  it('blocks local navigation while locked in DocxWorkspace and refits on horizontal resize while following', async () => {
    lockPresentation('ws-docx');
    const setZoom = vi.fn();
    const fitRef: { current: (() => void) | null } = { current: null };
    const source = { id: 'docx-locked', name: 'Locked.docx', bytes: new Uint8Array([1, 2, 3]), sha256: 'docx-sha-1' };
    await act(async () => {
      root.render(
        <CanvasInteractionProvider onOpenPdf={noop}>
          <SpatialLinkContext.Provider value={{ workspaceId: 'ws-docx', resources: [], allDocs: [], jumpToLink: noop, linkRegion: noop }}>
            <DocxWorkspace source={source} zoom={1} setZoom={setZoom} registerFit={(fn) => { fitRef.current = fn; }} />
          </SpatialLinkContext.Provider>
        </CanvasInteractionProvider>,
      );
      await Promise.resolve();
    });
    const pane = mount.querySelector<HTMLDivElement>('.docx-viewport')!;
    let width = 800;
    Object.defineProperties(pane, {
      clientWidth: { get: () => width, configurable: true },
      clientHeight: { get: () => 600, configurable: true },
    });
    pane.scrollTop = 100;
    pane.scrollLeft = 20;

    // Wheel zoom prevented & ignored
    const wheelZoom = new WheelEvent('wheel', { ctrlKey: true, deltaY: -120, cancelable: true, bubbles: true });
    pane.dispatchEvent(wheelZoom);
    expect(wheelZoom.defaultPrevented).toBe(true);
    expect(setZoom).not.toHaveBeenCalled();

    // Fit-to-width ignored
    fitRef.current?.();
    expect(setZoom).not.toHaveBeenCalled();

    // Pan callback ignored
    mount.querySelector<HTMLButtonElement>('[data-testid="docx-ink-pan"]')?.click();
    expect(pane.scrollTop).toBe(100);
    expect(pane.scrollLeft).toBe(20);

    // Keyboard navigation prevented
    const keyEvent = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true, bubbles: true });
    pane.dispatchEvent(keyEvent);
    expect(keyEvent.defaultPrevented).toBe(true);

    // Page jump ignored & cleared
    await act(async () => {
      useInkStore.getState().requestPdfJump(2, undefined, source.id);
    });
    expect(pane.scrollTop).toBe(100);
    expect(useInkStore.getState().pdfJumpRequest).toBeNull();

    // Horizontal resize while following recomputes fitDocumentViewport with new visible.width
    await act(async () => {
      useCollabStore.setState({
        followedViewport: {
          type: 'viewport',
          clientId: 'host',
          ts: 1,
          activeTargetId: 'docx-page:docx-locked:1',
          page: 1,
          viewport: {
            x: 0, y: 0, zoom: 1, pageOffsetRatio: 0.25, pageCenterXRatio: 0.5,
            visiblePageWidth: 1, visiblePageHeight: 0.5,
          },
        },
      });
      flushFrames();
    });
    setZoom.mockClear();

    // Shrink pane width horizontally (height unchanged) and trigger ResizeObserver
    width = 400;
    await act(async () => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      flushFrames();
    });
    await act(async () => {
      flushFrames();
    });
    expect(setZoom).toHaveBeenCalled();
    const lastZoom = setZoom.mock.calls.at(-1)?.[0] as number;
    expect(lastZoom).toBeLessThan(0.6);
  });
});
