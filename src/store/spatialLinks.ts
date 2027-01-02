import { getSelectionBounds, objectCorners } from '../canvas/geometry';
import { layoutAnchorBadges } from '../components/scratchpadAnchors';
import { computePointsBBox } from '../engine/spatialIndex';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { documentIdForTarget } from '../sync/syncClient';
import type {
  BBox, CanvasImage, CanvasPageFrame, CanvasTargetId, DocRefCard, InkDocument, MarkdownNote, MultiPaneLayoutPreset, PdfClipCard, SpatialAnchor,
  SpatialLink, Stroke, StudyWorkspaceConfig, WorkspaceResource,
} from '../types/ink';
import { nextEntityUpdatedAt } from './entityTimestamps';
import { collectWorkspaceDocIds, extractShortLabel, getVisiblePanes, resolveCanvasTargetId, resolvePaneTargetId, targetBelongsToWorkspace, workspaceTargetFilter } from './workspaceModel';

export interface TargetCollections {
  pageFramesByTarget?: Readonly<Partial<Record<CanvasTargetId, readonly CanvasPageFrame[]>>>;
  strokesByTarget?: Readonly<Partial<Record<CanvasTargetId, readonly Stroke[]>>>;
  notesByTarget?: Readonly<Partial<Record<CanvasTargetId, readonly MarkdownNote[]>>>;
  clipsByTarget?: Readonly<Partial<Record<CanvasTargetId, readonly PdfClipCard[]>>>;
  docRefsByTarget?: Readonly<Partial<Record<CanvasTargetId, readonly DocRefCard[]>>>;
  imagesByTarget?: Readonly<Partial<Record<CanvasTargetId, readonly CanvasImage[]>>>;
}

export interface TargetSpatialLink {
  link: SpatialLink;
  side: 'from' | 'to';
  localAnchor: SpatialAnchor;
  remoteAnchor: SpatialAnchor;
}

export interface SpatialAnchorTransform {
  linkId: string;
  side: 'from' | 'to';
  bbox: BBox;
  badgeOffset?: SpatialAnchor['badgeOffset'];
}

const emptyLinks: readonly SpatialLink[] = [];
const emptyClips: readonly PdfClipCard[] = [];
const clipLinkPrefix = 'clip-link:';
const docRefLinkPrefix = 'doc-ref-link:';
interface TargetLinkIndex {
  links: SpatialLink[];
  elementIds: Set<string>;
}
const targetsByLinkList = new WeakMap<readonly SpatialLink[], Map<CanvasTargetId, TargetLinkIndex>>();
const sourcesByClipCollections = new WeakMap<NonNullable<TargetCollections['clipsByTarget']>, Map<CanvasTargetId, PdfClipCard[]>>();

function indexTarget<T>(index: Map<CanvasTargetId, T[]>, targetId: CanvasTargetId, item: T) {
  const entries = index.get(targetId);
  if (entries) entries.push(item);
  else index.set(targetId, [item]);
}

function managedAnchorId(link: SpatialLink, anchor: SpatialAnchor): string | undefined {
  if (link.kind === 'clip' && anchor.kind === 'clip' && link.id.startsWith(clipLinkPrefix)) {
    return link.id.slice(clipLinkPrefix.length);
  }
  if (anchor === link.from && isDocRefSpatialLink(link)) return link.id.slice(docRefLinkPrefix.length);
  return undefined;
}

function indexLinksByTarget(links: readonly SpatialLink[]): Map<CanvasTargetId, TargetLinkIndex> {
  let targets = targetsByLinkList.get(links);
  if (!targets) {
    const index = new Map<CanvasTargetId, TargetLinkIndex>();
    const addAnchor = (link: SpatialLink, anchor: SpatialAnchor, addLink: boolean) => {
      let target = index.get(anchor.targetId);
      if (!target) {
        target = { links: [], elementIds: new Set() };
        index.set(anchor.targetId, target);
      }
      if (addLink) target.links.push(link);
      for (const id of anchor.elementIds ?? []) target.elementIds.add(id);
      const managedId = managedAnchorId(link, anchor);
      if (managedId !== undefined) target.elementIds.add(managedId);
    };
    for (const link of links) {
      addAnchor(link, link.from, true);
      addAnchor(link, link.to, link.from.targetId !== link.to.targetId);
    }
    targetsByLinkList.set(links, index);
    targets = index;
  }
  return targets;
}

