import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createAutoDirectorState, receiveDirectorSignal, tickAutoDirector } from '../canvas/autoDirector';
import type { DirectorPaneInfo } from '../canvas/collabViewportSync';
import { useCollabStore, type RemoteViewportEvent } from '../store/collabStore';
import { createDockGroup, listAllGroups, type DockTab, type DockTabGroupNode } from '../store/dockLayout';
import { dockTabForResource, resolveDockTabTargetId, resourceForDockTab, type ResolvedStudyWorkspaceConfig } from '../store/workspaceModel';
import type { CanvasTargetId, InkDocument } from '../types/ink';

export function describeDirectorPane(group: DockTabGroupNode, config: ResolvedStudyWorkspaceConfig): DirectorPaneInfo | null {
  const tab = group.tabs.find(({ id }) => id === group.activeTabId);
  if (!tab) return null;
  const resource = resourceForDockTab(tab, config);
  const title = tab.kind === 'companion-notes' ? '随页笔记' : resource?.label || tab.title || '窗格';
  return { paneId: group.id, tabId: tab.id, docId: tab.docId, kind: tab.kind, title: Array.from(title).slice(0, 120).join('') };
}

interface DirectorPane {
  info: DirectorPaneInfo;
  group: DockTabGroupNode;
  tab: DockTab;
}

function samePanes(a: DirectorPaneInfo[], b: DirectorPaneInfo[]): boolean {
  return a.length === b.length && a.every((pane, index) => {
    const other = b[index];
    return pane.paneId === other.paneId && pane.tabId === other.tabId && pane.docId === other.docId &&
      pane.kind === other.kind && pane.title === other.title;
  });
}

function matchesTarget(pane: DirectorPane, target: string, config: ResolvedStudyWorkspaceConfig, documents: InkDocument[]): boolean {
  const { tab } = pane;
  if (target === resolveDockTabTargetId(tab, config, documents)) return true;
  if (tab.kind === 'pdf' || tab.kind === 'docx') return target.startsWith(`${tab.kind}-page:${tab.docId}:`);
  return tab.kind === 'companion-notes' && (target.startsWith(`pdf-scratch-page:${tab.docId}:`) || target === `pdf-scratch-doc:${tab.docId}`);
}

function resolvePanes(local: DirectorPane[], config: ResolvedStudyWorkspaceConfig, advertised?: DirectorPaneInfo[]): DirectorPane[] {
  if (!advertised?.length) return local;
  const localTabs = local.flatMap(({ group }) => group.tabs);
  const knownTabs = [...localTabs, ...config.resources.map((resource) => dockTabForResource(resource, config))];
  const resolved = new Map<string, DirectorPane>();
  for (const info of advertised) {
    const nearby = local.find(({ group }) => group.id === info.paneId);
    const matches = (tab: DockTab) => tab.kind === info.kind && (info.tabId ? tab.id === info.tabId : !info.docId || tab.docId === info.docId);
    const tab = nearby?.group.tabs.find(matches) ?? knownTabs.find(matches);
    if (!tab || !resourceForDockTab(tab, config)) continue;
    const group = nearby?.tab === tab ? nearby.group : createDockGroup(info.paneId, [tab]);
    resolved.set(info.paneId, { info, group, tab });
  }
  if (resolved.size < 2) for (const pane of local) if (!resolved.has(pane.info.paneId)) resolved.set(pane.info.paneId, pane);
  return [...resolved.values()];
}

function paneForViewport(panes: DirectorPane[], viewport: RemoteViewportEvent, config: ResolvedStudyWorkspaceConfig, documents: InkDocument[]) {
  const { paneId, activePane } = viewport.viewport;
  const named = panes.find(({ info }) => info.paneId === (paneId ?? activePane?.paneId));
  if (named && (activePane || matchesTarget(named, viewport.activeTargetId, config, documents))) return named;
  return panes.find((pane) => matchesTarget(pane, viewport.activeTargetId, config, documents)) ?? named;
}

function useNarrowWorkspace(workspace: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.innerWidth < 768);
  useLayoutEffect(() => {
    const element = workspace.current;
    if (!enabled || !element) return;
    const measure = (width = element.clientWidth) => setNarrow((width || window.innerWidth) < 768);
    measure();
    const resize = () => measure();
    window.addEventListener('resize', resize);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(([entry]) => measure(entry?.contentRect.width));
    observer?.observe(element);
    return () => { observer?.disconnect(); window.removeEventListener('resize', resize); };
  }, [enabled, workspace]);
  return narrow;
}

