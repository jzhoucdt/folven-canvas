import { registerWebPaneCleanup, type RuntimeAdapter, type WebPaneAction, type WebPaneAnchor, type WebPaneBounds,
  type WebPaneNavigation } from '../runtime/adapter';
import { randomUuid } from '../utils/randomUuid';

const hidden = { x: 0, y: 0, width: 0, height: 0 };
const MAX_PARKED_WEB_PANES = 3;
const PARKED_WEB_PANE_TTL_MS = 10 * 60 * 1000;

type WebPaneBridge = NonNullable<RuntimeAdapter['webPane']>;

interface PaneMount {
  onError: () => void;
  onNavigation: (state: WebPaneNavigation) => void;
  disconnect: () => void;
}

interface PaneSession {
  id: string;
  bridge: WebPaneBridge;
  resourceId?: string;
  profileScope?: string;
  mount?: PaneMount;
  lastNavigation?: WebPaneNavigation;
  started: boolean;
  opened: boolean;
  closed: boolean;
  ready: Promise<void>;
  cancelOpen: () => void;
  open: (bounds: WebPaneBounds) => void;
  bounds: WebPaneBounds;
  requestedBounds: WebPaneBounds;
  moving: boolean;
  closing?: Promise<void>;
}

const sessions = new Set<PaneSession>();
// Insertion order tracks when panes were last parked in this window.
const parkedPanes = new Map<PaneSession, ReturnType<typeof setTimeout>>();

interface VisiblePaneEntry {
  id: string;
  host: HTMLElement;
  isVisible: () => boolean;
}

const visiblePanes = new Map<string, VisiblePaneEntry>();

export function hitTestVisibleWebPane(clientX: number, clientY: number): { label: string; localX: number; localY: number } | null {
  for (const pane of visiblePanes.values()) {
    if (!pane.isVisible()) continue;
    const rect = pane.host.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
      return { label: pane.id, localX: clientX - rect.left, localY: clientY - rect.top };
    }
  }
  return null;
}

export function registerVisibleWebPaneForTests(id: string, host: HTMLElement, isVisible: () => boolean = () => true): () => void {
  visiblePanes.set(id, { id, host, isVisible });
  return () => visiblePanes.delete(id);
}

export function clearVisibleWebPanesForTests(): void {
  visiblePanes.clear();
}

