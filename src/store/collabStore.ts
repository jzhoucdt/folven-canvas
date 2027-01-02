import { create } from 'zustand';
import type { DirectorPaneInfo, DirectorSignalTier, FollowCameraMode, SafeFrameAspect } from '../canvas/collabViewportSync';
import {
  type CollabConnectionStatus, type CollabParticipant, type CollabRoomClient, type CursorEvent, type LaserEvent,
  type RemoteViewportEvent, type ShareBootstrap, type SharePermission, type ShareSummary,
  type CollabPoint, type SpotlightEvent, type StrokeLiveEvent,
} from '../sync/collabClient';
import type { ShareAuthHeaders } from '../sync/syncClient';
import type { CanvasTargetId } from '../types/ink';

export type { RemoteViewportEvent } from '../sync/collabClient';
export type RemoteCursorState = CursorEvent & { receivedAt: number };
export type RemoteLiveStroke = Omit<StrokeLiveEvent, 'points'> & {
  receivedAt: number;
  pendingCommit: boolean;
  blocks: readonly (readonly CollabPoint[])[];
  tail: readonly CollabPoint[];
};
export type RemoteLaserTrail = LaserEvent & { receivedAt: number };

type TargetSnapshots<T> = Readonly<Record<string, Readonly<Record<string, T>>>>;

// Only snapshots of changed targets reach React. Incoming events update these room-local maps.
class PreviewBuckets<T extends { targetId: CanvasTargetId }> {
  private readonly items = new Map<string, T>();
  private readonly targets = new Map<CanvasTargetId, Map<string, T>>();
  private readonly changed = new Set<CanvasTargetId>();

  get(key: string): T | undefined { return this.items.get(key); }

  set(key: string, item: T): void {
    const previous = this.items.get(key);
    if (previous && previous.targetId !== item.targetId) this.delete(key);
    let bucket = this.targets.get(item.targetId);
    if (!bucket) {
      bucket = new Map();
      this.targets.set(item.targetId, bucket);
    }
    this.items.set(key, item);
    bucket.set(key, item);
    this.changed.add(item.targetId);
  }

  delete(key: string): void {
    const item = this.items.get(key);
    if (!item) return;
    const bucket = this.targets.get(item.targetId)!;
    this.items.delete(key);
    bucket.delete(key);
    if (!bucket.size) this.targets.delete(item.targetId);
    this.changed.add(item.targetId);
  }

  retain(keep: (item: T, key: string) => boolean): void {
    for (const [key, item] of this.items) if (!keep(item, key)) this.delete(key);
  }

  publish<Snapshot>(previous: TargetSnapshots<Snapshot>, snapshot: (item: T) => Snapshot): TargetSnapshots<Snapshot> {
    if (!this.changed.size) return previous;
    const next = { ...previous };
    for (const target of this.changed) {
      const bucket = this.targets.get(target);
      if (bucket) next[target] = Object.fromEntries(Array.from(bucket, ([key, item]) => [key, snapshot(item)]));
      else delete next[target];
    }
    this.changed.clear();
    return next;
  }

  get hasChanges(): boolean { return this.changed.size > 0; }
}

const STROKE_BLOCK_POINTS = 128;
const PENDING_COMMIT_TIMEOUT_MS = 5000;
export const READ_ONLY_DOWNGRADE_NOTICE = '房主已将您的权限更改为仅查看，当前为只读模式。';
interface StrokeDraft {
  targetId: CanvasTargetId;
  details: Omit<RemoteLiveStroke, 'blocks' | 'tail'>;
  blocks: (readonly CollabPoint[])[];
  tail: CollabPoint[];
  snapshot?: RemoteLiveStroke;
  snapshotDetails?: StrokeDraft['details'];
}

function appendStrokePoints(stroke: StrokeDraft, points: readonly CollabPoint[]): void {
  for (const point of points) {
    if (stroke.tail.length === STROKE_BLOCK_POINTS) {
      stroke.blocks.push(stroke.tail);
      // Share the seam point so the round caps form a continuous round join.
      stroke.tail = [stroke.tail[STROKE_BLOCK_POINTS - 1]];
    }
    stroke.tail.push(point);
  }
}

function snapshotStroke(stroke: StrokeDraft): RemoteLiveStroke {
  const previous = stroke.snapshot;
  if (previous && stroke.snapshotDetails === stroke.details) return previous;
  const blocks = previous?.blocks.length === stroke.blocks.length ? previous.blocks : stroke.blocks.slice();
  const tail = previous && blocks === previous.blocks && previous.tail.length === stroke.tail.length
    ? previous.tail : stroke.tail.slice();
  stroke.snapshotDetails = stroke.details;
  return stroke.snapshot = { ...stroke.details, blocks, tail };
}

