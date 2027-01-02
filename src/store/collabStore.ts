import { create } from 'zustand';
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
export type RemoteLaserTrail = LaserEvent & { receivedAt: number; version: number };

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

  retainTarget(targetId: CanvasTargetId, keep: (item: T, key: string) => boolean): void {
    const target = this.targets.get(targetId);
    if (!target) return;
    for (const [key, item] of target) if (!keep(item, key)) this.delete(key);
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
const LASER_TRAIL_DURATION_MS = 1800;
const MAX_LASER_TRAIL_POINTS = 2048;
export const READ_ONLY_DOWNGRADE_NOTICE = '房主已将您的权限更改为仅查看，当前为只读模式。';

interface LaserDraft {
  targetId: CanvasTargetId;
  details: Omit<RemoteLaserTrail, 'points' | 'version'>;
  entries: Array<{ point: CollabPoint; receivedAt: number }>;
  snapshot?: RemoteLaserTrail;
  snapshotDetails?: LaserDraft['details'];
}

function appendLaserPoints(trail: LaserDraft, points: readonly CollabPoint[], now: number): void {
  const cutoff = now - LASER_TRAIL_DURATION_MS;
  let expired = 0;
  while (expired < trail.entries.length && trail.entries[expired].receivedAt <= cutoff) expired++;
  if (expired) trail.entries.splice(0, expired);
  for (const point of points) {
    const last = trail.entries.at(-1)?.point;
    if (last && last.x === point.x && last.y === point.y && last.t === point.t) continue;
    trail.entries.push({ point, receivedAt: now });
  }
  if (trail.entries.length > MAX_LASER_TRAIL_POINTS) {
    trail.entries.splice(0, trail.entries.length - MAX_LASER_TRAIL_POINTS);
  }
}

function snapshotLaser(trail: LaserDraft): RemoteLaserTrail {
  const previous = trail.snapshot;
  if (previous && trail.snapshotDetails === trail.details) return previous;
  trail.snapshotDetails = trail.details;
  trail.snapshot = { ...trail.details, version: (previous?.version ?? 0) + 1,
    points: trail.entries.map(({ point }) => point) };
  return trail.snapshot;
}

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
  mathServiceNotice: { message: string; retryAt: number } | null;
  operationNotice: string | null;
  hydration: { phase: 'idle' | 'loading' | 'hydrating' | 'synced'; percent: number; loadedBytes: number;
    totalBytes: number; loadedTargets: number; totalTargets: number };
  hydrationPriorityTargetId: string | null;
}

interface CollabStore extends RoomState {
  committedStrokeIdsByTarget: Record<string, StrokeIdLookup>;
  targetDocumentIds: Record<string, string>;
  activeShareByWorkspace: Record<string, ShareSummary | null>;
  setActiveShare(workspaceId: string, share: ShareSummary | null): void;
  setFollowingClientId(clientId: string | null): void;
  pauseFollow(): void;
  resumeFollow(): void;
  setLastBlobSource(source: Omit<BlobSource, 'updatedAt'> | null): void;
  registerCommittedStrokes(targetId: CanvasTargetId, documentId: string, strokeIds: StrokeIdLookup): () => void;
  reconcileCommittedStrokes(targetId: CanvasTargetId): void;
  setHydration(progress: RoomState['hydration']): void;
  setHydrationPriorityTarget(targetId: string | null): void;
  startPresentation(): void;
  stopPresentation(): void;
  detachPresentation(): void;
  rejoinPresentation(): void;
}

function emptyRoom(): RoomState {
  return {
    mode: 'idle', serverUrl: '', shareId: null, shareToken: null, shareSessionToken: null, workspaceId: null,
    permission: 'view', allowMathOcr: false, allowForkExport: false, protectOwnerLayer: false, expiresAt: null, hasPassword: false,
    connectionStatus: 'disconnected', closedReason: null, selfClientId: null, selfNickname: '', selfColor: '', participants: [],
    remoteCursorsByTarget: {}, remoteLiveStrokesByTarget: {}, remoteLasersByTarget: {},
    followingClientId: null, followedViewport: null,
    followPaused: false, followers: [], spotlight: null,
    presentationMode: false, presenterClientId: null, presentationDetached: false, followStatesByClient: {},
    mathServiceNotice: null, operationNotice: null, lastBlobSource: null,
    hydration: { phase: 'idle', percent: 0, loadedBytes: 0, totalBytes: 0, loadedTargets: 0, totalTargets: 0 },
    hydrationPriorityTargetId: null,
  };
}

const committedStrokeMountCounts = new Map<CanvasTargetId, number>();

