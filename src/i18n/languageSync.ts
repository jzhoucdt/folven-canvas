import { isMissingSyncEndpoint, SyncHttpError, type AccountPreferences } from '../sync/syncClient';
import { useI18nStore, type LanguageRevision } from './index';
import { normalizeLanguageHint } from './types';

const editDebounceMs = 400;
const pollMs = 30_000;

export interface LanguagePreferenceClient {
  getPreferences: (signal: AbortSignal) => Promise<unknown>;
  patchPreferences: (patch: AccountPreferences, signal: AbortSignal) => Promise<unknown>;
}

export function folvenIdLanguageClient(canvas: LanguagePreferenceClient, folvenId: LanguagePreferenceClient): LanguagePreferenceClient {
  // Select one endpoint for both reads and writes so the revisions refer to the same preference.
  let useCanvas = false;
  return {
    async getPreferences(signal) {
      if (!useCanvas) {
        try { return await folvenId.getPreferences(signal); }
        catch (error) {
          if (signal.aborted || !isMissingSyncEndpoint(error)) throw error;
          useCanvas = true;
        }
      }
      return canvas.getPreferences(signal);
    },
    patchPreferences: (patch, signal) => useCanvas
      ? canvas.patchPreferences(patch, signal)
      : folvenId.patchPreferences(patch, signal),
  };
}

function parseCloudRevision(response: unknown): LanguageRevision | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const fields = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const outer = fields(response);
  const data = fields(outer.data);
  const user = fields(data.user ?? outer.user);
  const record = { ...outer, ...data, ...user, ...fields(user.profile), ...fields(data.profile ?? outer.profile) };
  const prefs = { ...fields(record.preferences), ...fields(record.prefs_json) };
  const language = normalizeLanguageHint(prefs.language ?? record.language);
  if (!language) return undefined;
  const rawUpdatedAt = prefs.language_updated_at ?? prefs.languageUpdatedAt ?? record.language_updated_at ?? record.languageUpdatedAt;
  const parsed = typeof rawUpdatedAt === 'number' ? rawUpdatedAt
    : typeof rawUpdatedAt === 'string' ? Date.parse(rawUpdatedAt) : NaN;
  return { preference: language, updatedAt: Number.isFinite(new Date(parsed).getTime()) ? parsed : null };
}

export function startLanguageSync(client: LanguagePreferenceClient, scope: string): () => void {
  const store = useI18nStore;
  const controller = new AbortController();
  const { signal } = controller;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let runAgain = false;
  let unsupported = false;

  store.getState().selectScope(scope);
  let poll = setInterval(onWake, pollMs);

  async function synchronize(): Promise<void> {
    if (signal.aborted || unsupported || debounce !== undefined || navigator.onLine === false || store.getState().scope !== scope) return;
    if (running) {
      runAgain = true;
      return;
    }

    running = true;
    let patchEditCount: number | undefined;
    try {
      const cloud = parseCloudRevision(await client.getPreferences(signal));
      if (signal.aborted || store.getState().scope !== scope) return;
      const { preference, updatedAt, editCount } = store.getState();
      if (cloud && (updatedAt === null || (cloud.updatedAt !== null && cloud.updatedAt >= updatedAt))) {
        store.getState().acceptCloudLanguage(scope, cloud);
        return;
      }
      if (debounce !== undefined || updatedAt === null) return;

      patchEditCount = editCount;
      const response = await client.patchPreferences({
        language: preference,
        language_updated_at: new Date(updatedAt).toISOString(),
      }, signal);
      const saved = parseCloudRevision(response);
      if (saved && !signal.aborted) store.getState().acceptCloudLanguage(scope, saved);
    } catch (error) {
      if (!signal.aborted && error instanceof SyncHttpError && (error.status === 400 || error.status === 422) &&
          store.getState().scope === scope && store.getState().editCount === patchEditCount) {
        unsupported = true;
        clearInterval(poll);
      }
    } finally {
      running = false;
      if (runAgain && !signal.aborted) {
        runAgain = false;
        void synchronize();
      }
    }
  }

  const unsubscribe = store.subscribe((state, previous) => {
    if (state.scope !== scope || state.editCount === previous.editCount) return;
    if (unsupported) {
      unsupported = false;
      poll = setInterval(onWake, pollMs);
    }
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      void synchronize();
    }, editDebounceMs);
  });
  function onWake() { void synchronize(); }
  window.addEventListener('focus', onWake);
  window.addEventListener('online', onWake);
  void synchronize();

  return () => {
    controller.abort();
    unsubscribe();
    clearTimeout(debounce);
    clearInterval(poll);
    window.removeEventListener('focus', onWake);
    window.removeEventListener('online', onWake);
  };
}