export interface BlobSource {
  channel: 'local' | 'range' | 'direct';
  sha256: string;
  name: string;
  updatedAt: number;
}

type RoomIdentity = { mode: 'owner'; share: ShareSummary } | {
  mode: 'guest'; share: ShareBootstrap['share']; token: string; sessionToken?: string; participants: CollabParticipant[];
};

export type StrokeIdLookup = Pick<ReadonlySet<string>, 'has'>;

interface RoomState {
  mode: 'idle' | 'owner' | 'guest';
  serverUrl: string;
  shareId: string | null;
  shareToken: string | null;
  shareSessionToken: string | null;
  workspaceId: string | null;
  permission: SharePermission;
  allowMathOcr: boolean;
  allowForkExport: boolean;
  protectOwnerLayer: boolean;
  expiresAt: number | null;
  hasPassword: boolean;
  connectionStatus: CollabConnectionStatus;
  closedReason: string | null;
  selfClientId: string | null;
  selfNickname: string;
  selfColor: string;
  participants: CollabParticipant[];
  lastBlobSource: BlobSource | null;
  remoteCursorsByTarget: TargetSnapshots<RemoteCursorState>;
  remoteLiveStrokesByTarget: TargetSnapshots<RemoteLiveStroke>;
  committedStrokeIdsByTarget: Record<string, StrokeIdLookup>;
  targetDocumentIds: Record<string, string>;
  remoteLasersByTarget: TargetSnapshots<RemoteLaserTrail>;
  followingClientId: string | null;
  followPaused: boolean;
  followers: string[];
  spotlight: SpotlightEvent | null;
  followedViewport: RemoteViewportEvent | null;
  presentationMode: boolean;
  presenterClientId: string | null;
  presentationDetached: boolean;
  followStatesByClient: Record<string, string>;
  safeFrameEnabled: boolean;
  safeFrameAspect: SafeFrameAspect;
  stagePinnedPaneId: string | null;
  followCameraMode: FollowCameraMode;
  compactDirectorMode: boolean | null;
  followerScalesByClient: Record<string, number>;
  followerAspectsByClient: Record<string, number>;
  presenterOpenPanes: DirectorPaneInfo[];
  presenterActivePane: DirectorPaneInfo | null;
  mathServiceNotice: { message: string; retryAt: number } | null;
  operationNotice: string | null;
  hydration: { phase: 'idle' | 'loading' | 'hydrating' | 'synced'; percent: number; loadedBytes: number;
    totalBytes: number; loadedTargets: number; totalTargets: number };
  hydrationPriorityTargetId: string | null;
}

interface CollabStore extends RoomState {
  activeShareByWorkspace: Record<string, ShareSummary | null>;
  setActiveShare(workspaceId: string, share: ShareSummary | null): void;
  setFollowingClientId(clientId: string | null): void;
  pauseFollow(): void;
  resumeFollow(): void;
  setLastBlobSource(source: Omit<BlobSource, 'updatedAt'> | null): void;
  setCommittedStrokes(targetId: string, documentId: string, strokeIds: StrokeIdLookup): void;
  clearCommittedStrokes(targetId: string): void;
  setHydration(progress: RoomState['hydration']): void;
  setHydrationPriorityTarget(targetId: string | null): void;
  startPresentation(): void;
  stopPresentation(): void;
  detachPresentation(): void;
  rejoinPresentation(): void;
  setSafeFrameEnabled(enabled: boolean): void;
  setSafeFrameAspect(aspect: SafeFrameAspect): void;
  setStagePinnedPaneId(paneId: string | null): void;
  setFollowCameraMode(mode: FollowCameraMode): void;
  setCompactDirectorMode(mode: boolean | null): void;
  setLocalWorkspacePanes(activePane: DirectorPaneInfo | null, openPanes: DirectorPaneInfo[]): void;
}

function emptyPresentationControls() {
  return {
    safeFrameEnabled: true, safeFrameAspect: '16:10' as const, stagePinnedPaneId: null,
    followCameraMode: 'contain' as const, compactDirectorMode: null,
    followerScalesByClient: {}, followerAspectsByClient: {}, presenterOpenPanes: [], presenterActivePane: null,
  };
}