export const useCollabStore = create<CollabStore>()((set, get) => ({
  ...emptyRoom(), activeShareByWorkspace: {}, committedStrokeIdsByTarget: {}, targetDocumentIds: {},
  setActiveShare: (workspaceId, share) => set((state) => ({
    activeShareByWorkspace: { ...state.activeShareByWorkspace, [workspaceId]: share },
    ...(share && state.mode === 'owner' && state.shareId === share.id ? {
      hasPassword: share.hasPassword, permission: share.permission, allowMathOcr: share.allowMathOcr, expiresAt: share.expiresAt,
      ...(share.allow_fork_export !== undefined ? { allowForkExport: share.allow_fork_export } : {}),
      ...(share.protect_owner_layer !== undefined ? { protectOwnerLayer: share.protect_owner_layer } : {}),
    } : {}),
  })),
  setFollowingClientId: (clientId) => {
    const { followingClientId, selfClientId, followPaused, followers, spotlight, presenterClientId } = get();
    if ((clientId && clientId === selfClientId) || (followingClientId === clientId && !followPaused)) return;
    if (clientId && presenterClientId && presenterClientId === selfClientId) get().stopPresentation();
    desiredFollowingClientId = clientId;
    staleFollowClearBudget = 1;
    currentClient?.sendFollowState(clientId);
    set({ followingClientId: clientId, followPaused: false,
      followedViewport: clientId ? lastViewports.get(clientId) ?? null : null,
      followers: followers.filter((id) => id !== clientId),
      spotlight: spotlight?.clientId === clientId ? null : spotlight,
      ...(clientId && presenterClientId && presenterClientId !== selfClientId
        ? { presentationDetached: clientId !== presenterClientId } : {}) });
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
    get().setFollowingClientId(null);
    captureLiveViewport();
    currentClient?.sendPresentationState(true);
    set({ presentationMode: true, presenterClientId: selfClientId, presentationDetached: false });
  },
  stopPresentation: () => {
    currentClient?.sendPresentationState(false);
    set({ presentationMode: false, presenterClientId: null, presentationDetached: false });
  },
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
  registerCommittedStrokes: (targetId, documentId, strokeIds) => {
    const mounts = committedStrokeMountCounts.get(targetId) ?? 0;
    committedStrokeMountCounts.set(targetId, mounts + 1);
    if (mounts === 0) {
      set((state) => ({
        committedStrokeIdsByTarget: { ...state.committedStrokeIdsByTarget, [targetId]: strokeIds },
        targetDocumentIds: { ...state.targetDocumentIds, [targetId]: documentId },
      }));
      reconcileRoomStrokes?.(targetId);
    }
    return () => {
      const remaining = (committedStrokeMountCounts.get(targetId) ?? 1) - 1;
      if (remaining) {
        committedStrokeMountCounts.set(targetId, remaining);
        return;
      }
      committedStrokeMountCounts.delete(targetId);
      set((state) => {
        const committedStrokeIdsByTarget = { ...state.committedStrokeIdsByTarget };
        const targetDocumentIds = { ...state.targetDocumentIds };
        delete committedStrokeIdsByTarget[targetId];
        delete targetDocumentIds[targetId];
        return { committedStrokeIdsByTarget, targetDocumentIds };
      });
    };
  },
  reconcileCommittedStrokes: (targetId) => reconcileRoomStrokes?.(targetId),
  setHydration: (hydration) => set({ hydration }),
  setHydrationPriorityTarget: (hydrationPriorityTargetId) => set({ hydrationPriorityTargetId }),
}));

let currentClient: CollabRoomClient | undefined;
let detachCurrent: (() => void) | undefined;
let reconcileRoomStrokes: ((targetId: CanvasTargetId) => void) | undefined;
const lastViewports = new Map<string, RemoteViewportEvent>();
let desiredFollowingClientId: string | null = null;
let staleFollowClearBudget = 0;
type LiveViewportCapture = Omit<RemoteViewportEvent, 'type' | 'clientId' | 'ts'>;
const liveViewportCapturers = new Set<() => LiveViewportCapture | null | undefined>();

export function registerLiveViewportCapturer(capturer: () => LiveViewportCapture | null | undefined): () => void {
  liveViewportCapturers.add(capturer);
  return () => liveViewportCapturers.delete(capturer);
}

function captureLiveViewport(): void {
  if (!currentClient) return;
  for (const capturer of liveViewportCapturers) {
    const viewport = capturer();
    if (viewport) {
      currentClient.sendViewport(viewport);
      return;
    }
  }
}