export function indexSpatialLinks(links: readonly SpatialLink[]): void {
  indexLinksByTarget(links);
}

export function linksForTarget(links: readonly SpatialLink[], targetId: CanvasTargetId): readonly SpatialLink[] {
  return indexLinksByTarget(links).get(targetId)?.links ?? emptyLinks;
}

export function hasSpatialLinkReferences(
  links: readonly SpatialLink[], targetId: CanvasTargetId, changedIds: ReadonlySet<string>,
): boolean {
  if (!links.length || !changedIds.size) return false;
  const linkedIds = indexLinksByTarget(links).get(targetId)?.elementIds;
  if (linkedIds) {
    for (const id of changedIds) if (linkedIds.has(id)) return true;
  }
  return false;
}

/** Select only clips that could produce a badge on this target. */
export function selectClipsForSpatialTarget(
  clipsByTarget: NonNullable<TargetCollections['clipsByTarget']>, targetId: CanvasTargetId,
  workspaceId: string, docIds: ReadonlySet<string>,
): readonly PdfClipCard[] {
  const local = clipsByTarget[targetId] ?? emptyClips;
  if (!targetId.startsWith('pdf-page:') && !targetId.startsWith('docx-page:')) return local;
  let sources = sourcesByClipCollections.get(clipsByTarget);
  if (!sources) {
    sources = new Map();
    for (const clips of Object.values(clipsByTarget)) {
      for (const clip of clips ?? []) indexTarget(sources, `pdf-page:${clip.sourceDocId}:${clip.sourcePage}`, clip);
    }
    sourcesByClipCollections.set(clipsByTarget, sources);
  }
  const incoming = sources.get(targetId.replace(/^docx-page:/, 'pdf-page:') as CanvasTargetId);
  return incoming ? [...local, ...incoming.filter((clip) => clip.targetId !== targetId &&
    targetBelongsToWorkspace(clip.targetId, workspaceId, docIds))] : local;
}

export function clipLinkId(clipId: string): string {
  return clipLinkPrefix + clipId;
}

export function createClipSpatialLink(workspaceId: string, clip: PdfClipCard, ownerDocId: string,
  sourceLabel?: string, sourceKind: InkDocument['kind'] = 'pdf'): SpatialLink {
  const label = sourceLabel ?? clip.sourceLabel;
  const bbox = getSelectionBounds({ strokes: [], notes: [], images: [], clips: [clip], pageFrames: [] })!;
  return {
    id: clipLinkId(clip.id), workspaceId, kind: 'clip', createdAt: clip.createdAt,
    updatedAt: clip.updatedAt ?? clip.createdAt, ...(label && { label }),
    from: {
      docId: clip.sourceDocId, targetId: `${sourceKind === 'docx' ? 'docx' : 'pdf'}-page:${clip.sourceDocId}:${clip.sourcePage}`,
      bbox: { ...clip.sourceRect }, kind: 'pdf-region', pageNumber: clip.sourcePage,
    },
    to: { docId: ownerDocId, targetId: clip.targetId, bbox, kind: 'clip', elementIds: [clip.id] },
  };
}

export function docRefLinkId(cardId: string): string {
  return `${docRefLinkPrefix}${cardId}`;
}

export function isDocRefSpatialLink(link: SpatialLink): boolean {
  return link.id.startsWith(docRefLinkPrefix) && link.to.kind === 'document';
}

export function createDocRefSpatialLink(
  workspaceId: string, card: DocRefCard, ownerDocId = documentIdForTarget(card.targetId),
): SpatialLink {
  return {
    id: docRefLinkId(card.id), workspaceId, kind: 'link', createdAt: card.createdAt, updatedAt: card.updatedAt,
    from: { docId: ownerDocId, targetId: card.targetId, kind: 'canvas-selection',
      bbox: computePointsBBox(objectCorners(card)), elementIds: [card.id] },
    to: { docId: card.docId, targetId: `doc:${card.docId}`, kind: 'document',
      bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 } },
  };
}