function emptyRoom(): RoomState {
  return {
    mode: 'idle', serverUrl: '', shareId: null, shareToken: null, shareSessionToken: null, workspaceId: null,
    permission: 'view', allowMathOcr: false, allowForkExport: false, protectOwnerLayer: false, expiresAt: null, hasPassword: false,
    connectionStatus: 'disconnected', closedReason: null, selfClientId: null, selfNickname: '', selfColor: '', participants: [],
    remoteCursorsByTarget: {}, remoteLiveStrokesByTarget: {}, remoteLasersByTarget: {},
    committedStrokeIdsByTarget: {}, targetDocumentIds: {}, followingClientId: null, followedViewport: null,
    followPaused: false, followers: [], spotlight: null,
    presentationMode: false, presenterClientId: null, presentationDetached: false, followStatesByClient: {},
    ...emptyPresentationControls(),
    mathServiceNotice: null, operationNotice: null, lastBlobSource: null,
    hydration: { phase: 'idle', percent: 0, loadedBytes: 0, totalBytes: 0, loadedTargets: 0, totalTargets: 0 },
    hydrationPriorityTargetId: null,
  };
}

export const useCollabStore = create<CollabStore>()((set, get) => ({
  ...emptyRoom(), activeShareByWorkspace: {},
  setActiveShare: (workspaceId, share) => set((state) => ({
    activeShareByWorkspace: { ...state.activeShareByWorkspace, [workspaceId]: share },
    ...(share && state.mode === 'owner' && state.shareId === share.id ? {
      hasPassword: share.hasPassword, permission: share.permission, allowMathOcr: share.allowMathOcr, expiresAt: share.expiresAt,
      ...(share.allow_fork_export !== undefined ? { allowForkExport: share.allow_fork_export } : {}),
      ...(share.protect_owner_layer !== undefined ? { protectOwnerLayer: share.protect_owner_layer } : {}),
    } : {}),
  })),
  setFollowingClientId: (clientId) => {
    const { followingClientId, selfClientId, followPaused, followers, spotlight } = get();
    if ((clientId && clientId === selfClientId) || (followingClientId === clientId && !followPaused)) return;
    desiredFollowingClientId = clientId;
    staleFollowClearBudget = 1;
    currentClient?.sendFollowState(clientId);
    set({ followingClientId: clientId, followPaused: false,
      followedViewport: clientId ? lastViewports.get(clientId) ?? null : null,
      followers: followers.filter((id) => id !== clientId),
      spotlight: spotlight?.clientId === clientId ? null : spotlight });
    if (clientId) currentClient?.requestViewport(clientId);
  },
  pauseFollow: () => {
    const followingClientId = get().followingClientId;
    if (!followingClientId || get().followPaused) return;
    desiredFollowingClientId = followingClientId;
    staleFollowClearBudget = 1;
    currentClient?.sendFollowState(null);
    set({ followPaused: true, followedViewport: null });
  },
  resumeFollow: () => {
    const { followingClientId, setFollowingClientId } = get();
    if (followingClientId) setFollowingClientId(followingClientId);
  },
  startPresentation: () => {
    const { mode, permission, presentationMode, presenterClientId, selfClientId, participants } = get();
    const isOwner = mode === 'owner' || participants.some((peer) => peer.clientId === selfClientId && peer.role === 'owner');
    if (!isOwner && permission !== 'edit') return;
    if (presentationMode && presenterClientId && presenterClientId !== selfClientId && !isOwner) return;
    if (get().followingClientId) get().setFollowingClientId(null);
    set({ presentationMode: true, presenterClientId: selfClientId, presentationDetached: false });
    captureLiveViewport('strong');
    currentClient?.sendPresentationState(true);
  },
  stopPresentation: () => {
    currentClient?.sendPresentationState(false);
    set({ presentationMode: false, presenterClientId: null, presentationDetached: false, stagePinnedPaneId: null });
  },
  setSafeFrameEnabled: (safeFrameEnabled) => set({ safeFrameEnabled }),
  setSafeFrameAspect: (safeFrameAspect) => set({ safeFrameAspect }),
  setStagePinnedPaneId: (stagePinnedPaneId) => {
    if (stagePinnedPaneId === get().stagePinnedPaneId) return;
    set({ stagePinnedPaneId });
    if (isSelfPresenting(get())) captureLiveViewport('strong');
  },
  setFollowCameraMode: (followCameraMode) => set({ followCameraMode }),
  setCompactDirectorMode: (compactDirectorMode) => set({ compactDirectorMode }),
  setLocalWorkspacePanes: (presenterActivePane, presenterOpenPanes) => set({ presenterActivePane, presenterOpenPanes }),
  detachPresentation: () => {
    if (!get().presentationMode) return;
    currentClient?.sendFollowState(null);
    set({ presentationDetached: true, followPaused: true, followedViewport: null });
  },
  rejoinPresentation: () => {
    const presenter = get().presenterClientId;
    if (!get().presentationMode || !presenter) return;
    set({ presentationDetached: false });
    get().setFollowingClientId(presenter);
  },
  setLastBlobSource: (source) => set({ lastBlobSource: source ? { ...source, updatedAt: Date.now() } : null }),
  setCommittedStrokes: (targetId, documentId, strokeIds) => set((state) => ({
    committedStrokeIdsByTarget: { ...state.committedStrokeIdsByTarget, [targetId]: strokeIds },
    targetDocumentIds: { ...state.targetDocumentIds, [targetId]: documentId },
  })),
  setHydration: (hydration) => set({ hydration }),
  setHydrationPriorityTarget: (hydrationPriorityTargetId) => set({ hydrationPriorityTargetId }),
  clearCommittedStrokes: (targetId) => set((state) => {
    if (!(targetId in state.committedStrokeIdsByTarget) && !(targetId in state.targetDocumentIds)) return state;
    const committedStrokeIdsByTarget = { ...state.committedStrokeIdsByTarget };
    const targetDocumentIds = { ...state.targetDocumentIds };
    delete committedStrokeIdsByTarget[targetId];
    delete targetDocumentIds[targetId];
    return { committedStrokeIdsByTarget, targetDocumentIds };
  }),
}));

