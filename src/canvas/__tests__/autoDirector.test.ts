import { describe, expect, it } from 'vitest';
import {
  classifyCollabSignalTier, createAutoDirectorState, DEFAULT_SPLIT_RATIO, MAX_SPLIT_RATIO, MEDIUM_SIGNAL_DWELL_MS,
  MIN_SPLIT_RATIO, receiveDirectorSignal, resolveDirectorStagePanes, returnToPresenter, selectManualDirectorPane,
  setDirectorLayoutMode, setDirectorSplitRatio, tickAutoDirector,
} from '../autoDirector';
import type { DirectorPaneInfo } from '../collabViewportSync';

const openPanes: DirectorPaneInfo[] = [
  { paneId: 'board', kind: 'canvas', title: '板书' },
  { paneId: 'book', kind: 'pdf', title: '教材' },
  { paneId: 'notes', kind: 'companion-notes', title: '笔记' },
  { paneId: 'video', kind: 'video', title: '录像' },
];

function onBoard() {
  return createAutoDirectorState({ openPanes, presenterPaneId: 'board', activePaneId: 'board', recentPaneIds: ['board'] });
}

describe('Auto-Director signals', () => {
  it.each(['writing', 'stroke', 'laser', 'focus-pane', 'stage-pin'] as const)('switches at once for %s', (kind) => {
    expect(classifyCollabSignalTier(kind)).toBe('strong');
    const pending = receiveDirectorSignal(onBoard(), { kind: 'page-turn', paneId: 'book', timestamp: 10 });
    const state = receiveDirectorSignal(pending, { kind, paneId: 'notes', timestamp: 30 });
    expect(state).toMatchObject({
      presenterPaneId: 'notes', activePaneId: 'notes', recentPaneIds: ['notes', 'board'], pendingSwitch: null,
      toast: { paneId: 'notes', title: '笔记', timestamp: 30 },
    });
    expect(tickAutoDirector(state, 5000)).toBe(state);
  });

  it.each(['pdf-page-turn', 'docx-page-turn', 'zoom', 'clip-creation'] as const)('waits for the dwell period after %s', (kind) => {
    expect(classifyCollabSignalTier(kind)).toBe('medium');
    const signal = { kind, paneId: 'book', timestamp: 100 };
    const pending = receiveDirectorSignal(onBoard(), signal);
    const dueAt = 100 + MEDIUM_SIGNAL_DWELL_MS;
    expect(pending).toMatchObject({ activePaneId: 'board', presenterPaneId: 'board', pendingSwitch: { paneId: 'book', dueAt } });
    expect(tickAutoDirector(pending, dueAt - 1)).toBe(pending);
    expect(receiveDirectorSignal(pending, { ...signal, timestamp: dueAt - 1 })).toBe(pending);

    const expected = {
      activePaneId: 'book', presenterPaneId: 'book', pendingSwitch: null, recentPaneIds: ['book', 'board'],
      toast: { paneId: 'book', title: '教材', timestamp: dueAt },
    };
    expect(tickAutoDirector(pending, dueAt)).toMatchObject(expected);
    expect(receiveDirectorSignal(pending, { ...signal, timestamp: dueAt })).toMatchObject(expected);
  });

  it('cancels a medium signal when the presenter reverts and restarts dwell on a different pane', () => {
    const pending = receiveDirectorSignal(onBoard(), { tier: 'medium', paneId: 'book', timestamp: 0 });
    const reverted = receiveDirectorSignal(pending, { tier: 'medium', paneId: 'board', timestamp: 1400 });
    expect(reverted.pendingSwitch).toBeNull();
    expect(tickAutoDirector(reverted, 1600).activePaneId).toBe('board');

    const newPending = receiveDirectorSignal(pending, { tier: 'medium', paneId: 'video', timestamp: 1400 });
    expect(newPending.pendingSwitch).toMatchObject({ paneId: 'video', dueAt: 2900 });
    expect(tickAutoDirector(newPending, 1500)).toBe(newPending);
    expect(tickAutoDirector(newPending, 2900).activePaneId).toBe('video');
  });

  it.each(['pointer-hover', 'video-playback'] as const)('keeps the stage and pending timer on %s', (kind) => {
    expect(classifyCollabSignalTier(kind)).toBe('weak');
    const state = onBoard();
    expect(receiveDirectorSignal(state, { kind, paneId: 'video', timestamp: 0 })).toBe(state);
    const pending = receiveDirectorSignal(state, { tier: 'medium', paneId: 'book', timestamp: 100 });
    const morePanes = [...openPanes, { paneId: 'extra', kind: 'web', title: '网页' }];
    const weak = receiveDirectorSignal(pending, { kind, paneId: 'video', timestamp: 2000, openPanes: morePanes });
    expect(weak).toEqual({ ...pending, openPanes: morePanes });
    expect(weak.pendingSwitch).toBe(pending.pendingSwitch);
  });

  it('snaps on pin changes and holds the stage until the pin clears', () => {
    const pending = receiveDirectorSignal(onBoard(), { tier: 'medium', paneId: 'book', timestamp: 0 });
    const pinned = receiveDirectorSignal(pending, { tier: 'weak', paneId: 'video', stagePinnedPaneId: 'notes', timestamp: 10 });
    expect(pinned).toMatchObject({ stagePinnedPaneId: 'notes', presenterPaneId: 'notes', activePaneId: 'notes', pendingSwitch: null,
      toast: { paneId: 'notes', title: '笔记', timestamp: 10 } });
    expect(receiveDirectorSignal(pinned, { kind: 'laser', paneId: 'book', timestamp: 20 })).toBe(pinned);
    expect(receiveDirectorSignal(pinned, { kind: 'zoom', paneId: 'board', timestamp: 30 })).toBe(pinned);

    const repinned = receiveDirectorSignal(pinned, { paneId: 'video', stagePinnedPaneId: 'book', timestamp: 40 });
    expect(repinned).toMatchObject({ stagePinnedPaneId: 'book', presenterPaneId: 'book', activePaneId: 'book' });
    expect(receiveDirectorSignal(repinned, { kind: 'writing', paneId: 'board', stagePinnedPaneId: null, timestamp: 50 }))
      .toMatchObject({ stagePinnedPaneId: null, presenterPaneId: 'board', activePaneId: 'board' });
  });

  it('records committed presenter changes during manual override and returns to the latest presenter pane', () => {
    const pending = receiveDirectorSignal(onBoard(), { tier: 'medium', paneId: 'book', timestamp: 0 });
    const manual = selectManualDirectorPane(pending, 'notes');
    expect(manual).toMatchObject({ manualOverridePaneId: 'notes', activePaneId: 'notes', pendingSwitch: null });
    const strong = receiveDirectorSignal(manual, { kind: 'laser', paneId: 'book', timestamp: 20 });
    const medium = receiveDirectorSignal(strong, { kind: 'page-turn', paneId: 'video', timestamp: 100 });
    const updated = tickAutoDirector(medium, 1600);
    expect(updated).toMatchObject({ activePaneId: 'notes', presenterPaneId: 'video', recentPaneIds: ['video', 'book', 'board'], toast: null });
    expect(returnToPresenter(updated)).toMatchObject({ activePaneId: 'video', manualOverridePaneId: null });

    const pinned = receiveDirectorSignal(updated, { paneId: 'board', stagePinnedPaneId: 'board', timestamp: 1700 });
    expect(pinned.activePaneId).toBe('notes');
    expect(returnToPresenter(pinned)).toMatchObject({ activePaneId: 'board', manualOverridePaneId: null });
  });
});

