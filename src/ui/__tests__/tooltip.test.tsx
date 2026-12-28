// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { CollabPresence } from '../../components/CollabPresence';
import { CompanionScratchpad } from '../../components/CompanionScratchpad';
import type { ScratchpadAnchor } from '../../components/scratchpadAnchors';
import { PdfPageFrame } from '../../pdf/PdfPageFrame';
import { useCollabStore } from '../../store/collabStore';
import { useInkStore } from '../../store/useInkStore';
import { DISMISS_GRACE_MS, placeTooltip, Tooltip } from '../Tooltip';

const noop = () => undefined;

afterEach(() => {
  cleanup();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  useInkStore.setState(useInkStore.getInitialState(), true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function ScratchpadHarness({ onSplitRatioChange }: { onSplitRatioChange?: (ratio: number) => void }) {
  const workspaceRef = useRef<HTMLDivElement>(null);
  return (
    <CanvasInteractionProvider onOpenPdf={noop}>
      <div ref={workspaceRef} style={{ width: 1000, height: 700 }}>
        <CompanionScratchpad
          docId="doc-tooltip-test"
          pageId={1}
          readingPageNumber={1}
          workspaceRef={workspaceRef}
          onClipSource={noop}
          onSplitRatioChange={onSplitRatioChange}
        />
      </div>
    </CanvasInteractionProvider>
  );
}

describe('placeTooltip', () => {
  it('places below and centered by default and clamps inside the viewport', () => {
    const pos = placeTooltip(
      { left: 10, right: 30, top: 20, bottom: 48 },
      { width: 140, height: 32 },
      { width: 800, height: 600 },
      'bottom',
      'center',
      8,
    );
    expect(pos.placement).toBe('bottom');
    expect(pos.top).toBe(56);
    expect(pos.left).toBe(8);
  });

  it('flips from bottom to top when overflowing the bottom viewport edge', () => {
    const pos = placeTooltip(
      { left: 300, right: 340, top: 550, bottom: 580 },
      { width: 120, height: 40 },
      { width: 800, height: 600 },
      'bottom',
      'center',
      8,
    );
    expect(pos.placement).toBe('top');
    expect(pos.top).toBe(502);
  });

  it('flips from left to right when overflowing the left viewport edge', () => {
    const pos = placeTooltip(
      { left: 10, right: 20, top: 200, bottom: 240 },
      { width: 150, height: 28 },
      { width: 800, height: 600 },
      'left',
      'center',
      8,
    );
    expect(pos.placement).toBe('right');
    expect(pos.left).toBe(28);
  });

  it('respects start and end alignment and clamps to right edge', () => {
    const endAligned = placeTooltip(
      { left: 740, right: 790, top: 100, bottom: 120 },
      { width: 120, height: 36 },
      { width: 800, height: 600 },
      'bottom',
      'end',
      6,
    );
    expect(endAligned.left).toBe(670);
    expect(endAligned.top).toBe(126);

    const startOverflow = placeTooltip(
      { left: 740, right: 790, top: 100, bottom: 120 },
      { width: 120, height: 36 },
      { width: 800, height: 600 },
      'bottom',
      'start',
      6,
    );
    expect(startOverflow.left).toBe(672);
  });
});

describe('Tooltip primitive (WCAG 2.2 SC 1.4.13)', () => {
  it('stays visible while moving the pointer from trigger onto the tooltip within the grace delay, then dismisses after leaving both', () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="Helpful tip">
        <button type="button">Trigger</button>
      </Tooltip>,
    );

    const trigger = screen.getByRole('button', { name: 'Trigger' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);

    fireEvent.mouseEnter(trigger);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toBe('Helpful tip');
    expect(tooltip.parentElement).toBe(document.body);
    expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.id);

    // Leave trigger and cross the gap onto the tooltip before DISMISS_GRACE_MS elapses.
    fireEvent.mouseLeave(trigger);
    act(() => {
      vi.advanceTimersByTime(DISMISS_GRACE_MS - 40);
    });
    expect(screen.getByRole('tooltip')).toBe(tooltip);

    fireEvent.mouseEnter(tooltip);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    // Persistent: no auto-hide timer while hovered.
    expect(screen.getByRole('tooltip')).toBe(tooltip);

    // Leaving both tooltip and trigger dismisses after DISMISS_GRACE_MS.
    fireEvent.mouseLeave(tooltip);
    act(() => {
      vi.advanceTimersByTime(DISMISS_GRACE_MS - 10);
    });
    expect(screen.getByRole('tooltip')).toBe(tooltip);

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);
  });

  it('dismisses on Escape during hover without moving hover and stays hidden until leave and re-enter', () => {
    render(
      <Tooltip content="Hover tip">
        <button type="button">Hover me</button>
      </Tooltip>,
    );

    const trigger = screen.getByRole('button', { name: 'Hover me' });
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip').textContent).toBe('Hover tip');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Still hovered: repeated enter does not reopen until pointer leaves first.
    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip').textContent).toBe('Hover tip');
  });

  it('dismisses on Escape during focus without moving keyboard focus and reopens after blur and re-focus', () => {
    render(
      <Tooltip content="Focus tip">
        <button type="button">Focus me</button>
      </Tooltip>,
    );

    const trigger = screen.getByRole('button', { name: 'Focus me' });
    act(() => {
      trigger.focus();
    });
    expect(document.activeElement).toBe(trigger);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toBe('Focus tip');
    expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.id);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);

    fireEvent.blur(trigger);
    fireEvent.focus(trigger);
    expect(screen.getByRole('tooltip').textContent).toBe('Focus tip');
  });

  it('ignores Escape when event.defaultPrevented is already true', () => {
    const prevent = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault();
    };
    window.addEventListener('keydown', prevent);
    try {
      render(
        <Tooltip content="Protected tip">
          <button type="button">Trigger</button>
        </Tooltip>,
      );

      const trigger = screen.getByRole('button', { name: 'Trigger' });
      fireEvent.mouseEnter(trigger);
      expect(screen.getByRole('tooltip').textContent).toBe('Protected tip');

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.getByRole('tooltip').textContent).toBe('Protected tip');
    } finally {
      window.removeEventListener('keydown', prevent);
    }
  });

  it('closes any previously open tooltip immediately when another tooltip opens', () => {
    vi.useFakeTimers();
    render(
      <div>
        <Tooltip content="First tip">
          <button type="button">First</button>
        </Tooltip>
        <Tooltip content="Second tip">
          <button type="button">Second</button>
        </Tooltip>
      </div>,
    );

    const first = screen.getByRole('button', { name: 'First' });
    const second = screen.getByRole('button', { name: 'Second' });

    fireEvent.mouseEnter(first);
    expect(screen.getByRole('tooltip').textContent).toBe('First tip');

    fireEvent.mouseLeave(first);
    fireEvent.mouseEnter(second);
    const tooltips = screen.getAllByRole('tooltip');
    expect(tooltips).toHaveLength(1);
    expect(tooltips[0].textContent).toBe('Second tip');
  });

  it('preserves existing aria-describedby, event handlers, and rich JSX content', () => {
    const onMouseEnter = vi.fn();
    const onFocus = vi.fn();
    render(
      <div>
        <span id="existing-hint">Existing hint</span>
        <Tooltip content={<div><strong>Rich</strong> preview</div>}>
          <button type="button" aria-describedby="existing-hint" onMouseEnter={onMouseEnter} onFocus={onFocus}>
            Rich trigger
          </button>
        </Tooltip>
      </div>,
    );

    const trigger = screen.getByRole('button', { name: 'Rich trigger' });
    fireEvent.mouseEnter(trigger);
    expect(onMouseEnter).toHaveBeenCalledTimes(1);

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.querySelector('strong')?.textContent).toBe('Rich');
    expect(trigger.getAttribute('aria-describedby')).toBe(`existing-hint ${tooltip.id}`);

    fireEvent.focus(trigger);
    expect(onFocus).toHaveBeenCalledTimes(1);
  });

  it('cleans up window keydown listeners and pending timers on unmount', () => {
    vi.useFakeTimers();
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    const { unmount } = render(
      <Tooltip content="Cleanup tip">
        <button type="button">Cleanup trigger</button>
      </Tooltip>,
    );

    const trigger = screen.getByRole('button', { name: 'Cleanup trigger' });
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toBeTruthy();

    const keydownAdds = addSpy.mock.calls.filter(([type]) => String(type) === 'keydown');
    expect(keydownAdds.length).toBeGreaterThanOrEqual(1);
    const registeredListener = keydownAdds[keydownAdds.length - 1][1];

    // Leave trigger to arm the dismiss timer, then unmount before it fires.
    fireEvent.mouseLeave(trigger);
    unmount();

    const keydownRemoves = removeSpy.mock.calls.filter(
      ([type, listener]) => String(type) === 'keydown' && listener === registeredListener,
    );
    expect(keydownRemoves.length).toBe(1);

    act(() => {
      vi.advanceTimersByTime(DISMISS_GRACE_MS * 2);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('Migrated tooltip sites', () => {
  it('CollabPresence renders accessible portaled avatar tooltips without duplicate title or data-collab-tooltip', () => {
    vi.useFakeTimers();
    useCollabStore.setState({
      workspaceId: 'ws-tooltip',
      selfClientId: 'host',
      participants: [
        { clientId: 'host', nickname: 'Host', color: '#527d9a', role: 'owner' },
        { clientId: 'peer-1', nickname: 'Alice', color: '#64866e', role: 'guest' },
      ],
    });

    render(<CollabPresence workspaceId="ws-tooltip" />);

    const peerButton = screen.getByTestId('follow-peer-peer-1');
    expect(peerButton.hasAttribute('title')).toBe(false);
    expect(peerButton.hasAttribute('data-collab-tooltip')).toBe(false);

    // Hover persistence from trigger onto tooltip
    fireEvent.mouseEnter(peerButton);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toBe('点击跟随 Alice');
    expect(peerButton.getAttribute('aria-describedby')).toBe(tooltip.id);

    fireEvent.mouseLeave(peerButton);
    fireEvent.mouseEnter(tooltip);
    act(() => {
      vi.advanceTimersByTime(DISMISS_GRACE_MS * 3);
    });
    expect(screen.getByRole('tooltip')).toBe(tooltip);

    // Escape dismissal without moving focus
    act(() => {
      peerButton.focus();
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(document.activeElement).toBe(peerButton);
  });

  it('CompanionScratchpad divider exposes accessible tooltip without aria-hidden or title and keeps pointer-capture drag responsive', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const onSplitRatioChange = vi.fn();

    render(<ScratchpadHarness onSplitRatioChange={onSplitRatioChange} />);

    const divider = screen.getByRole('separator', { name: '调整草稿纸大小' });
    expect(divider.hasAttribute('title')).toBe(false);

    act(() => {
      divider.focus();
    });
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.getAttribute('aria-hidden')).toBeNull();
    expect(tooltip.textContent).toContain('拖动调节');
    expect(divider.getAttribute('aria-describedby')).toBe(tooltip.id);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(document.activeElement).toBe(divider);

    // Pointer capture drag remains responsive and suppresses tooltip while dragging
    const setPointerCapture = vi.fn();
    Object.assign(divider, { setPointerCapture });
    fireEvent.pointerDown(divider, { button: 0, pointerId: 3, clientX: 500, clientY: 200 });
    expect(setPointerCapture).toHaveBeenCalledWith(3);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerUp(divider, { button: 0, pointerId: 3 });
  });

  it('PdfPageFrame clip anchor badge renders rich JSX tooltip without duplicate title and supports hover + Escape', () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    const anchor: ScratchpadAnchor = {
      clip: {
        id: 'clip-1',
        targetId: 'pdf-scratch-page:doc-1:1',
        sourceDocId: 'doc-1',
        sourcePage: 1,
        sourceRect: { minX: 40, minY: 60, maxX: 160, maxY: 120 },
        x: 20,
        y: 20,
        width: 120,
        height: 60,
        imageDataUrl: 'data:image/png;base64,aW5r',
        createdAt: 1,
      },
      destination: 'page',
      targetId: 'pdf-scratch-page:doc-1:1',
    };

    render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <PdfPageFrame
          pdf={{ getPage: () => new Promise(() => undefined) } as unknown as PDFDocumentProxy}
          docId="doc-1"
          pageNumber={1}
          isActive
          orderedPage={{ id: 1 }}
          frame={{ top: 0, contentWidth: 600, contentHeight: 800, width: 740, height: 800 }}
          scrollViewport={{ top: 0, left: 0, width: 1200, height: 900 }}
          layoutWidth={1200}
          zoom={1}
          marginPx={70}
          pulse={null}
          onPulseEnd={noop}
          onMeasure={noop}
          onActivate={noop}
          onPan={noop}
          onZoomChange={noop}
          onReadingStateChange={noop}
          onClip={noop}
          onClipSource={noop}
          anchors={[anchor]}
        />
      </CanvasInteractionProvider>,
    );

    const badge = screen.getByRole('button', { name: '跳到随页笔记中的摘录' });
    expect(badge.hasAttribute('title')).toBe(false);

    fireEvent.mouseEnter(badge);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toContain('随页笔记');
    expect(tooltip.querySelector('img')).toBeTruthy();
    expect(badge.getAttribute('aria-describedby')).toBe(tooltip.id);

    // Move pointer from badge to tooltip within grace delay
    fireEvent.mouseLeave(badge);
    fireEvent.mouseEnter(tooltip);
    act(() => {
      vi.advanceTimersByTime(DISMISS_GRACE_MS * 3);
    });
    expect(screen.getByRole('tooltip')).toBe(tooltip);

    // Dismiss on Escape without moving focus
    act(() => {
      badge.focus();
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(document.activeElement).toBe(badge);
  });
});
