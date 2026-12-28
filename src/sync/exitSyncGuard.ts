import { formatNetworkError, isTransientNetworkError } from './networkGuard';

export interface ExitDirtyState {
  pendingSyncOps: number;
  hasActiveUploads: boolean;
  dirtyLocalPersistence: boolean;
}

export function isExitDirty(state: ExitDirtyState): boolean {
  return state.pendingSyncOps > 0 || state.hasActiveUploads || state.dirtyLocalPersistence;
}

export interface ExitSyncGuardDependencies {
  listen: (handler: () => void) => Promise<() => void>;
  exit: () => Promise<void>;
  readState: () => Promise<ExitDirtyState>;
  flush: () => Promise<void>;
  push: () => Promise<void>;
  persistPending: (state: ExitDirtyState) => Promise<void>;
}

export interface ExitPrompt {
  phase: 'choose' | 'waiting' | 'saving';
  dirty: ExitDirtyState;
  progress: number;
  secondsLeft: number;
  error?: string;
}

const timeoutMs = 45_000;

function workLeft(state: ExitDirtyState) {
  return state.pendingSyncOps + Number(state.hasActiveUploads) + Number(state.dirtyLocalPersistence);
}

export function createExitSyncGuard(deps: ExitSyncGuardDependencies, render: (prompt: ExitPrompt | null) => void) {
  let disposed = false;
  let checking = false;
  let exiting = false;
  let prompt: ExitPrompt | null = null;
  let unlisten: (() => void) | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let cancelPushRetry: (() => void) | undefined;
  let attempt = 0;

  // Invalidate late completions when the user cancels or switches to immediate exit.
  function stopWaiting() {
    clearInterval(poll);
    clearTimeout(timeout);
    cancelPushRetry?.();
    cancelPushRetry = undefined;
    return ++attempt;
  }

  function show(dirty: ExitDirtyState, error?: string) {
    stopWaiting();
    prompt = { phase: 'choose', dirty, progress: 0, secondsLeft: timeoutMs / 1000, error };
    render(prompt);
  }

  function reportFailure(error: string) {
    show(prompt?.dirty ?? { pendingSyncOps: 0, hasActiveUploads: false, dirtyLocalPersistence: true }, error);
  }

  async function listen() {
    try {
      const cleanup = await deps.listen(requestClose);
      if (disposed) cleanup();
      else unlisten = cleanup;
    } catch {
      if (!disposed) retry = setTimeout(listen, 1000);
    }
  }

  async function finish() {
    stopWaiting();
    exiting = true;
    try {
      unlisten!();
      unlisten = undefined;
      await deps.exit();
    } catch {
      if (disposed) return;
      exiting = false;
      if (!unlisten) void listen();
      reportFailure('退出失败，请重试。');
    }
  }

  async function requestClose() {
    if (disposed || checking || exiting || prompt) return;
    checking = true;
    try {
      const dirty = await deps.readState();
      if (disposed) return;
      if (isExitDirty(dirty)) show(dirty);
      else await finish();
    } catch {
      if (!disposed) reportFailure('无法读取同步状态，请重试。');
    } finally {
      checking = false;
    }
  }

  async function exitNow() {
    if (disposed || exiting || !prompt || prompt.phase === 'saving') return;
    const id = stopWaiting();
    prompt = { ...prompt, phase: 'saving', error: undefined };
    render(prompt);
    try {
      await deps.flush();
      if (id !== attempt) return;
      const dirty = await deps.readState();
      if (id !== attempt) return;
      if (dirty.dirtyLocalPersistence) {
        show(dirty, '本地更改尚未保存，请重试。');
        return;
      }
      if (isExitDirty(dirty)) await deps.persistPending(dirty);
      if (id === attempt) await finish();
    } catch {
      if (id === attempt) reportFailure('本地保存失败，请重试。');
    }
  }

  async function wait() {
    if (disposed || exiting || prompt?.phase !== 'choose') return;
    const id = stopWaiting();
    const deadline = Date.now() + timeoutMs;
    let total = workLeft(prompt.dirty);
    prompt = { ...prompt, phase: 'waiting', error: undefined };
    render(prompt);
    timeout = setTimeout(exitNow, timeoutMs);
    try {
      await deps.flush();
      if (id !== attempt) return;
      let pushing = false;
      let refreshing = false;
      async function refresh() {
        if (refreshing || id !== attempt) return;
        refreshing = true;
        try {
          const dirty = await deps.readState();
          if (id !== attempt || !prompt) return;
          if (!pushing && !isExitDirty(dirty)) {
            await finish();
            return;
          }
          const remaining = workLeft(dirty);
          total = Math.max(total, remaining, 1);
          prompt = {
            ...prompt, dirty,
            progress: Math.min(99, Math.round((1 - remaining / total) * 100)),
            secondsLeft: Math.max(0, Math.ceil((deadline - Date.now()) / 1000)),
          };
          render(prompt);
        } catch {
          if (id === attempt) reportFailure('无法读取同步状态，请重试。');
        } finally {
          refreshing = false;
        }
      }
      await refresh();
      if (id !== attempt) return;
      poll = setInterval(refresh, 500);
      let pushRetryDelayMs = 1500;
      while (id === attempt && prompt && prompt.dirty.pendingSyncOps > 0) {
        pushing = true;
        let pushError: unknown;
        try {
          await deps.push();
        } catch (error) {
          pushError = error;
        } finally {
          pushing = false;
        }
        if (id !== attempt) return;
        if (pushError === undefined) {
          await refresh();
          break;
        }
        const transient = isTransientNetworkError(pushError);
        const remainingMs = deadline - Date.now();
        if (transient && remainingMs > pushRetryDelayMs) {
          if (prompt) {
            prompt = { ...prompt, error: `${formatNetworkError(pushError)}，正在重试…` };
            render(prompt);
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              cancelPushRetry = undefined;
              resolve();
            }, pushRetryDelayMs);
            cancelPushRetry = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          if (id !== attempt) return;
          pushRetryDelayMs = Math.min(pushRetryDelayMs * 2, 8000);
          await refresh();
          continue;
        }
        const detail = pushError instanceof Error && pushError.message ? pushError.message : '请重试或立即退出。';
        reportFailure(transient ? `${formatNetworkError(pushError)}，请重试或立即退出。` : `同步失败：${detail}`);
        return;
      }
    } catch {
      if (id === attempt) reportFailure('本地保存失败，请重试。');
    }
  }

  void listen();
  return {
    wait,
    exitNow,
    cancel() {
      if (exiting || disposed) return;
      stopWaiting();
      prompt = null;
      render(null);
    },
    dispose() {
      disposed = true;
      stopWaiting();
      clearTimeout(retry);
      unlisten?.();
    },
  };
}