describe('Auto-Director stage layouts', () => {
  it('pairs the two most recent panes with the reference on top regardless of activity order', () => {
    const bookActive = receiveDirectorSignal(onBoard(), { kind: 'focus-pane', paneId: 'book', timestamp: 10 });
    const split = setDirectorLayoutMode(bookActive, 'split-1-1');
    expect(split.splitRatio).toBe(DEFAULT_SPLIT_RATIO);
    expect(resolveDirectorStagePanes(split)).toEqual({
      primaryPaneId: 'book', secondaryPaneId: 'board', topPaneId: 'book', bottomPaneId: 'board',
      capsulePanes: [openPanes[2], openPanes[3]],
    });
    const boardActive = receiveDirectorSignal(split, { kind: 'writing', paneId: 'board', timestamp: 20 });
    expect(resolveDirectorStagePanes(boardActive)).toMatchObject({
      primaryPaneId: 'board', secondaryPaneId: 'book', topPaneId: 'book', bottomPaneId: 'board',
    });
  });

  it('keeps the previous pane above the current pane for matching kinds and returns to the active pane in single layout', () => {
    const notesActive = receiveDirectorSignal(onBoard(), { kind: 'writing', paneId: 'notes', timestamp: 30 });
    const split = setDirectorLayoutMode(notesActive, 'split-1-1');
    expect(resolveDirectorStagePanes(split)).toMatchObject({ topPaneId: 'board', bottomPaneId: 'notes' });
    expect(resolveDirectorStagePanes(setDirectorLayoutMode(split, 'single'))).toEqual({
      primaryPaneId: 'notes', secondaryPaneId: null, topPaneId: 'notes', bottomPaneId: null,
      capsulePanes: [openPanes[0], openPanes[1], openPanes[3]],
    });
  });

  it('uses another open pane when there is no recent second pane and clamps the split ratio', () => {
    const split = setDirectorLayoutMode(onBoard(), 'split-1-1');
    expect(resolveDirectorStagePanes(split)).toMatchObject({ topPaneId: 'book', bottomPaneId: 'board' });
    expect(setDirectorSplitRatio(split, 0.1).splitRatio).toBe(MIN_SPLIT_RATIO);
    expect(setDirectorSplitRatio(split, 0.8).splitRatio).toBe(MAX_SPLIT_RATIO);
    expect(setDirectorSplitRatio(split, NaN)).toBe(split);
  });
});