let currentClient: CollabRoomClient | undefined;
let detachCurrent: (() => void) | undefined;
const lastViewports = new Map<string, RemoteViewportEvent>();
let desiredFollowingClientId: string | null = null;
let staleFollowClearBudget = 0;
type LiveViewportCapture = Omit<RemoteViewportEvent, 'type' | 'clientId' | 'ts'>;
type LiveViewportCapturer = (paneId?: string) => LiveViewportCapture | null | undefined;
const liveViewportCapturers = new Set<LiveViewportCapturer>();
const fallbackViewportCapturers = new Set<LiveViewportCapturer>();

export function registerLiveViewportCapturer(capturer: LiveViewportCapturer, fallback = false): () => void {
  const capturers = fallback ? fallbackViewportCapturers : liveViewportCapturers;
  capturers.add(capturer);
  return () => capturers.delete(capturer);
}

function isSelfPresenting(room: RoomState): boolean {
  return Boolean(room.presentationMode && room.selfClientId && room.presenterClientId === room.selfClientId);
}

export function enrichPresenterViewport(viewport: RemoteViewportEvent['viewport']): RemoteViewportEvent['viewport'] | null {
  const room = useCollabStore.getState();
  if (!isSelfPresenting(room)) return viewport;
  const pinned = room.stagePinnedPaneId;
  if (pinned && viewport.paneId !== undefined && viewport.paneId !== pinned) return null;
  const activePane = pinned ? room.presenterOpenPanes.find((pane) => pane.paneId === pinned) : room.presenterActivePane;
  const openPanes = room.presenterOpenPanes.length > 16 && activePane
    ? [activePane, ...room.presenterOpenPanes.filter((pane) => pane.paneId !== activePane.paneId)].slice(0, 16)
    : room.presenterOpenPanes.slice(0, 16);
  return {
    ...viewport,
    activePane: viewport.activePane ?? activePane ?? undefined,
    openPanes: viewport.openPanes ?? openPanes,
    stagePinnedPaneId: viewport.stagePinnedPaneId === undefined ? pinned : viewport.stagePinnedPaneId,
  };
}

function captureLiveViewport(signalTier?: DirectorSignalTier): void {
  if (!currentClient) return;
  const room = useCollabStore.getState();
  const presenting = isSelfPresenting(room);
  const paneId = presenting ? room.stagePinnedPaneId ?? room.presenterActivePane?.paneId : undefined;
  const capturers = presenting ? [...liveViewportCapturers, ...fallbackViewportCapturers] : liveViewportCapturers;
  for (const capturer of capturers) {
    const capture = capturer(paneId);
    if (!capture || (paneId && capture.viewport.paneId !== paneId)) continue;
    const viewport = enrichPresenterViewport(signalTier ? { ...capture.viewport, signalTier } : capture.viewport);
    if (!viewport) continue;
    if (signalTier === 'strong') {
      currentClient.rememberViewport({ ...capture, viewport });
      currentClient.refreshViewport();
    } else currentClient.sendViewport({ ...capture, viewport });
    if (presenting) return;
  }
}

