// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import {
  DEFAULT_HIGHLIGHTER_QUICK_INKS, DEFAULT_WRITING_QUICK_INKS, useInkStore,
} from '../../store/useInkStore';
import { RadialPenWheel } from '../RadialPenWheel';

const noop = () => undefined;

function quickButtons() {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[data-orbital-quick-slot]'));
}

function quickColors() {
  return quickButtons().map((button) => button.dataset.orbitalQuickInk);
}

describe('RadialPenWheel fixed-position QuickIsland slots', () => {
  beforeEach(async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.getState().setActiveTool('gel');
  });

  afterEach(async () => {
    cleanup();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountWheel() {
    return render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <RadialPenWheel historyTarget="board:quick-inks" />
      </CanvasInteractionProvider>,
    );
  }

  it('keeps the 3 quick ink slot positions 100% invariant when clicking across them repeatedly', () => {
    mountWheel();
    expect(quickColors()).toEqual([...DEFAULT_WRITING_QUICK_INKS]);

    // Click slot 2 -> slot 1 -> slot 0 -> slot 2 -> slot 1
    for (const index of [2, 1, 0, 2, 1]) {
      fireEvent.click(quickButtons()[index]);
      expect(quickColors()).toEqual([...DEFAULT_WRITING_QUICK_INKS]);
      expect(useInkStore.getState().activeBrushPreset.color.toUpperCase()).toBe(DEFAULT_WRITING_QUICK_INKS[index]);
      expect(quickButtons().map((button) => button.getAttribute('aria-pressed'))).toEqual(
        [0, 1, 2].map((slotIndex) => String(slotIndex === index)),
      );
    }
  });

  it('isolates writing-pen quick inks from highlighter quick inks when switching tools', () => {
    mountWheel();
    expect(quickColors()).toEqual([...DEFAULT_WRITING_QUICK_INKS]);

    act(() => useInkStore.getState().setActiveTool('highlighter'));
    expect(quickColors()).toEqual([...DEFAULT_HIGHLIGHTER_QUICK_INKS]);

    // Customize highlighter slot 1 (green -> cyan)
    fireEvent.click(quickButtons()[1]);
    act(() => useInkStore.getState().setActiveColor('#67E8F9'));
    expect(quickColors()).toEqual(['#F5D547', '#67E8F9', '#F4A3B5']);

    // Switch back to gel and fountain -> writing-pen slots remain completely untouched
    act(() => useInkStore.getState().setActiveTool('gel'));
    expect(quickColors()).toEqual([...DEFAULT_WRITING_QUICK_INKS]);
    act(() => useInkStore.getState().setActiveTool('fountain'));
    expect(quickColors()).toEqual([...DEFAULT_WRITING_QUICK_INKS]);

    // Switch back to highlighter -> customized highlighter slots are preserved
    act(() => useInkStore.getState().setActiveTool('highlighter'));
    expect(quickColors()).toEqual(['#F5D547', '#67E8F9', '#F4A3B5']);
  });

  it('updates only the active slot in-place when picking a new color and deduplicates existing slot colors', () => {
    mountWheel();
    // Activate slot 1 (#DC2626)
    fireEvent.click(quickButtons()[1]);
    expect(quickColors()).toEqual(['#202124', '#DC2626', '#2563EB']);

    // Pick a brand-new color via color wheel / palette / eyedropper -> replaces slot 1 in-place
    act(() => useInkStore.getState().setActiveColor('#E42428'));
    expect(quickColors()).toEqual(['#202124', '#E42428', '#2563EB']);
    expect(quickButtons()[1].getAttribute('aria-pressed')).toBe('true');

    // Pick another slightly different red -> still replaces slot 1 in-place, never pollutes slots 0 or 2
    act(() => useInkStore.getState().setActiveColor('#B91C1C'));
    expect(quickColors()).toEqual(['#202124', '#B91C1C', '#2563EB']);

    // Pick a color that already exists in slot 2 (case-insensitive) -> selects slot 2 with ZERO duplicates
    act(() => useInkStore.getState().setActiveColor('#2563eb'));
    expect(quickColors()).toEqual(['#202124', '#B91C1C', '#2563EB']);
    expect(quickButtons()[2].getAttribute('aria-pressed')).toBe('true');
    expect(quickButtons()[1].getAttribute('aria-pressed')).toBe('false');
  });

  it('gracefully falls back to default quickInkSlots when hydrating legacy preferences without the field', async () => {
    await inkDb.open();
    await inkDb.kv.put({
      key: 'settings',
      value: {
        settingsVersion: 8,
        activeTool: 'gel',
        recentColors: ['#111111', '#222222'],
      },
    });
    useInkStore.setState({ ...useInkStore.getInitialState(), hydrated: false }, true);
    await useInkStore.getState().hydrateFromDb();
    expect(useInkStore.getState().quickInkSlots).toEqual({
      writing: [...DEFAULT_WRITING_QUICK_INKS],
      highlighter: [...DEFAULT_HIGHLIGHTER_QUICK_INKS],
    });
  });
});
