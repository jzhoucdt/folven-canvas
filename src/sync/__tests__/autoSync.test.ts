import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAutoSync } from '../autoSync';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';

describe('auto sync scheduler', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    const documentTarget = new EventTarget();
    Object.defineProperty(documentTarget, 'visibilityState', { get: () => visibility });
    globalThis.document = documentTarget as Document;
    globalThis.window = new EventTarget() as Window & typeof globalThis;
  });

  afterEach(() => {
    resetWritingFreezeForTest();
    vi.useRealTimers();
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
  });

  it('coalesces scheduled, online and edit triggers until cooldown and cancels on close', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = installAutoSync({ run, attempts: () => 0, changed: () => false, hasConflicts: async () => false });
    enterWritingFreeze();
    await vi.advanceTimersByTimeAsync(150);
    window.dispatchEvent(new Event('online'));
    scheduler.queueChanged(true, 1);
    await vi.advanceTimersByTimeAsync(2000);
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(499);
    await scheduler.sync();
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(run).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    enterWritingFreeze();
    await vi.advanceTimersByTimeAsync(60_000);
    scheduler.close();
    exitWritingFreeze(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(run).toHaveBeenCalledOnce();
  });

  it('keeps one timer chain when triggers overlap', async () => {
    let resolve!: () => void;
    const run = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const scheduler = installAutoSync({ run, attempts: () => 0, changed: () => false, hasConflicts: async () => false });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(150);
    expect(run).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(run).toHaveBeenCalledOnce();
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    scheduler.close();
  });

  it('pauses hidden polling and resumes immediately when visible', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = installAutoSync({ run, attempts: () => 0, changed: () => false, hasConflicts: async () => false });
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    scheduler.close();
  });

  it('uses four-minute idle polling when initially unfocused and polls immediately on focus', async () => {
    Object.defineProperty(document, 'hasFocus', { value: () => false });
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = installAutoSync({ run, attempts: () => 0, changed: () => false, hasConflicts: async () => false });
    await vi.advanceTimersByTimeAsync(150);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(239_999);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(4);
    scheduler.close();
  });

  it('backs off an existing idle wait on blur and keeps the two-second edit schedule', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = installAutoSync({ run, attempts: () => 0, changed: () => false, hasConflicts: async () => false });
    await vi.advanceTimersByTimeAsync(150);
    window.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledOnce();

    scheduler.queueChanged(true, 1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);

    scheduler.queueChanged(true, 1);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(1999);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(3);
    scheduler.close();
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('halts after a non-retryable failure until explicitly reset', async () => {
    let retryable = false;
    const run = vi.fn().mockResolvedValue('access denied');
    const scheduler = installAutoSync({ run, attempts: () => 1, changed: () => false, hasConflicts: async () => false,
      shouldRetry: () => retryable });
    await vi.advanceTimersByTimeAsync(150);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(600_000);
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    scheduler.queueChanged(true, 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledOnce();
    retryable = true;
    scheduler.resetHalt();
    await scheduler.sync();
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.halt();
    scheduler.queueChanged(true, 2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    scheduler.close();
  });

  it('pauses edit-triggered pushes while offline and flushes after returning online', async () => {
    let online = false;
    const originalNavigator = globalThis.navigator;
    vi.stubGlobal('navigator', { get onLine() { return online; } });
    try {
      let attempts = 5;
      const onOnline = vi.fn(() => { attempts = 0; });
      const run = vi.fn().mockResolvedValue(undefined);
      const scheduler = installAutoSync({
        run, attempts: () => attempts, changed: () => false, hasConflicts: async () => false, onOnline,
      });
      await vi.advanceTimersByTimeAsync(150);
      for (let i = 1; i <= 10; i++) {
        scheduler.queueChanged(true, i);
        await vi.advanceTimersByTimeAsync(2500);
      }
      expect(run).not.toHaveBeenCalled();
      expect(attempts).toBe(5);
      online = true;
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(onOnline).toHaveBeenCalledOnce();
      expect(attempts).toBe(0);
      expect(run).toHaveBeenCalledOnce();
      scheduler.close();
    } finally {
      vi.stubGlobal('navigator', originalNavigator);
    }
  });

  it('pauses 2s edit pushes during retry backoff and continues slow probes past 8 failures', async () => {
    let attempts = 0;
    const run = vi.fn(async () => {
      attempts++;
      return 'network timeout';
    });
    const scheduler = installAutoSync({
      run, attempts: () => attempts, changed: () => false, hasConflicts: async () => false,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(run).toHaveBeenCalledTimes(1);
    // While in retry backoff (attempts > 0), rapid edits must not trigger 2s pushes.
    for (let i = 1; i <= 5; i++) {
      scheduler.queueChanged(true, i);
      await vi.advanceTimersByTimeAsync(2500);
    }
    expect(run).toHaveBeenCalledTimes(1);
    // Advance through retries past 8 attempts and verify slow periodic probes continue.
    attempts = 9;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(run).toHaveBeenCalledTimes(3);
    scheduler.close();
  });
});