export function captureCurrentViewport(signalTier?: DirectorSignalTier): void {
  captureLiveViewport(signalTier);
}

function withFollowerMetric(metrics: Record<string, number>, clientId: string, followingSelf: boolean, value?: number) {
  if (followingSelf && (value === undefined || !Number.isFinite(value) || value <= 0 || value > 10)) return metrics;
  if (!followingSelf && !Object.hasOwn(metrics, clientId)) return metrics;
  if (followingSelf && value !== undefined) return metrics[clientId] === value ? metrics : { ...metrics, [clientId]: value };
  const next = { ...metrics };
  delete next[clientId];
  return next;
}

export function getCollabRoomClient(): CollabRoomClient | undefined { return currentClient; }

export function canEditWorkspaceContent(): boolean {
  const { mode, permission, connectionStatus } = useCollabStore.getState();
  return mode !== 'guest' || (permission === 'edit' && connectionStatus !== 'closed');
}

export function getGuestShareAuthHeaders(): ShareAuthHeaders | null {
  const { mode, shareToken, shareSessionToken } = useCollabStore.getState();
  return mode === 'guest' && shareToken ? {
    'X-InkOS-Share-Token': shareToken,
    ...(shareSessionToken ? { 'X-InkOS-Share-Session': shareSessionToken } : {}),
  } : null;
}

