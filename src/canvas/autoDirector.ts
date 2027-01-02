import type { DirectorPaneInfo, DirectorSignalTier } from './collabViewportSync';

export const MEDIUM_SIGNAL_DWELL_MS = 1500;
export const DEFAULT_SPLIT_RATIO = 0.35;
export const MIN_SPLIT_RATIO = 0.2;
export const MAX_SPLIT_RATIO = 0.75;

export type DirectorLayoutMode = 'single' | 'split-1-1';

export type DirectorSignalKind =
  | 'writing' | 'stroke' | 'laser' | 'focus-pane' | 'stage-pin'
  | 'page-turn' | 'pdf-page-turn' | 'docx-page-turn' | 'pan' | 'zoom' | 'clip' | 'clip-creation'
  | 'hover' | 'pointer-hover' | 'video-playback';

export interface DirectorSignal {
  paneId: string;
  tier?: DirectorSignalTier;
  kind?: DirectorSignalKind;
  timestamp: number;
  title?: string;
  openPanes?: DirectorPaneInfo[];
  stagePinnedPaneId?: string | null;
}

export interface AutoDirectorState {
  presenterPaneId: string | null;
  activePaneId: string | null;
  recentPaneIds: string[];
  openPanes: DirectorPaneInfo[];
  stagePinnedPaneId: string | null;
  manualOverridePaneId: string | null;
  pendingSwitch: { paneId: string; title?: string; dueAt: number } | null;
  toast: { paneId: string; title: string; timestamp: number } | null;
  layoutMode: DirectorLayoutMode;
  splitRatio: number;
}

export interface ResolvedDirectorStage {
  primaryPaneId: string | null;
  secondaryPaneId: string | null;
  topPaneId: string | null;
  bottomPaneId: string | null;
  capsulePanes: DirectorPaneInfo[];
}

export function createAutoDirectorState(initial: Partial<AutoDirectorState> = {}): AutoDirectorState {
  const state: AutoDirectorState = {
    presenterPaneId: null,
    activePaneId: null,
    recentPaneIds: [],
    openPanes: [],
    stagePinnedPaneId: null,
    manualOverridePaneId: null,
    pendingSwitch: null,
    toast: null,
    layoutMode: 'single',
    splitRatio: DEFAULT_SPLIT_RATIO,
    ...initial,
  };
  return setDirectorSplitRatio(state, Number.isFinite(state.splitRatio) ? state.splitRatio : DEFAULT_SPLIT_RATIO);
}

export function classifyCollabSignalTier(kind: string | undefined): DirectorSignalTier {
  switch (kind) {
    case 'writing':
    case 'stroke':
    case 'laser':
    case 'focus-pane':
    case 'stage-pin':
      return 'strong';
    case 'page-turn':
    case 'pdf-page-turn':
    case 'docx-page-turn':
    case 'pan':
    case 'zoom':
    case 'clip':
    case 'clip-creation':
      return 'medium';
    default:
      return 'weak';
  }
}

function commitPresenterPane(state: AutoDirectorState, paneId: string, timestamp: number, title?: string): AutoDirectorState {
  const { presenterPaneId, recentPaneIds, pendingSwitch } = state;
  const next = presenterPaneId === paneId && recentPaneIds[0] === paneId && !pendingSwitch ? state : {
    ...state,
    presenterPaneId: paneId,
    recentPaneIds: Array.from(new Set([paneId, ...(presenterPaneId ? [presenterPaneId] : []), ...recentPaneIds])).slice(0, 16),
    pendingSwitch: null,
  };
  if (next.manualOverridePaneId !== null || next.activePaneId === paneId) return next;
  const paneTitle = title || next.openPanes.find((pane) => pane.paneId === paneId)?.title || paneId;
  return { ...next, activePaneId: paneId, toast: { paneId, title: paneTitle, timestamp } };
}

