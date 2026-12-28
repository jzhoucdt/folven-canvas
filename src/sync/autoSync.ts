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

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function installAutoSync(options: AutoSyncOptions) {
  let closed = false;
  let running = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelDeferred: (() => void) | undefined;
  let editDue: number | undefined;
  let halted = false;
  const active = () => !closed && document.visibilityState === 'visible';

  function scheduleNext(delay: number) {
    clearTimeout(retryTimer);
    if (!halted && active() && !isOffline()) retryTimer = setTimeout(sync, delay);
  }

  async function sync() {
    if (running || halted || !active() || isOffline()) return;
    clearTimeout(retryTimer);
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
      if (!active()) return;
    } catch {
      failed = true;
    } finally {
      running = false;
      if (options.shouldRetry?.() === false) halted = true;
      const attempts = options.attempts();
      if (!halted && active() && !blocked && !isOffline()) {
        const inBackoff = attempts > 0 || failed;
        const delay = inBackoff ? retryDelays[Math.min(Math.max(0, attempts - 1), retryDelays.length - 1)]
          : options.changed() ? 20_000 : 60_000;
        if (inBackoff) editDue = undefined;
        scheduleNext(editDue === undefined ? delay : Math.max(0, editDue - Date.now()));
      }
    }
  }

  function handleOnline() {
    if (closed) return;
    options.onOnline?.();
    if (!halted && active()) void sync();
  }

  function handleOffline() {
    clearTimeout(retryTimer);
    cancelDeferred?.();
    cancelDeferred = undefined;
    editDue = undefined;
  }

  function visibilityChanged() {
    if (active() && !isOffline()) void sync();
    else {
      clearTimeout(retryTimer);
      cancelDeferred?.();
      cancelDeferred = undefined;
      editDue = undefined;
    }
  }

  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  document.addEventListener('visibilitychange', visibilityChanged);
  scheduleNext(150);
  return {
    sync,
    halt() {
      halted = true;
      clearTimeout(retryTimer);
      cancelDeferred?.();
      cancelDeferred = undefined;
    },
    resetHalt() { halted = false; },
    queueChanged(added: boolean, pending: number) {
      if (!pending) editDue = undefined;
      if (!added || halted || !active() || isOffline() || options.attempts() > 0) return;
      editDue = Date.now() + 2000;
      if (!running) scheduleNext(2000);
    },
    close() {
      closed = true;
      clearTimeout(retryTimer);
      cancelDeferred?.();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', visibilityChanged);
    },
  };
}
