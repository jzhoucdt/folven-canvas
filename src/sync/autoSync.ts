import { deferDuringWritingFreeze, isWritingFrozen } from '../runtime/writingFreeze';

interface AutoSyncOptions {
  run(): Promise<unknown>;
  attempts(): number;
  changed(): boolean;
  hasConflicts(): Promise<boolean>;
  inFlight?(): boolean;
  shouldRetry?(): boolean;
  onOnline?(): void;
}

const retryDelays = [20_000, 60_000, 180_000, 600_000];
const focusedIdleDelay = 60_000;
const unfocusedIdleDelay = 240_000;

const isOffline = () => globalThis.navigator?.onLine === false;

export function installAutoSync(options: AutoSyncOptions) {
  let closed = false;
  let running = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelDeferred: (() => void) | undefined;
  let editDue: number | undefined;
  let halted = false;
  let focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  let waitingForIdle = false;
  let waitingForRetry = false;
  const active = () => !closed && document.visibilityState === 'visible' && !isOffline();

  function clearScheduledSync() {
    clearTimeout(retryTimer);
    waitingForIdle = false;
    waitingForRetry = false;
  }

  function scheduleNext(delay: number, idle = false) {
    clearScheduledSync();
    if (!halted && active()) {
      waitingForIdle = idle;
      retryTimer = setTimeout(sync, delay);
    }
  }

  async function sync() {
    if (running || halted || !active()) return;
    clearScheduledSync();
    cancelDeferred?.();
    cancelDeferred = undefined;
    if (isWritingFrozen()) {
      cancelDeferred = deferDuringWritingFreeze('auto-sync', () => void sync());
      return;
    }
    running = true;
    if (!options.inFlight?.()) editDue = undefined;
    let blocked = false;
    let failed = false;
    try {
      const result = await options.run();
      failed = Boolean(result);
      if (!active()) return;
      blocked = await options.hasConflicts();
    } catch {
      failed = true;
    } finally {
      running = false;
      if (options.shouldRetry?.() === false) halted = true;
      const attempts = options.attempts();
      if (!halted && active() && !blocked) {
        if (attempts || failed) {
          editDue = undefined;
          scheduleNext(retryDelays[Math.min(Math.max(0, attempts - 1), retryDelays.length - 1)]);
          waitingForRetry = true;
        } else if (editDue !== undefined) scheduleNext(Math.max(0, editDue - Date.now()));
        else if (options.changed()) scheduleNext(20_000);
        else scheduleNext(focused ? focusedIdleDelay : unfocusedIdleDelay, true);
      }
    }
  }

  function pause() {
    clearScheduledSync();
    cancelDeferred?.();
    cancelDeferred = undefined;
    editDue = undefined;
  }

  function handleOnline() {
    if (closed || halted || isOffline()) return;
    options.onOnline?.();
    void sync();
  }

  function visibilityChanged() {
    if (active()) void sync();
    else pause();
  }

  function windowFocused() {
    const recover = !focused && waitingForIdle;
    focused = true;
    if (recover) void sync();
  }

  function windowBlurred() {
    if (!focused) return;
    focused = false;
    if (waitingForIdle) scheduleNext(unfocusedIdleDelay, true);
  }

  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', pause);
  window.addEventListener('focus', windowFocused);
  window.addEventListener('blur', windowBlurred);
  document.addEventListener('visibilitychange', visibilityChanged);
  scheduleNext(150);
  return {
    sync,
    halt() {
      halted = true;
      pause();
    },
    resetHalt() {
      halted = false;
      waitingForRetry = false;
    },
    queueChanged(added: boolean, pending: number) {
      if (!pending) editDue = undefined;
      if (!added || halted || !active() || waitingForRetry || options.attempts() > 0) return;
      editDue = Date.now() + 2000;
      if (!running) scheduleNext(2000);
    },
    close() {
      closed = true;
      pause();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', pause);
      window.removeEventListener('focus', windowFocused);
      window.removeEventListener('blur', windowBlurred);
      document.removeEventListener('visibilitychange', visibilityChanged);
    },
  };
}
