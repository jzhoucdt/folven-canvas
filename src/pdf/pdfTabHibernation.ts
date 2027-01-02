export const PDF_TAB_IDLE_HIBERNATE_MS = 60_000;

export interface HibernatedPdfSnapshot {
  docId: string;
  page: number;
  scrollTop: number;
  offsetRatio?: number;
  zoom: number;
  marginPx?: number;
  pageCount?: number;
  previewDataUrl?: string | null;
  previewPageWidth?: number;
  previewPageHeight?: number;
  hibernatedAt: number;
}

type PdfActivityReason = 'export' | 'clip-capture' | 'thumbnail-backfill' | 'range-download';

interface PdfActivity {
  count: number;
  onIdle: Set<() => void>;
}

const activePdfJobs = new Map<string, PdfActivity>();

export function acquirePdfActivityLock(docId: string, _reason: PdfActivityReason): () => void {
  const activity = activePdfJobs.get(docId) ?? { count: 0, onIdle: new Set<() => void>() };
  activePdfJobs.set(docId, activity);
  activity.count += 1;
  let released = false;

  return () => {
    if (released || activePdfJobs.get(docId) !== activity) return;
    released = true;
    activity.count -= 1;
    if (activity.count > 0) return;

    activePdfJobs.delete(docId);
    for (const onIdle of activity.onIdle) onIdle();
    activity.onIdle.clear();
  };
}

export function hasActivePdfJobs(docId: string): boolean {
  return activePdfJobs.has(docId);
}

type PdfTabState = 'active' | 'background-warm' | 'hibernated';

interface PdfHibernationHooks {
  captureSnapshot: () => HibernatedPdfSnapshot;
  hibernate: () => void | Promise<void>;
}

interface PdfTab {
  docId: string;
  state: PdfTabState;
  snapshot?: HibernatedPdfSnapshot;
  hooks?: PdfHibernationHooks;
  timer?: ReturnType<typeof setTimeout>;
  idleElapsed?: boolean;
  removeJobListener?: () => void;
}

function reportHibernationError(error: unknown): void {
  console.warn('PDF tab hibernation failed', error);
}

export class PdfTabHibernationManager {
  private readonly tabs = new Map<string, PdfTab>();
  private readonly visibleDocs = new Map<string, ReadonlySet<string>>();
  private pendingCheck = false;
  private readonly idleMs: number;

  constructor({ idleMs = PDF_TAB_IDLE_HIBERNATE_MS } = {}) {
    this.idleMs = idleMs;
  }

  markActive(tabKey: string, docId = tabKey): HibernatedPdfSnapshot | undefined {
    const tab = this.getOrCreateTab(tabKey, docId, 'active');
    const snapshot = tab.state === 'hibernated' ? tab.snapshot : undefined;
    this.cancelBackground(tab);
    tab.state = 'active';
    return snapshot;
  }

  markBackground(tabKey: string, hooks: PdfHibernationHooks, delayMs = this.idleMs, docId = tabKey): void {
    const tab = this.getOrCreateTab(tabKey, docId, 'background-warm');
    if (tab.state === 'hibernated') return;

    tab.state = 'background-warm';
    tab.hooks = hooks;
    if (tab.timer === undefined && !tab.idleElapsed) {
      tab.timer = setTimeout(() => {
        tab.timer = undefined;
        tab.idleElapsed = true;
        this.tryHibernate(tab);
      }, delayMs);
    }

    this.schedulePendingCheck();
  }

  getSnapshot(tabKey: string): HibernatedPdfSnapshot | undefined {
    return this.tabs.get(tabKey)?.snapshot;
  }

  getState(tabKey: string): PdfTabState | undefined {
    return this.tabs.get(tabKey)?.state;
  }

  clearSnapshot(tabKey: string): void {
    const tab = this.tabs.get(tabKey);
    if (tab) tab.snapshot = undefined;
  }

  clearTab(tabKey: string): void {
    const tab = this.tabs.get(tabKey);
    if (!tab) return;
    this.cancelBackground(tab);
    this.tabs.delete(tabKey);
    if (tab.state === 'active') this.schedulePendingCheck();
  }

  setVisiblePdfDocs(visibleDocIds: ReadonlySet<string>, owner?: string): void {
    const key = owner ?? '';
    if (visibleDocIds.size) this.visibleDocs.set(key, new Set(visibleDocIds));
    else this.visibleDocs.delete(key);
    if (owner === undefined) this.checkPendingTabs();
    else this.schedulePendingCheck();
  }

  reset(): void {
    for (const tab of this.tabs.values()) this.cancelBackground(tab);
    this.tabs.clear();
    this.visibleDocs.clear();
  }

  private getOrCreateTab(tabKey: string, docId: string, state: PdfTabState): PdfTab {
    const existing = this.tabs.get(tabKey);
    if (existing?.docId === docId) return existing;
    if (existing) this.clearTab(tabKey);
    const tab = { docId, state };
    this.tabs.set(tabKey, tab);
    return tab;
  }

  private cancelBackground(tab: PdfTab): void {
    if (tab.timer !== undefined) clearTimeout(tab.timer);
    tab.removeJobListener?.();
    tab.timer = undefined;
    tab.idleElapsed = false;
    tab.removeJobListener = undefined;
    tab.hooks = undefined;
  }

  private isVisible(docId: string): boolean {
    for (const visible of this.visibleDocs.values()) {
      if (visible.has(docId)) return true;
    }
    for (const tab of this.tabs.values()) {
      if (tab.docId === docId && tab.state === 'active') return true;
    }
    return false;
  }

  private checkPendingTabs(): void {
    for (const tab of this.tabs.values()) this.tryHibernate(tab);
  }

  private schedulePendingCheck(): void {
    if (this.pendingCheck) return;
    this.pendingCheck = true;
    queueMicrotask(() => {
      this.pendingCheck = false;
      this.checkPendingTabs();
    });
  }

  private tryHibernate(tab: PdfTab): void {
    const hooks = tab.hooks;
    if (!tab.idleElapsed || !hooks || this.isVisible(tab.docId)) return;

    const activity = activePdfJobs.get(tab.docId);
    if (activity) {
      if (!tab.removeJobListener) {
        const retry = () => {
          tab.removeJobListener = undefined;
          this.tryHibernate(tab);
        };
        activity.onIdle.add(retry);
        tab.removeJobListener = () => activity.onIdle.delete(retry);
      }
      return;
    }

    this.cancelBackground(tab);
    try {
      tab.snapshot = hooks.captureSnapshot();
      tab.state = 'hibernated';
      void Promise.resolve(hooks.hibernate()).catch(reportHibernationError);
    } catch (error) {
      reportHibernationError(error);
    }
  }
}

export const pdfTabHibernation = new PdfTabHibernationManager();

export function resetPdfTabHibernationForTests(): void {
  pdfTabHibernation.reset();
  for (const activity of activePdfJobs.values()) activity.onIdle.clear();
  activePdfJobs.clear();
}
