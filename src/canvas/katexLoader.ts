import type { KatexOptions } from 'katex';

type KatexModule = typeof import('katex').default;

let cachedKatex: KatexModule | null = null;
let loadingPromise: Promise<KatexModule> | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) listener();
}

export function getLoadedKatex(): KatexModule | null {
  return cachedKatex;
}

export function isKatexLoaded(): boolean {
  return cachedKatex !== null;
}

export function subscribeKatexLoaded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function loadKatex(): Promise<KatexModule> {
  if (cachedKatex) return Promise.resolve(cachedKatex);
  if (!loadingPromise) {
    loadingPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([mod]) => {
      cachedKatex = mod.default;
      notifyListeners();
      return cachedKatex;
    }).catch((error) => {
      loadingPromise = null;
      throw error;
    });
  }
  return loadingPromise;
}

export function renderKatexToString(latex: string, options?: KatexOptions): string | null {
  if (!cachedKatex) {
    void loadKatex().catch(() => undefined);
    return null;
  }
  return cachedKatex.renderToString(latex, options);
}

export function resetKatexLoaderForTest() {
  cachedKatex = null;
  loadingPromise = null;
}