export function receiveDirectorSignal(state: AutoDirectorState, signal: DirectorSignal): AutoDirectorState {
  let next = signal.openPanes && signal.openPanes !== state.openPanes ? { ...state, openPanes: signal.openPanes } : state;
  if (signal.stagePinnedPaneId !== undefined && signal.stagePinnedPaneId !== next.stagePinnedPaneId) {
    next = { ...next, stagePinnedPaneId: signal.stagePinnedPaneId };
    if (signal.stagePinnedPaneId !== null) {
      const title = signal.paneId === signal.stagePinnedPaneId ? signal.title : undefined;
      return commitPresenterPane(next, signal.stagePinnedPaneId, signal.timestamp, title);
    }
  }

  const { paneId, timestamp, title } = signal;
  if (next.stagePinnedPaneId !== null && paneId !== next.stagePinnedPaneId) return next;

  switch (signal.tier ?? classifyCollabSignalTier(signal.kind)) {
    case 'strong':
      return commitPresenterPane(next, paneId, timestamp, title);
    case 'medium':
      if (paneId === next.presenterPaneId) return next.pendingSwitch ? { ...next, pendingSwitch: null } : next;
      if (paneId === next.pendingSwitch?.paneId) return tickAutoDirector(next, timestamp);
      return { ...next, pendingSwitch: { paneId, title, dueAt: timestamp + MEDIUM_SIGNAL_DWELL_MS } };
    default:
      return next;
  }
}

export function tickAutoDirector(state: AutoDirectorState, now: number): AutoDirectorState {
  const pending = state.pendingSwitch;
  return pending && now >= pending.dueAt ? commitPresenterPane(state, pending.paneId, now, pending.title) : state;
}

export function selectManualDirectorPane(state: AutoDirectorState, paneId: string): AutoDirectorState {
  return { ...state, manualOverridePaneId: paneId, activePaneId: paneId, pendingSwitch: null, toast: null };
}

export function returnToPresenter(state: AutoDirectorState): AutoDirectorState {
  return { ...state, manualOverridePaneId: null, activePaneId: state.stagePinnedPaneId ?? state.presenterPaneId ?? state.activePaneId };
}

export function setDirectorLayoutMode(state: AutoDirectorState, mode: DirectorLayoutMode): AutoDirectorState {
  return state.layoutMode === mode ? state : { ...state, layoutMode: mode };
}

export function setDirectorSplitRatio(state: AutoDirectorState, ratio: number): AutoDirectorState {
  if (!Number.isFinite(ratio)) return state;
  const splitRatio = Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, ratio));
  return state.splitRatio === splitRatio ? state : { ...state, splitRatio };
}

const referenceKinds = new Set(['pdf', 'docx', 'web', 'video']);
const writingKinds = new Set(['canvas', 'companion-notes']);

export function resolveDirectorStagePanes(state: AutoDirectorState): ResolvedDirectorStage {
  const { openPanes } = state;
  const primaryPaneId = state.activePaneId ?? state.stagePinnedPaneId ?? state.presenterPaneId ?? openPanes[0]?.paneId ?? null;
  const paneKinds = new Map(openPanes.map(({ paneId, kind }) => [paneId, kind]));
  const secondaryPaneId = primaryPaneId !== null && state.layoutMode === 'split-1-1'
    ? (state.recentPaneIds.find((paneId) => paneId !== primaryPaneId && (!paneKinds.size || paneKinds.has(paneId)))
      ?? openPanes.find((pane) => pane.paneId !== primaryPaneId)?.paneId ?? null)
    : null;
  const activeReferencePair = secondaryPaneId !== null && primaryPaneId !== null
    && referenceKinds.has(paneKinds.get(primaryPaneId) ?? '') && writingKinds.has(paneKinds.get(secondaryPaneId) ?? '');

  return {
    primaryPaneId,
    secondaryPaneId,
    topPaneId: activeReferencePair ? primaryPaneId : secondaryPaneId ?? primaryPaneId,
    bottomPaneId: secondaryPaneId === null ? null : activeReferencePair ? secondaryPaneId : primaryPaneId,
    capsulePanes: openPanes.filter(({ paneId }) => paneId !== primaryPaneId && paneId !== secondaryPaneId),
  };
}