export function useCompactCollabDirector({ workspace, workspaceId, peerId, enabled, config, documents }: {
  workspace: RefObject<HTMLDivElement | null>; workspaceId: string; peerId: string | null; enabled: boolean;
  config: ResolvedStudyWorkspaceConfig; documents: InkDocument[];
}) {
  const compactOverride = useCollabStore((state) => state.compactDirectorMode);
  const narrow = useNarrowWorkspace(workspace, enabled && Boolean(peerId) && compactOverride === null);
  const session = enabled && (compactOverride ?? narrow) && peerId ? `${workspaceId}:${peerId}` : null;
  const local = useMemo(() => listAllGroups(config.dockRoot).flatMap((group): DirectorPane[] => {
    const info = describeDirectorPane(group, config);
    const tab = group.tabs.find(({ id }) => id === group.activeTabId);
    return info && tab ? [{ info, group, tab }] : [];
  }), [config]);
  const initial = useMemo(() => createAutoDirectorState({ openPanes: local.map(({ info }) => info), activePaneId: config.activeGroupId }),
    [config.activeGroupId, local]);
  const [director, setDirector] = useState(() => ({ session, state: initial }));
  const state = director.session === session ? director.state : initial;
  const advertised = useRef<DirectorPaneInfo[] | undefined>(undefined);
  const inputs = useRef({ config, documents, local, initial });
  useLayoutEffect(() => { inputs.current = { config, documents, local, initial }; }, [config, documents, initial, local]);

  useLayoutEffect(() => {
    advertised.current = undefined;
    setDirector({ session, state: inputs.current.initial });
    if (!session || !peerId) return;
    const receive = (room: ReturnType<typeof useCollabStore.getState>, previous?: ReturnType<typeof useCollabStore.getState>) => {
      if (room.workspaceId !== workspaceId || room.followingClientId !== peerId || room.followPaused) return;
      const { config, documents, local } = inputs.current;
      const view = room.followedViewport;
      const changedViewport = view?.clientId === peerId && view !== previous?.followedViewport;
      if (changedViewport && view.viewport.openPanes !== undefined) advertised.current = view.viewport.openPanes;
      const strokesChanged = room.remoteLiveStrokesByTarget !== previous?.remoteLiveStrokesByTarget;
      const lasersChanged = room.remoteLasersByTarget !== previous?.remoteLasersByTarget;
      if (previous && !changedViewport && !strokesChanged && !lasersChanged) return;
      const panes = resolvePanes(local, config, advertised.current);
      const pane = view && paneForViewport(panes, view, config, documents);
      const now = Date.now();
      let live: { targetId: CanvasTargetId; receivedAt: number } | undefined;
      if (lasersChanged) {
        for (const [target, lasers] of Object.entries(room.remoteLasersByTarget)) {
          if (lasers === previous?.remoteLasersByTarget[target]) continue;
          for (const [id, item] of Object.entries(lasers)) {
            if (item.clientId === peerId && item !== previous?.remoteLasersByTarget[target]?.[id] && now - item.receivedAt < 1800 &&
              (!live || item.receivedAt >= live.receivedAt)) live = item;
          }
        }
      }
      if (strokesChanged) {
        for (const [target, strokes] of Object.entries(room.remoteLiveStrokesByTarget)) {
          if (strokes === previous?.remoteLiveStrokesByTarget[target]) continue;
          for (const [id, item] of Object.entries(strokes)) {
            if (item.clientId === peerId && item !== previous?.remoteLiveStrokesByTarget[target]?.[id] && now - item.receivedAt < 1800 &&
              (item.phase === 'start' || item.phase === 'move') && (!live || item.receivedAt > live.receivedAt)) live = item;
          }
        }
      }
      const livePane = live && (live.targetId === view?.activeTargetId && pane ? pane
        : panes.find((candidate) => matchesTarget(candidate, live.targetId, config, documents)));
      const openPanes = panes.map(({ info }) => info);
      setDirector((current) => {
        if (current.session !== session) return current;
        let next = current.state;
        if (!samePanes(next.openPanes, openPanes)) next = { ...next, openPanes };
        if (changedViewport && (pane || view.viewport.stagePinnedPaneId !== undefined)) {
          next = receiveDirectorSignal(next, {
            paneId: pane?.info.paneId ?? view.viewport.stagePinnedPaneId ?? '',
            tier: pane ? next.presenterPaneId === null ? 'strong' : view.viewport.signalTier ?? 'strong' : 'weak', timestamp: now,
            stagePinnedPaneId: view.viewport.stagePinnedPaneId, title: pane?.info.title,
          });
        }
        if (livePane && live) next = receiveDirectorSignal(next, { paneId: livePane.info.paneId, tier: 'strong', timestamp: now });
        return next === current.state ? current : { session, state: next };
      });
    };
    receive(useCollabStore.getState());
    return useCollabStore.subscribe(receive);
  }, [peerId, session, workspaceId]);

  const dueAt = state.pendingSwitch?.dueAt;
  useEffect(() => {
    if (!session || dueAt === undefined) return;
    const timer = setTimeout(() => setDirector((current) => current.session === session && !useCollabStore.getState().followPaused
      ? { session, state: tickAutoDirector(current.state, Date.now()) } : current), Math.max(0, dueAt - Date.now()));
    return () => clearTimeout(timer);
  }, [dueAt, session]);

  const groups = useMemo(() => resolvePanes(local, config, state.openPanes), [config, local, state.openPanes]);
  return {
    state, groups,
    active: Boolean(session && groups.length >= 2),
    update: (change: (previous: typeof state) => typeof state) => setDirector((current) => ({ session, state: change(current.state) })),
  };
}