export function getEffectiveSpatialLinks(
  workspaceId: string,
  storedLinks: readonly SpatialLink[],
  clipsByTarget: NonNullable<TargetCollections['clipsByTarget']> | readonly PdfClipCard[],
  allDocs: readonly InkDocument[],
  resources: readonly WorkspaceResource[],
): SpatialLink[] {
  const docIds = new Set(collectWorkspaceDocIds(workspaceId, allDocs));
  const docsById = new Map(allDocs.map((doc) => [doc.id, doc]));
  const sourceResources = new Map(resources.filter(({ kind }) => kind === 'pdf' || kind === 'docx')
    .map((resource) => [resource.docId ?? resource.id, resource]));
  const links = new Map(storedLinks.filter((link) => link.workspaceId === workspaceId).map((link) => [link.id, link]));
  const clips: readonly (PdfClipCard | undefined)[] = Array.isArray(clipsByTarget) ? clipsByTarget : Object.values(clipsByTarget).flat();
  for (const clip of clips) {
    if (!clip) continue;
    const id = clipLinkId(clip.id);
    if (links.has(id) || !targetBelongsToWorkspace(clip.targetId, workspaceId, docIds)) continue;
    const doc = docsById.get(clip.sourceDocId);
    const label = clip.sourceLabel ?? sourceResources.get(clip.sourceDocId)?.label ?? (doc && extractShortLabel(doc.title));
    links.set(id, createClipSpatialLink(workspaceId, clip, documentIdForTarget(clip.targetId), label, doc?.kind));
  }
  if (!docsById.get(workspaceId)?.workspace) return [...links.values()];
  const visible = workspaceTargetFilter({ resources: [...resources] });
  return [...links.values()].filter(({ from, to }) => visible(from) && visible(to));
}

export function getSpatialLinksForTarget(links: readonly SpatialLink[], targetId: CanvasTargetId): TargetSpatialLink[] {
  return links.flatMap((link) => {
    const matches: TargetSpatialLink[] = [];
    if (link.from.targetId === targetId) matches.push({ link, side: 'from', localAnchor: link.from, remoteAnchor: link.to });
    if (link.to.targetId === targetId) matches.push({ link, side: 'to', localAnchor: link.to, remoteAnchor: link.from });
    return matches;
  });
}

export function getDocRefBacklinks(links: readonly SpatialLink[], docId: string): TargetSpatialLink[] {
  const targetId = `doc:${docId}` as const;
  return getSpatialLinksForTarget(linksForTarget(links, targetId), targetId)
    .filter(({ localAnchor }) => localAnchor.kind === 'document' && localAnchor.docId === docId);
}

function indexEntitiesForTarget(targetId: CanvasTargetId, collections: TargetCollections) {
  const lazyById = <T extends { id: string }>(getItems: () => readonly T[] | undefined) => {
    let index: Map<string, T> | undefined;
    return () => {
      if (index) return index;
      index = new Map();
      for (const entity of getItems() ?? []) index.set(entity.id, entity);
      return index;
    };
  };
  return {
    clips: lazyById(() => collections.clipsByTarget?.[targetId]),
    notes: lazyById(() => collections.notesByTarget?.[targetId]),
    images: lazyById(() => collections.imagesByTarget?.[targetId]),
    docRefs: lazyById(() => collections.docRefsByTarget?.[targetId]),
    strokes: lazyById(() => collections.strokesByTarget?.[targetId]),
  };
}

function indexedSelectionBounds(elementIds: readonly string[], entities: ReturnType<typeof indexEntitiesForTarget>): BBox | null {
  const selected = new Set(elementIds);
  const unresolved = new Set(selected);
  const matches = <T>(items: ReadonlyMap<string, T>, ids = selected): T[] => {
    const result: T[] = [];
    for (const id of ids) {
      const entity = items.get(id);
      if (entity !== undefined) {
        unresolved.delete(id);
        result.push(entity);
      }
    }
    return result;
  };
  const clips = matches(entities.clips());
  const notes = matches(entities.notes()).map((note) => note.collapsed ? { ...note, height: 32 } : note);
  const images = matches(entities.images());
  const docRefs = matches(entities.docRefs());
  const strokes = unresolved.size ? matches(entities.strokes(), unresolved) : [];
  return getSelectionBounds({
    strokes, notes, clips, images, docRefs, pageFrames: [],
  });
}