export function bindCollabRoom(client: CollabRoomClient, serverUrl: string, room: RoomIdentity): () => void {
  detachCurrent?.();
  currentClient = client;
  desiredFollowingClientId = null;
  staleFollowClearBudget = 0;
  const { share } = room;
  const state = useCollabStore;
  state.setState({ ...emptyRoom(), mode: room.mode, serverUrl, shareId: share.id, workspaceId: share.workspaceId,
    permission: share.permission, allowMathOcr: share.allowMathOcr,
    allowForkExport: share.allow_fork_export ?? false,
    protectOwnerLayer: share.protect_owner_layer ?? false,
    expiresAt: share.expiresAt, hasPassword: share.hasPassword,
    participants: room.mode === 'owner' ? room.share.participants : room.participants,
    ...(room.mode === 'guest' ? { shareToken: room.token, shareSessionToken: room.sessionToken ?? null } : {}),
  });

  const cursors = new PreviewBuckets<RemoteCursorState>();
  const lastExplicitCursorTs = new Map<string, number>();
  const strokes = new PreviewBuckets<StrokeDraft>();
  const lasers = new PreviewBuckets<RemoteLaserTrail>();
  let cancelFrame: (() => void) | undefined;
  function scheduleFrame() {
    if (cancelFrame || !(cursors.hasChanges || strokes.hasChanges || lasers.hasChanges)) return;
    const publish = () => {
      cancelFrame = undefined;
      state.setState((current) => ({
        remoteCursorsByTarget: cursors.publish(current.remoteCursorsByTarget, (cursor) => cursor),
        remoteLiveStrokesByTarget: strokes.publish(current.remoteLiveStrokesByTarget, snapshotStroke),
        remoteLasersByTarget: lasers.publish(current.remoteLasersByTarget, (laser) => laser),
      }));
    };
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(publish);
      cancelFrame = () => cancelAnimationFrame(frame);
    } else {
      const timer = setTimeout(publish, 16);
      cancelFrame = () => clearTimeout(timer);
    }
  }
  function setRoomPresence(participants: CollabParticipant[]) {
    const connected = new Set(participants.map(({ clientId }) => clientId));
    const keep = ({ clientId }: { clientId: string }) => connected.has(clientId);
    cursors.retain(keep);
    strokes.retain(({ details }) => keep(details));
    lasers.retain(keep);
    scheduleFrame();
    for (const clientId of lastViewports.keys()) if (!connected.has(clientId)) lastViewports.delete(clientId);
    for (const clientId of lastExplicitCursorTs.keys()) if (!connected.has(clientId)) lastExplicitCursorTs.delete(clientId);
    const current = state.getState();
    const following = current.followingClientId && connected.has(current.followingClientId);
    if (!following && current.followingClientId && !current.followPaused) client.sendFollowState(null);
    const followStatesByClient = { ...current.followStatesByClient };
    for (const clientId of Object.keys(followStatesByClient)) if (!connected.has(clientId)) delete followStatesByClient[clientId];
    state.setState({ participants, followStatesByClient,
      followerScalesByClient: Object.fromEntries(Object.entries(current.followerScalesByClient).filter(([id]) => connected.has(id))),
      followerAspectsByClient: Object.fromEntries(Object.entries(current.followerAspectsByClient).filter(([id]) => connected.has(id))),
      followers: current.followers.filter((id) => connected.has(id)),
      spotlight: current.spotlight && keep(current.spotlight) ? current.spotlight : null,
      ...(following ? {} : { followingClientId: null, followPaused: false, followedViewport: null,
        ...(current.presentationMode && current.presenterClientId && current.presenterClientId === current.followingClientId
          ? { presentationMode: false, presenterClientId: null, presentationDetached: false } : {}) }) });
    const activeShare = current.activeShareByWorkspace[share.workspaceId];
    if (room.mode === 'owner' && activeShare?.id === share.id) {
      current.setActiveShare(share.workspaceId, { ...activeShare, participants, activeCount: participants.length,
        permission: current.permission, allowMathOcr: current.allowMathOcr, expiresAt: current.expiresAt });
    }
  }

  const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const strokeExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function clearStrokeExpiry(key: string) {
    clearTimeout(strokeExpiryTimers.get(key));
    strokeExpiryTimers.delete(key);
  }
  function removePreviews(matches: (stroke: StrokeDraft) => boolean) {
    let removed = false;
    strokes.retain((stroke, key) => {
      if (!matches(stroke)) return true;
      clearStrokeExpiry(key);
      removed = true;
      return false;
    });
    if (removed) state.setState((current) => ({
      remoteLiveStrokesByTarget: strokes.publish(current.remoteLiveStrokesByTarget, snapshotStroke),
    }));
  }
  const staleCutoff = setInterval(() => {
    const cutoff = Date.now() - 10_000;
    cursors.retain(({ receivedAt }) => receivedAt > cutoff);
    strokes.retain(({ details }) => details.receivedAt > cutoff);
    scheduleFrame();
  }, 1000);
  function receiveViewport(event: RemoteViewportEvent) {
    const current = state.getState();
    if (event.clientId === current.selfClientId) return;
    lastViewports.set(event.clientId, event);
    if (!current.followPaused && current.followingClientId === event.clientId) state.setState({ followedViewport: event });
  }
  const unsubscribes = [
    // A room op can arrive before the canvas applies it. Hand off only once that target has the ink.
    state.subscribe(({ committedStrokeIdsByTarget }, previous) => {
      if (committedStrokeIdsByTarget === previous.committedStrokeIdsByTarget) return;
      removePreviews(({ targetId, details }) => committedStrokeIdsByTarget[targetId]?.has(details.strokeId) ?? false);
    }),
    client.on('welcome', (event) => {
      lastViewports.clear();
      lastExplicitCursorTs.clear();
      const followStatesByClient = { ...(event.followStates ?? {}) };
      desiredFollowingClientId = state.getState().followingClientId;
      state.setState({ selfClientId: event.clientId, selfNickname: event.nickname, selfColor: event.color,
        followers: Object.keys(followStatesByClient).filter((id) => followStatesByClient[id] === event.clientId),
        followStatesByClient,
        presentationMode: Boolean(event.presentationMode), presenterClientId: event.presenterClientId ?? null,
        permission: event.permission, allowMathOcr: event.allowMathOcr, expiresAt: event.expiresAt,
        ...(event.allow_fork_export !== undefined ? { allowForkExport: event.allow_fork_export } : {}),
        ...(event.protect_owner_layer !== undefined ? { protectOwnerLayer: event.protect_owner_layer } : {}),
      });
      for (const viewport of Object.values(event.viewports ?? {})) receiveViewport(viewport);
      setRoomPresence(event.participants);
      const current = state.getState();
      if (current.followingClientId && current.followingClientId !== current.selfClientId &&
        current.participants.some((peer) => peer.clientId === current.followingClientId) && !current.followPaused) {
        client.sendFollowState(current.followingClientId);
        client.requestViewport(current.followingClientId);
      } else if (event.presentationMode && event.presenterClientId && event.presenterClientId !== event.clientId && !current.presentationDetached) {
        current.setFollowingClientId(event.presenterClientId);
      } else {
        captureLiveViewport();
        client.refreshViewport();
      }
    }),
    client.on('presence', ({ participants }) => setRoomPresence(participants)),
    client.on('status', ({ status, reason }) => {
      state.setState({ connectionStatus: status, closedReason: reason ?? null });
      if (status === 'closed' || status === 'disconnected') {
        setRoomPresence([]);
        state.setState(emptyPresentationControls());
      }
      else if (status === 'connecting') {
        cursors.retain(() => false); strokes.retain(() => false); lasers.retain(() => false); scheduleFrame();
        state.setState({ participants: [], followers: [], spotlight: null, followerScalesByClient: {}, followerAspectsByClient: {} });
      }
    }),
    client.on('room-config', ({ permission, allowMathOcr, expiresAt, allow_fork_export, protect_owner_layer }) => {
      const current = state.getState();
      const downgraded = room.mode === 'guest' && current.permission === 'edit' && permission === 'view';
      const operationNotice = downgraded
        ? READ_ONLY_DOWNGRADE_NOTICE
        : permission === 'edit' && current.operationNotice === READ_ONLY_DOWNGRADE_NOTICE
          ? null
          : current.operationNotice;
      state.setState({
        permission,
        allowMathOcr,
        expiresAt,
        mathServiceNotice: null,
        operationNotice,
        ...(allow_fork_export !== undefined ? { allowForkExport: allow_fork_export } : {}),
        ...(protect_owner_layer !== undefined ? { protectOwnerLayer: protect_owner_layer } : {}),
      });
      const active = current.activeShareByWorkspace[share.workspaceId];
      if (room.mode === 'owner' && active?.id === share.id) {
        current.setActiveShare(share.workspaceId, {
          ...active,
          permission,
          allowMathOcr,
          expiresAt,
          ...(allow_fork_export !== undefined ? { allow_fork_export } : {}),
          ...(protect_owner_layer !== undefined ? { protect_owner_layer } : {}),
        });
      }
    }),
    client.on('cursor', (event) => {
      if (event.clientId === state.getState().selfClientId) return;
      lastExplicitCursorTs.set(event.clientId, event.ts);
      cursors.set(event.clientId, { ...event, receivedAt: Date.now() });
      scheduleFrame();
    }),
    client.on('stroke-live', ({ points, ...event }) => {
      const { clientId, strokeId, targetId, phase } = event;
      if (clientId === state.getState().selfClientId) return;
      const key = `${clientId}:${strokeId}`;
      const previous = strokes.get(key);
      if (previous?.details.pendingCommit && (phase === 'move' || phase === 'end')) return;
      clearStrokeExpiry(key);
      if (state.getState().committedStrokeIdsByTarget[targetId]?.has(strokeId)) {
        strokes.delete(key);
        scheduleFrame();
        return;
      }
      const ending = phase === 'end' || phase === 'cancel';
      if (ending && !previous) return;
      const now = Date.now();
      const details = { ...event, receivedAt: now, pendingCommit: phase === 'end' };
      const stroke: StrokeDraft = phase !== 'start' && previous?.targetId === targetId
        ? previous : { targetId, details, blocks: [], tail: [] };
      stroke.details = details;
      appendStrokePoints(stroke, points);
      strokes.set(key, stroke);
      const explicitTs = lastExplicitCursorTs.get(clientId);
      if (explicitTs === undefined || event.ts > explicitTs) {
        const lastPoint = points.at(-1);
        const existingCursor = cursors.get(clientId);
        if (lastPoint) {
          cursors.set(clientId, {
            type: 'cursor',
            clientId,
            nickname: event.nickname,
            color: event.color,
            ts: event.ts,
            targetId,
            x: lastPoint.x,
            y: lastPoint.y,
            tool: event.tool,
            active: !ending,
            page: existingCursor?.targetId === targetId ? existingCursor.page : undefined,
            receivedAt: now,
          });
        } else if (ending && existingCursor?.targetId === targetId) {
          cursors.set(clientId, { ...existingCursor, ts: event.ts, active: false, receivedAt: now });
        }
      }
      scheduleFrame();
      if (ending) strokeExpiryTimers.set(key, setTimeout(() => {
        strokeExpiryTimers.delete(key);
        strokes.delete(key);
        scheduleFrame();
      }, details.pendingCommit ? PENDING_COMMIT_TIMEOUT_MS : 100));
    }),
    client.on('laser', (event) => {
      if (event.clientId === state.getState().selfClientId) return;
      const now = Date.now();
      const key = `${event.clientId}:${event.trailId}`;
      lasers.delete(key);
      lasers.set(key, { ...event, receivedAt: now });
      const lastPoint = event.points.at(-1);
      const explicitTs = lastExplicitCursorTs.get(event.clientId);
      if (lastPoint && (explicitTs === undefined || event.ts > explicitTs)) {
        const existingCursor = cursors.get(event.clientId);
        cursors.set(event.clientId, {
          type: 'cursor',
          clientId: event.clientId,
          nickname: event.nickname,
          color: event.color,
          ts: event.ts,
          targetId: event.targetId,
          x: lastPoint.x,
          y: lastPoint.y,
          tool: 'laser',
          active: true,
          page: existingCursor?.targetId === event.targetId ? existingCursor.page : undefined,
          receivedAt: now,
        });
      }
      scheduleFrame();
      clearTimeout(expiryTimers.get(key));
      expiryTimers.set(key, setTimeout(() => {
        expiryTimers.delete(key);
        lasers.delete(key);
        scheduleFrame();
      }, 1800));
    }),
    client.on('op', ({ op }) => {
      // An immediate undo can supersede a put before it reaches the canvas.
      if (op.collection !== 'strokes' || op.action !== 'delete') return;
      const { targetDocumentIds } = state.getState();
      removePreviews(({ targetId, details }) => details.strokeId === op.entityId && targetDocumentIds[targetId] === op.documentId);
    }),
    client.on('viewport', receiveViewport),
    client.on('viewport_request', ({ targetClientId }) => {
      if (!targetClientId || targetClientId === state.getState().selfClientId) {
        captureLiveViewport();
        client.refreshViewport();
      }
    }),
    client.on('spotlight', (event) => {
      const current = state.getState();
      if (event.clientId === current.selfClientId) return;
      if (event.viewport?.clientId === event.clientId) receiveViewport(event.viewport);
      if (current.followPaused || current.followingClientId !== event.clientId) state.setState({ spotlight: event });
    }),
    client.on('follow_state', ({ clientId, followingClientId, effectiveScale, viewportAspect }) => {
      const current = state.getState();
      state.setState({ followStatesByClient: { ...current.followStatesByClient, [clientId]: followingClientId ?? '' } });
      if (clientId === current.selfClientId) {
        // Ignore stale server echoes that contradict the newest local action.
        if (followingClientId && followingClientId !== desiredFollowingClientId) return;
        if (!followingClientId && desiredFollowingClientId && !current.followPaused && staleFollowClearBudget > 0) {
          staleFollowClearBudget -= 1;
          return;
        }
        if (!followingClientId && !current.followPaused) current.setFollowingClientId(null);
        return;
      }
      const followers = current.followers.filter((id) => id !== clientId);
      const followingSelf = Boolean(followingClientId && followingClientId === current.selfClientId);
      if (followingSelf) {
        followers.push(clientId);
        if (current.followingClientId === clientId && !current.followPaused) current.setFollowingClientId(null);
      }
      state.setState({ followers,
        followerScalesByClient: withFollowerMetric(current.followerScalesByClient, clientId, followingSelf, effectiveScale),
        followerAspectsByClient: withFollowerMetric(current.followerAspectsByClient, clientId, followingSelf, viewportAspect),
      });
    }),
    client.on('presentation_state', (event) => {
      const current = state.getState();
      if (event.active) {
        const presenterClientId = event.presenterClientId;
        if (!presenterClientId || presenterClientId === current.selfClientId) {
          state.setState({ presentationMode: true, presenterClientId: presenterClientId ?? current.selfClientId, presentationDetached: false });
          return;
        }
        state.setState({ presentationMode: true, presenterClientId, presentationDetached: false, followPaused: false, stagePinnedPaneId: null });
        current.setFollowingClientId(presenterClientId);
        if (event.viewport) receiveViewport(event.viewport);
        else client.requestViewport(presenterClientId);
      } else {
        const wasPresenter = current.presenterClientId;
        state.setState({ presentationMode: false, presenterClientId: null, presentationDetached: false, stagePinnedPaneId: null });
        if (wasPresenter && current.followingClientId === wasPresenter) state.getState().setFollowingClientId(null);
      }
    }),
  ];
  const detach = () => {
    if (currentClient !== client) return;
    currentClient = undefined;
    detachCurrent = undefined;
    for (const unsubscribe of unsubscribes) unsubscribe();
    cancelFrame?.();
    clearInterval(staleCutoff);
    for (const timer of expiryTimers.values()) clearTimeout(timer);
    for (const timer of strokeExpiryTimers.values()) clearTimeout(timer);
    lastViewports.clear();
    lastExplicitCursorTs.clear();
    client.disconnect();
    state.setState(emptyRoom());
  };
  detachCurrent = detach;
  return detach;
}
