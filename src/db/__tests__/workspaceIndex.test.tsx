// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { useInkStore } from '../../store/useInkStore';
import type { MarkdownNote, Stroke } from '../../types/ink';
import * as fts from '../ftsIndex';
import { inkDb } from '../inkDb';
import { FTS_INDEX_DEBOUNCE_MS, FTS_INDEX_MAX_WAIT_MS, useWorkspaceIndex } from '../workspaceIndex';

const targetId = 'board:freeze';
const note: MarkdownNote = {
  id: 'note', targetId, content: 'before', x: 0, y: 0, width: 10, height: 10,
  collapsed: false, createdAt: 1, updatedAt: 1,
};
const bbox = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
const stroke: Stroke = {
  id: 'stroke', targetId, layerId: 'ink', bbox, points: [], cluster_id: 'cluster', dirty: false,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#000000', size: 1, opacity: 1, smoothing: 0 },
  transcription: { clusterId: 'cluster', text: 'recognized', source: 'local-ocr', bbox, updatedAt: 1 },
  createdAt: 1, updatedAt: 1,
};

describe('workspace index writing freeze', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(fts, 'replaceTargetFts').mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    resetWritingFreezeForTest();
    useInkStore.setState(useInkStore.getInitialState(), true);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('defers markdown and handwriting independently and restarts debounce on a newer edit', async () => {
    renderHook(() => useWorkspaceIndex(true));
    enterWritingFreeze();
    useInkStore.setState({ notesByTarget: { [targetId]: [note] }, strokesByTarget: { [targetId]: [stroke] } });
    await vi.advanceTimersByTimeAsync(2500);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
    useInkStore.setState({ notesByTarget: { [targetId]: [{ ...note, content: 'after' }] } });
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(499);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fts.replaceTargetFts).toHaveBeenCalledOnce();
    expect(fts.replaceTargetFts).toHaveBeenCalledWith(targetId, 'handwriting', [expect.objectContaining({ text: 'recognized' })],
      inkDb, expect.any(Function));
    await vi.advanceTimersByTimeAsync(1);
    expect(fts.replaceTargetFts).toHaveBeenCalledTimes(2);
    expect(fts.replaceTargetFts).toHaveBeenLastCalledWith(targetId, 'markdown', [expect.objectContaining({ text: 'after' })],
      inkDb, expect.any(Function));
  });

  it('cancels already deferred and still debouncing updates on unmount', async () => {
    const view = renderHook(() => useWorkspaceIndex(true));
    enterWritingFreeze();
    useInkStore.setState({ notesByTarget: { [targetId]: [note] } });
    await vi.advanceTimersByTimeAsync(2500);
    useInkStore.setState({ strokesByTarget: { [targetId]: [stroke] } });
    view.unmount();
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(3000);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
  });

  it('flushes a continuously updated target at maxWait and starts another cycle', async () => {
    renderHook(() => useWorkspaceIndex(true));
    let current = stroke;
    useInkStore.setState({ strokesByTarget: { [targetId]: [current] } });
    for (let index = 0; index < 7; index += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      current = { ...current, transcription: { ...current.transcription!, text: `recognized ${index}`, updatedAt: index + 2 } };
      useInkStore.setState({ strokesByTarget: { [targetId]: [current] } });
    }
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fts.replaceTargetFts).toHaveBeenCalledTimes(1);
    current = { ...current, transcription: { ...current.transcription!, text: 'next cycle', updatedAt: 20 } };
    useInkStore.setState({ strokesByTarget: { [targetId]: [current] } });
    await vi.advanceTimersByTimeAsync(FTS_INDEX_DEBOUNCE_MS);
    expect(fts.replaceTargetFts).toHaveBeenCalledTimes(2);
  });

  it('keeps maxWait deferred throughout an active writing freeze', async () => {
    renderHook(() => useWorkspaceIndex(true));
    enterWritingFreeze();
    useInkStore.setState({ strokesByTarget: { [targetId]: [stroke] } });
    await vi.advanceTimersByTimeAsync(FTS_INDEX_MAX_WAIT_MS + 1000);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(501);
    expect(fts.replaceTargetFts).toHaveBeenCalledOnce();
  });

  it('defers a rebuild if writing resumes during a database read', async () => {
    let resolveNotes!: (notes: MarkdownNote[]) => void;
    const read = new Promise<MarkdownNote[]>((resolve) => { resolveNotes = resolve; });
    vi.spyOn(inkDb.notes, 'where').mockReturnValue({ equals: () => ({ toArray: () => read }) } as
      unknown as ReturnType<typeof inkDb.notes.where>);
    renderHook(() => useWorkspaceIndex(true));
    useInkStore.setState({ notesByTarget: { [targetId]: [note] } });
    useInkStore.setState({ notesByTarget: {} });
    await vi.advanceTimersByTimeAsync(FTS_INDEX_DEBOUNCE_MS);
    enterWritingFreeze();
    resolveNotes([note]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(501);
    expect(fts.replaceTargetFts).toHaveBeenCalledOnce();
  });
});