function paneBounds(host: HTMLElement): WebPaneBounds {
  const rect = host.getBoundingClientRect();
  const x = Math.max(0, Math.ceil(rect.left));
  const y = Math.max(0, Math.ceil(rect.top));
  const width = Math.min(window.innerWidth, Math.floor(rect.right)) - x;
  const height = Math.min(window.innerHeight, Math.floor(rect.bottom)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : hidden;
}

function createSession(bridge: WebPaneBridge, url: string, resourceId?: string, profileScope?: string): PaneSession {
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const pane: PaneSession = {
    id: randomUuid(), bridge, resourceId, profileScope, ready, cancelOpen: resolveReady,
    started: false, opened: false, closed: false, bounds: hidden, requestedBounds: hidden, moving: false,
    open(bounds) {
      pane.started = true;
      pane.bounds = bounds;
      void bridge.open(pane.id, url, bounds, (state) => {
        if (pane.closed) return;
        pane.lastNavigation = state;
        pane.mount?.onNavigation(state);
      }, profileScope).then(() => {
        pane.opened = true;
        resolveReady();
        applyBounds(pane);
      }, (error: unknown) => {
        rejectReady(error);
        pane.mount?.onError();
        void evictPane(pane).catch(() => undefined);
      });
    },
  };
  sessions.add(pane);
  return pane;
}

function applyBounds(pane: PaneSession): void {
  if (!pane.opened || pane.closed || pane.moving) return;
  const { bounds, requestedBounds: next } = pane;
  if (bounds.x === next.x && bounds.y === next.y && bounds.width === next.width && bounds.height === next.height) return;
  pane.bounds = next;
  pane.moving = true;
  // Serialize native updates so an earlier resize or hide cannot finish after a resume.
  void pane.bridge.setBounds(pane.id, next).catch(() => {
    if (pane.closed) return;
    if (parkedPanes.has(pane)) void evictPane(pane).catch(() => undefined);
    else pane.mount?.onError();
  }).finally(() => {
    pane.moving = false;
    applyBounds(pane);
  });
}

function takeParkedPane(pane: PaneSession): void {
  clearTimeout(parkedPanes.get(pane));
  parkedPanes.delete(pane);
}

function forgetPane(pane: PaneSession): void {
  pane.closed = true;
  takeParkedPane(pane);
  pane.mount?.disconnect();
  if (!pane.started) pane.cancelOpen();
}

function evictPane(pane: PaneSession): Promise<void> {
  if (pane.closing) return pane.closing;
  forgetPane(pane);
  const close = () => pane.opened ? pane.bridge.close(pane.id) : undefined;
  pane.closing = (pane.opened ? pane.bridge.close(pane.id) : pane.ready.then(close, () => undefined))
    .finally(() => { sessions.delete(pane); });
  return pane.closing;
}

export async function evictNativeWebPane(resourceId: string): Promise<void> {
  const panes = [...sessions].filter((pane) => pane.resourceId === resourceId);
  await Promise.all(panes.map(evictPane));
}

export function clearNativeWebPanePool(): void {
  for (const pane of sessions) forgetPane(pane);
  sessions.clear();
  visiblePanes.clear();
}

async function prepareWebPaneCleanup(profileScope?: string): Promise<void> {
  const panes = [...sessions].filter((pane) => profileScope === undefined || pane.profileScope === profileScope);
  if (profileScope === undefined) clearNativeWebPanePool();
  else for (const pane of panes) {
    forgetPane(pane);
    sessions.delete(pane);
  }
  // Let issued opens finish before Rust closes the window's children.
  await Promise.allSettled(panes.map((pane) => pane.closing ?? pane.ready));
}

function parkPane(pane: PaneSession): void {
  for (const parked of parkedPanes.keys()) {
    if (parked.bridge === pane.bridge && parked.resourceId === pane.resourceId) {
      void evictPane(parked).catch(() => undefined);
    }
  }
  parkedPanes.set(pane, setTimeout(() => { void evictPane(pane).catch(() => undefined); }, PARKED_WEB_PANE_TTL_MS));
  pane.requestedBounds = hidden;
  applyBounds(pane);
  const oldest = parkedPanes.keys().next().value;
  if (parkedPanes.size > MAX_PARKED_WEB_PANES && oldest) void evictPane(oldest).catch(() => undefined);
}

export function mountNativePane(bridge: WebPaneBridge, host: HTMLElement, url: string, onError: () => void,
  onNavigation: (state: WebPaneNavigation) => void,
  { resourceId, profileScope, frozen: initiallyFrozen = false }: { resourceId?: string; profileScope?: string; frozen?: boolean } = {}) {
  registerWebPaneCleanup(prepareWebPaneCleanup);
  const parked = resourceId ? [...parkedPanes.keys()].find((pane) => pane.bridge === bridge && pane.resourceId === resourceId) : undefined;
  const reusable = parked?.profileScope === profileScope ? parked : undefined;
  if (reusable) takeParkedPane(reusable);
  else if (parked) void evictPane(parked).catch(() => undefined);

  const pane = reusable ?? createSession(bridge, url, resourceId, profileScope);
  const { id } = pane;
  let disposed = false;
  let frozen = initiallyFrozen;
  let frame = 0;

  function followDock() {
    pane.requestedBounds = frozen ? hidden : paneBounds(host);
    if (!pane.started && pane.requestedBounds !== hidden) pane.open(pane.requestedBounds);
    else applyBounds(pane);
  }

  function scheduleMeasure() {
    if (disposed || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      followDock();
    });
  }

  const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleMeasure);
  resizeObserver?.observe(host);
  function onScroll(event: Event) {
    if (!(event.target instanceof Node) || event.target.contains(host)) scheduleMeasure();
  }
  window.addEventListener('resize', scheduleMeasure);
  window.addEventListener('scroll', onScroll, true);
  const layoutObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(scheduleMeasure);
  for (let node: HTMLElement | null = host; node && node !== document.body; node = node.parentElement) {
    layoutObserver?.observe(node, { childList: true, attributeFilter: ['class', 'style', 'hidden'] });
  }

  function disconnect() {
    disposed = true;
    pane.mount = undefined;
    visiblePanes.delete(id);
    cancelAnimationFrame(frame);
    resizeObserver?.disconnect();
    layoutObserver?.disconnect();
    window.removeEventListener('resize', scheduleMeasure);
    window.removeEventListener('scroll', onScroll, true);
  }

  pane.mount = { onNavigation, onError, disconnect };
  visiblePanes.set(id, { id, host, isVisible: () => !disposed && pane.opened && !frozen });
  if (pane.lastNavigation) onNavigation(pane.lastNavigation);
  followDock();
  void pane.ready.then(scheduleMeasure, () => undefined);

  async function run<T>(work: () => Promise<T>): Promise<T> {
    await pane.ready;
    if (disposed) throw new Error('Web pane closed');
    return work();
  }

  return {
    navigate: (address: string) => run(() => bridge.navigate(id, address)),
    control: (action: WebPaneAction) => run(() => bridge.control(id, action)),
    openExternal: () => run(() => bridge.openExternal(id)),
    seek: (anchor: WebPaneAnchor) => run(() => bridge.seekAnchor(id, anchor)),
    getAnchor: () => run(() => bridge.getAnchor(id)),
    capture: () => run(() => bridge.captureRegion(id)),
    freeze(value: boolean) {
      frozen = value;
      scheduleMeasure();
    },
    dispose() {
      if (disposed) return;
      disconnect();
      if (resourceId && pane.started) parkPane(pane);
      else void evictPane(pane).catch(() => undefined);
    },
  };
}