export function captureCurrentViewport(): void { captureLiveViewport(); }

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
  const lasers = new PreviewBuckets<LaserDraft>();
  let cancelFrame: (() => void) | undefined;
  function scheduleFrame() {
    if (cancelFrame || !(cursors.hasChanges || strokes.hasChanges || lasers.hasChanges)) return;
    const publish = () => {
      cancelFrame = undefined;
      state.setState((current) => ({
        remoteCursorsByTarget: cursors.publish(current.remoteCursorsByTarget, (cursor) => cursor),
        remoteLiveStrokesByTarget: strokes.publish(current.remoteLiveStrokesByTarget, snapshotStroke),
        remoteLasersByTarget: lasers.publish(current.remoteLasersByTarget, snapshotLaser),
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
    strokes.retain(({ details }, key) => {
      if (keep(details)) return true;
      clearStrokeExpiry(key);
      return false;
    });
    lasers.retain(({ details }, key) => {
      if (keep(details)) return true;
      clearLaserExpiry(key);
      return false;
    });
    scheduleFrame();
    for (const clientId of lastViewports.keys()) if (!connected.has(clientId)) lastViewports.delete(clientId);
    for (const clientId of lastExplicitCursorTs.keys()) if (!connected.has(clientId)) lastExplicitCursorTs.delete(clientId);
    const current = state.getState();
    const following = current.followingClientId && connected.has(current.followingClientId);
    if (!following && current.followingClientId) {
      desiredFollowingClientId = null;
      staleFollowClearBudget = 0;
      if (!current.followPaused) client.sendFollowState(null);
    }
    const presenterMissing = current.presentationMode && (!current.presenterClientId || !connected.has(current.presenterClientId));
    const followStatesByClient = { ...current.followStatesByClient };
    for (const clientId of Object.keys(followStatesByClient)) if (!connected.has(clientId)) delete followStatesByClient[clientId];
    state.setState({ participants, followStatesByClient,
      followers: current.followers.filter((id) => connected.has(id)),
      spotlight: current.spotlight && keep(current.spotlight) ? current.spotlight : null,
      ...(following ? {} : { followingClientId: null, followPaused: false, followedViewport: null }),
      ...(presenterMissing ? { presentationMode: false, presenterClientId: null, presentationDetached: false } : {}) });
    const activeShare = current.activeShareByWorkspace[share.workspaceId];
    if (room.mode === 'owner' && activeShare?.id === share.id) {
      current.setActiveShare(share.workspaceId, { ...activeShare, participants, activeCount: participants.length,
        permission: current.permission, allowMathOcr: current.allowMathOcr, expiresAt: current.expiresAt });
    }
  }

  const laserExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const strokeExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function clearLaserExpiry(key: string) {
    clearTimeout(laserExpiryTimers.get(key));
    laserExpiryTimers.delete(key);
  }
  function clearStrokeExpiry(key: string) {
    clearTimeout(strokeExpiryTimers.get(key));
    strokeExpiryTimers.delete(key);
  }
  function removePreviews(matches: (stroke: StrokeDraft) => boolean, targetId?: CanvasTargetId) {
    let removed = false;
    const keep = (stroke: StrokeDraft, key: string) => {
      if (!matches(stroke)) return true;
      clearStrokeExpiry(key);
      removed = true;
      return false;
    };
    if (targetId) strokes.retainTarget(targetId, keep);
    else strokes.retain(keep);
    if (removed) state.setState((current) => ({
      remoteLiveStrokesByTarget: strokes.publish(current.remoteLiveStrokesByTarget, snapshotStroke),
    }));
  }
  // Hand off once the target contains the stroke, even if the room op arrived earlier.
  reconcileRoomStrokes = (targetId) => {
    const committed = state.getState().committedStrokeIdsByTarget[targetId];
    if (committed) removePreviews(({ details }) => committed.has(details.strokeId), targetId);
  };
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
    client.on('welcome', (event) => {
      lastViewports.clear();
      lastExplicitCursorTs.clear();
      const previous = state.getState();
      const followStatesByClient = { ...(event.followStates ?? {}) };
      const presenterClientId = event.presentationMode ? event.presenterClientId ?? null : null;
      const samePresenter = Boolean(presenterClientId && presenterClientId === previous.presenterClientId);
      const wasFollowingPresenter = Boolean(previous.presenterClientId && previous.followingClientId === previous.presenterClientId);
      const followingClientId = previous.followingClientId === event.clientId || (wasFollowingPresenter && !samePresenter)
        ? null : previous.followingClientId;
      desiredFollowingClientId = followingClientId;
      staleFollowClearBudget = 0;
      state.setState({ selfClientId: event.clientId, selfNickname: event.nickname, selfColor: event.color,
        followers: Object.keys(followStatesByClient).filter((id) => followStatesByClient[id] === event.clientId),
        followStatesByClient,
        presentationMode: Boolean(presenterClientId), presenterClientId,
        presentationDetached: samePresenter && previous.presentationDetached,
        followingClientId, followPaused: Boolean(followingClientId && previous.followPaused), followedViewport: null,
        permission: event.permission, allowMathOcr: event.allowMathOcr, expiresAt: event.expiresAt,
        ...(event.allow_fork_export !== undefined ? { allowForkExport: event.allow_fork_export } : {}),
        ...(event.protect_owner_layer !== undefined ? { protectOwnerLayer: event.protect_owner_layer } : {}),
      });
      for (const viewport of Object.values(event.viewports ?? {})) receiveViewport(viewport);
      setRoomPresence(event.participants);
      const current = state.getState();
      if (current.presenterClientId === current.selfClientId && current.followingClientId) {
        current.setFollowingClientId(null);
      }
      if (current.presenterClientId && current.presenterClientId !== current.selfClientId && !current.presentationDetached
        && (current.followingClientId !== current.presenterClientId || current.followPaused)) {
        current.setFollowingClientId(current.presenterClientId);
      } else if (current.followingClientId && current.presenterClientId !== current.selfClientId && !current.followPaused) {
        client.sendFollowState(current.followingClientId);
        client.requestViewport(current.followingClientId);
      } else {
        captureLiveViewport();
        client.refreshViewport();
      }
    }),
    client.on('presence', ({ participants }) => setRoomPresence(participants)),
    client.on('status', ({ status, reason }) => {
      state.setState({ connectionStatus: status, closedReason: reason ?? null });
      if (status === 'closed' || status === 'disconnected') setRoomPresence([]);
      else if (status === 'connecting') {
        for (const key of laserExpiryTimers.keys()) clearLaserExpiry(key);
        for (const key of strokeExpiryTimers.keys()) clearStrokeExpiry(key);
        cursors.retain(() => false); strokes.retain(() => false); lasers.retain(() => false); scheduleFrame();
        state.setState({ participants: [], followers: [], spotlight: null, followStatesByClient: {}, followedViewport: null });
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
      if (event.visible === false) {
        const cursor = cursors.get(event.clientId);
        if (cursor && (cursor.targetId !== event.targetId || cursor.ts > event.ts)) return;
        lastExplicitCursorTs.set(event.clientId, Math.max(event.ts, lastExplicitCursorTs.get(event.clientId) ?? -Infinity));
        cursors.delete(event.clientId);
        scheduleFrame();
        return;
      }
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
    client.on('laser', ({ points, ...event }) => {
      if (event.clientId === state.getState().selfClientId || !points.length) return;
      const now = Date.now();
      const key = `${event.clientId}:${event.trailId}`;
      const previous = lasers.get(key);
      const details = { ...event, receivedAt: now };
      const trail: LaserDraft = previous?.targetId === event.targetId
        ? previous : { targetId: event.targetId, details, entries: [] };
      trail.details = details;
      appendLaserPoints(trail, points, now);
      lasers.set(key, trail);
      const lastPoint = points.at(-1);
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
      clearLaserExpiry(key);
      laserExpiryTimers.set(key, setTimeout(() => {
        laserExpiryTimers.delete(key);
        lasers.delete(key);
        scheduleFrame();
      }, LASER_TRAIL_DURATION_MS));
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
    client.on('follow_state', ({ clientId, followingClientId }) => {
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
      if (followingClientId && followingClientId === current.selfClientId) {
        followers.push(clientId);
        if (current.followingClientId === clientId && !current.followPaused) current.setFollowingClientId(null);
      }
      state.setState({ followers });
    }),
    client.on('presentation_state', (event) => {
      const current = state.getState();
      if (event.active && event.presenterClientId) {
        const { presenterClientId } = event;
        if (event.viewport?.clientId === presenterClientId) receiveViewport(event.viewport);
        if (current.presenterClientId === presenterClientId && current.presentationMode) return;
        state.setState({ presentationMode: true, presenterClientId, presentationDetached: false });
        current.setFollowingClientId(presenterClientId === current.selfClientId ? null : presenterClientId);
      } else if (!event.active) {
        const wasPresenter = current.presenterClientId;
        state.setState({ presentationMode: false, presenterClientId: null, presentationDetached: false });
        if (wasPresenter && current.followingClientId === wasPresenter) state.getState().setFollowingClientId(null);
      }
    }),
  ];
  const detach = () => {
    if (currentClient !== client) return;
    currentClient = undefined;
    detachCurrent = undefined;
    reconcileRoomStrokes = undefined;
    for (const unsubscribe of unsubscribes) unsubscribe();
    cancelFrame?.();
    clearInterval(staleCutoff);
    for (const timer of laserExpiryTimers.values()) clearTimeout(timer);
    for (const timer of strokeExpiryTimers.values()) clearTimeout(timer);
    lastViewports.clear();
    lastExplicitCursorTs.clear();
    client.disconnect();
    state.setState(emptyRoom());
  };
  detachCurrent = detach;
  return detach;
}