export function computeSelectionAnchorBBox(
  targetId: CanvasTargetId, elementIds: readonly string[], collections: TargetCollections,
): BBox | null {
  return elementIds.length ? indexedSelectionBounds(elementIds, indexEntitiesForTarget(targetId, collections)) : null;
}

function sameBounds(a: BBox, b: BBox): boolean {
  return a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;
}

interface LinkReconciliation<Links extends readonly SpatialLink[]> {
  nextLinks: Links;
  updated: SpatialLink[];
  deletedIds: string[];
}

export function reconcileSpatialLinksAfterTargetEdit(
  links: SpatialLink[], targetId: CanvasTargetId, collections: TargetCollections, changedIds?: ReadonlySet<string>,
): LinkReconciliation<SpatialLink[]>;
export function reconcileSpatialLinksAfterTargetEdit(
  links: readonly SpatialLink[], targetId: CanvasTargetId, collections: TargetCollections, changedIds?: ReadonlySet<string>,
): LinkReconciliation<readonly SpatialLink[]>;
export function reconcileSpatialLinksAfterTargetEdit(
  links: readonly SpatialLink[], targetId: CanvasTargetId, collections: TargetCollections, changedIds?: ReadonlySet<string>,
): LinkReconciliation<readonly SpatialLink[]> {
  const updated: SpatialLink[] = [];
  const deletedIds: string[] = [];
  if (changedIds && !hasSpatialLinkReferences(links, targetId, changedIds)) return { nextLinks: links, updated, deletedIds };
  let entities: ReturnType<typeof indexEntitiesForTarget> | undefined;
  const getEntities = () => entities ??= indexEntitiesForTarget(targetId, collections);
  const nextLinks: SpatialLink[] = [];
  const now = Date.now();
  const anchorChanged = (link: SpatialLink, anchor: SpatialAnchor) => {
    if (!changedIds || anchor.targetId !== targetId) return false;
    const managedId = managedAnchorId(link, anchor);
    return (managedId !== undefined && changedIds.has(managedId)) || anchor.elementIds?.some((id) => changedIds.has(id));
  };
  for (const link of links) {
    if (changedIds && !anchorChanged(link, link.from) && !anchorChanged(link, link.to)) {
      nextLinks.push(link);
      continue;
    }
    const refresh = (anchor: SpatialAnchor): SpatialAnchor | null => {
      if (anchor.targetId !== targetId) return anchor;
      if (link.kind === 'clip' && anchor.kind === 'clip') {
        const clips = getEntities().clips();
        const clipExists = link.id.startsWith(clipLinkPrefix) ? clips.has(link.id.slice(clipLinkPrefix.length))
          : anchor.elementIds?.some((id) => clips.has(id));
        if (!clipExists) return null;
      }
      if (!anchor.elementIds?.length) return anchor;
      const bbox = indexedSelectionBounds(anchor.elementIds, getEntities());
      if (!bbox && link.to.resourceId && anchor === link.from) return null;
      return bbox && !sameBounds(anchor.bbox, bbox) ? { ...anchor, bbox } : anchor;
    };
    const managedDocRef = isDocRefSpatialLink(link) && link.from.targetId === targetId && collections.docRefsByTarget;
    const card = managedDocRef ? getEntities().docRefs().get(link.id.slice(docRefLinkPrefix.length)) : undefined;
    const from = managedDocRef && !card ? null : refresh(link.from);
    const to = card && card.docId !== link.to.docId
      ? { ...link.to, docId: card.docId, targetId: `doc:${card.docId}` as const } : refresh(link.to);
    if (!from || !to) {
      deletedIds.push(link.id);
      continue;
    }
    if (from === link.from && to === link.to) nextLinks.push(link);
    else {
      const next = { ...link, from, to, updatedAt: nextEntityUpdatedAt(link, now) };
      updated.push(next);
      nextLinks.push(next);
    }
  }
  return { nextLinks, updated, deletedIds };
}

