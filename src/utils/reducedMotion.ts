const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

type ReducedMotionListener = (reduced: boolean) => void;

const listeners = new Set<ReducedMotionListener>();
let boundMatchMedia: typeof window.matchMedia | null = null;
let mediaQuery: MediaQueryList | null = null;
let cachedReduced = false;

const handleChange = (event: MediaQueryListEvent) => {
  const next = Boolean(event.matches);
  if (next === cachedReduced) return;
  cachedReduced = next;
  for (const listener of listeners) listener(next);
};

function detachMediaQuery() {
  if (!mediaQuery) return;
  if (typeof mediaQuery.removeEventListener === 'function') {
    mediaQuery.removeEventListener('change', handleChange);
  } else if (typeof mediaQuery.removeListener === 'function') {
    mediaQuery.removeListener(handleChange);
  }
  mediaQuery = null;
  boundMatchMedia = null;
}

function ensureBound(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    detachMediaQuery();
    cachedReduced = false;
    return null;
  }
  if (boundMatchMedia !== window.matchMedia) {
    detachMediaQuery();
    boundMatchMedia = window.matchMedia;
    const nextQuery = window.matchMedia(REDUCED_MOTION_QUERY);
    if (nextQuery) {
      mediaQuery = nextQuery;
      cachedReduced = Boolean(nextQuery.matches);
      if (typeof nextQuery.addEventListener === 'function') {
        nextQuery.addEventListener('change', handleChange);
      } else if (typeof nextQuery.addListener === 'function') {
        nextQuery.addListener(handleChange);
      }
    } else {
      cachedReduced = false;
    }
  }
  return mediaQuery;
}

export function prefersReducedMotion(): boolean {
  const query = ensureBound();
  if (!query) return false;
  cachedReduced = Boolean(query.matches);
  return cachedReduced;
}

export function subscribeReducedMotion(listener: ReducedMotionListener): () => void {
  ensureBound();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