function pageNumberForAnchor(anchor: SpatialAnchor, doc?: InkDocument): number | undefined {
  if (anchor.kind === 'document') return undefined;
  if (!anchor.targetId.split(':', 1)[0].endsWith('-page')) return anchor.pageNumber;
  const pageId = Number(anchor.targetId.slice(anchor.targetId.lastIndexOf(':') + 1));
  if (doc?.kind === 'pdf' && (doc.virtualPages?.length || doc.hiddenPages?.length)) {
    const index = listPdfPages(doc.pageCount, doc.virtualPages, doc.hiddenPages).findIndex(({ id }) => id === pageId);
    if (index >= 0) return index + 1;
  }
  return anchor.pageNumber ?? (pageId > 0 ? pageId : undefined);
}

export function resourceForDocumentReference(docId: string, resources: readonly WorkspaceResource[]): WorkspaceResource | undefined {
  return resources.find((resource) => ((resource.kind === 'pdf' || resource.kind === 'docx') && (resource.docId ?? resource.id) === docId)
    || resolveCanvasTargetId(resource) === `board:${docId}`);
}

function resourceForAnchor(anchor: SpatialAnchor, resources: readonly WorkspaceResource[]): WorkspaceResource | undefined {
  if (anchor.resourceId) return resources.find(({ id }) => id === anchor.resourceId);
  if (anchor.kind === 'document') return resourceForDocumentReference(anchor.docId, resources);
  const exact = resources.find((resource) => resolveCanvasTargetId(resource) === anchor.targetId);
  if (exact) return exact;
  if (anchor.targetId.startsWith('pdf-scratch-page:')) {
    const companion = resources.filter(({ kind }) => kind === 'companion');
    return companion.find(({ docId }) => docId === anchor.docId) ?? companion[0];
  }
  if (anchor.targetId.startsWith('pdf-page:') || anchor.targetId.startsWith('docx-page:')) {
    return resources.find(({ docId, id, kind }) => (kind === 'pdf' || kind === 'docx') && (docId ?? id) === anchor.docId);
  }
  return undefined;
}

export function formatMediaTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(total / 3600);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (hours ? hours + ':' : '') + pad(Math.floor(total / 60) % 60) + ':' + pad(total % 60);
}

export function formatSpatialAnchorLabel(
  anchor: SpatialAnchor, resources: readonly WorkspaceResource[], allDocs: readonly InkDocument[],
): string {
  const doc = allDocs.find(({ id }) => id === anchor.docId);
  const page = pageNumberForAnchor(anchor, doc);
  const resource = resourceForAnchor(anchor, resources);
  if (anchor.kind === 'video-timestamp' || (anchor.kind === 'web-anchor' && anchor.timestampSec !== undefined)) {
    return '▶ ' + formatMediaTime(anchor.timestampSec ?? 0);
  }
  if (anchor.kind === 'image-region') return resource?.label ?? '图片选区';
  if (anchor.kind === 'web-anchor') return resource?.label ?? '网页';
  if (anchor.kind === 'document') return doc?.title || resource?.label || '文档';
  if (resource?.kind === 'canvas') return resource.label;
  const docResource = resources.find(({ kind, id, docId }) => (kind === 'pdf' || kind === 'docx') && (docId ?? id) === anchor.docId);
  const docLabel = doc && extractShortLabel(doc.title);
  if (page !== undefined) return `${docResource?.label || docLabel || resource?.label || '资料'} · P.${page}`;
  return resource?.label || (anchor.targetId.startsWith('board:') && docLabel) || '画布';
}

export interface SpatialLinkJump {
  paneId: string;
  switchResourceId?: string;
  nextLayout?: MultiPaneLayoutPreset;
  pageNumber?: number;
  bbox: BBox;
  targetId: CanvasTargetId;
}

export function resolveSpatialLinkJump(
  config: StudyWorkspaceConfig, remoteAnchor: SpatialAnchor, sourcePaneId: string | undefined, allDocs: readonly InkDocument[],
): SpatialLinkJump {
  const { targetId, bbox, docId } = remoteAnchor;
  const pageNumber = pageNumberForAnchor(remoteAnchor, allDocs.find(({ id }) => id === docId));
  const destination = { targetId, bbox, ...(pageNumber === undefined ? {} : { pageNumber }) };
  const visible = getVisiblePanes(config);
  const resource = resourceForAnchor(remoteAnchor, config.resources);
  const exact = visible.find((pane) => resolvePaneTargetId(pane, config, allDocs) === targetId);
  const openDocument = resource && (remoteAnchor.resourceId || remoteAnchor.kind === 'document' || resource.kind === 'pdf' || resource.kind === 'docx')
    ? visible.find((pane) => pane.resourceId === resource.id) : undefined;
  const openPane = exact ?? openDocument;
  if (openPane) return { ...destination, paneId: openPane.paneId };

  const alternate = visible.find(({ paneId }) => paneId !== sourcePaneId);
  if (resource && config.layout === 'single' && visible[0]?.resourceId !== resource.id) {
    return { ...destination, paneId: config.panes[1]?.paneId ?? 'p1', switchResourceId: resource.id, nextLayout: 'split-2' };
  }
  const pane = alternate ?? visible[0];
  return {
    ...destination, paneId: pane?.paneId ?? sourcePaneId ?? config.focusedPaneId,
    ...(resource && pane?.resourceId !== resource.id && { switchResourceId: resource.id }),
  };
}

export type SpatialBadgeOptions = Parameters<typeof layoutAnchorBadges>[1];

export function layoutSpatialBadges(
  anchors: readonly (BBox | SpatialAnchor | TargetSpatialLink)[],
  options: SpatialBadgeOptions & { repositionZeroMarginBadges?: boolean; frameHeight?: number; offsetZoom?: number },
): ReturnType<typeof layoutAnchorBadges> {
  const rects = anchors.map((anchor) => 'localAnchor' in anchor ? anchor.localAnchor.bbox : 'bbox' in anchor ? anchor.bbox : anchor);
  const { badgeWidth = 112, badgeHeight = 24, frameWidth, margin = 0, zoom = 1, repositionZeroMarginBadges = false } = options;
  const placed = layoutAnchorBadges(rects, { ...options, badgeWidth, badgeHeight });

  // PDF pages with no margin: left-fallback badges land at x=0 on top of left-aligned headings.
  // When explicitly opted in, right-align them inside the top-right corner of their anchor region.
  if (repositionZeroMarginBadges && margin === 0) {
    for (let i = 0; i < placed.length; i++) {
      const badge = placed[i];
      const rect = rects[i];
      if (!badge || !rect || badge.side !== 'left') continue;
      const rectRight = rect.maxX * zoom;
      badge.left = Math.min(Math.max(0, rectRight - badgeWidth - 8), Math.max(0, frameWidth - badgeWidth));
      badge.top = Math.max(4, rect.minY * zoom - 4);
      // badge.side is intentionally left unchanged — it drives the arrow glyph direction
    }
  }

  const ordered = placed.filter((_, index) => {
    const item = anchors[index];
    return !('localAnchor' in item ? item.localAnchor.badgeOffset : 'bbox' in item && item.badgeOffset);
  }).sort((a, b) => a.top - b.top);
  for (const [index, badge] of ordered.entries()) {
    badge.left = Math.min(Math.max(0, badge.left), Math.max(0, frameWidth - badgeWidth));
    for (let prev = 0; prev < index; prev++) {
      const other = ordered[prev];
      if (Math.abs(badge.left - other.left) < badgeWidth) badge.top = Math.max(badge.top, other.top + badgeHeight + 2);
    }
  }
  for (const [index, badge] of placed.entries()) {
    const item = anchors[index];
    const offset = 'localAnchor' in item ? item.localAnchor.badgeOffset : 'bbox' in item ? item.badgeOffset : undefined;
    if (!offset) continue;
    const offsetZoom = options.offsetZoom ?? zoom;
    badge.left = Math.min(Math.max(0, badge.left + offset.dx * offsetZoom), Math.max(0, frameWidth - badgeWidth));
    badge.top = Math.min(Math.max(0, badge.top + offset.dy * offsetZoom), Math.max(0, (options.frameHeight ?? Infinity) - badgeHeight));
  }
  return placed;
}
