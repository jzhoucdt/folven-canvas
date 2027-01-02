import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { BlockQuoteCard } from '../canvas/BlockQuoteCard';
import { useCanvasSurfaceCommands } from '../canvas/canvasInteraction';
import { boxesOverlap } from '../canvas/objectCulling';
import { useSpatialLinkContext } from '../components/spatialLinkContext';
import { addBlockDocument, blockWorkspace, changeBlockDocument } from '../store/blockDocuments';
import { readCanvasCamera } from '../store/canvasCameraStore';
import { useFocusedPages } from '../store/focusedContext';
import { addNamedCanvasToWorkspace, openWorkspaceResourceInNextPane } from '../store/library';
import { useResourceJump, type ResourcePaneProps } from '../store/resourceAnchors';
import { openResourceAnchor } from '../store/spatialLinkNavigation';
import { useInkStore } from '../store/useInkStore';
import {
  DEFAULT_GLOBAL_CANVAS_TITLE, getVisiblePanes, resolveCanvasTargetId, resolveDefaultWorkspaceCanvas,
  resolvePaneTargetId, workspaceTargetFilter,
} from '../store/workspaceModel';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, PdfClipCard, SpatialAnchor, WorkspaceResource } from '../types/ink';
import { BlockDocWorkspace, type BlockDocWorkspaceProps } from './BlockDocWorkspace';
import {
  createCanvasEmbedBlock, createQuoteCard, insertBlockAfter, removeQuoteCard, updateBlock, upsertQuoteCard,
  type BlockBounds, type BlockNode, type BlockQuoteCardData, type CanvasEmbed, type MediaRef,
} from './blockModel';
import { canvasAnchor, canvasSnapshot, toBounds, useCanvasPreview } from './canvasPreview';
import { captureMedia, mediaAnchor } from './mediaCapture';
import { t } from '../i18n';

const pendingCanvasViews = new Map<string, Promise<CanvasEmbed>>();

function sourceAnchor(workspaceId: string, resourceId: string, blockId: string): SpatialAnchor {
  return { kind: 'note', resourceId, elementIds: [blockId], docId: workspaceId, targetId: `doc:${workspaceId}`,
    bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 } };
}

function canvasResource(resources: WorkspaceResource[], target: CanvasTargetId) {
  return resources.find((item) => item.kind === 'companion'
    ? target.startsWith('pdf-scratch-page:') : resolveCanvasTargetId(item) === target);
}

function canvasTarget(resources: WorkspaceResource[], resourceId: string, target?: CanvasTargetId) {
  const resource = resources.find((item) => item.id === resourceId);
  if (resource?.kind === 'companion' && target?.startsWith('pdf-scratch-page:')
    && workspaceTargetFilter({ resources })({ targetId: target })) return target;
  return resolveCanvasTargetId(resource) ?? undefined;
}

function CanvasPreview({ embed, target }: { embed: CanvasEmbed; target?: CanvasTargetId }) {
  const live = useCanvasPreview(target, embed.bounds);
  const url = live ?? embed.snapshot;
  return url ? <img src={url} alt={embed.title + ' 手写预览'} /> : <span>暂无预览</span>;
}

export async function embedCanvasSelection(workspaceId: string, targetId: CanvasTargetId, box: BBox) {
  const config = blockWorkspace(workspaceId);
  const canvas = canvasResource(config.resources, targetId);
  if (!canvas) throw new Error('找不到来源画布');
  const open = getVisiblePanes(config).map((pane) => pane.resourceId);
  const documents = config.resources.filter((item) => item.kind === 'blockdoc');
  const destination = documents.find((item) => open.includes(item.id)) ?? documents.at(-1);
  const bounds = toBounds(box);
  const snapshot = await canvasSnapshot(targetId, bounds);
  const block = createCanvasEmbedBlock({ resourceId: canvas.id, title: canvas.label, targetId, bounds, snapshot });
  let resourceId = destination?.id;
  if (resourceId) {
    await changeBlockDocument(workspaceId, resourceId, (doc) => insertBlockAfter(doc, null, block));
  } else {
    resourceId = (await addBlockDocument(workspaceId, undefined, { blocks: [block], quoteCards: [] })).id;
  }
  if (config.layout === 'single') await openWorkspaceResourceInNextPane(workspaceId, resourceId);
  await openResourceAnchor(workspaceId, sourceAnchor(workspaceId, resourceId, block.id));
}

export function BlockDocumentPane({ workspaceId, resource, paneId, readOnly, onImportMedia }:
  ResourcePaneProps & Pick<BlockDocWorkspaceProps, 'onImportMedia'>) {
  const { getActiveTarget, getCanvasCenter, getCanvasCamera, notify } = useCanvasSurfaceCommands();
  const context = useSpatialLinkContext();
  const pages = useFocusedPages();
  const [focus, setFocus] = useState({ id: '', token: 0 });
  useResourceJump(workspaceId, paneId, resource.id, (anchor) => {
    const id = anchor.elementIds?.[0];
    if (id) setFocus((previous) => ({ id, token: previous.token + 1 }));
  });
  const clips = useInkStore((state) => state.clipsByTarget);
  const resources = context?.resources ?? [];
  const sources = useMemo(() => {
    const media = new Map<string, { resource: WorkspaceResource; clip?: PdfClipCard }>();
    for (const item of resources) {
      if (item.kind === 'pdf' || item.kind === 'image' || item.kind === 'video') media.set(item.id, { resource: item });
    }
    const visible = workspaceTargetFilter({ resources });
    for (const group of Object.values(clips)) {
      for (const clip of group) {
        const item = resources.find((r) => r.kind === 'pdf' && (r.docId ?? r.id) === clip.sourceDocId);
        if (item && visible(clip)) media.set('clip:' + clip.id, { resource: item, clip });
      }
    }
    return media;
  }, [resources, clips]);

  function destination() {
    const config = blockWorkspace(workspaceId);
    const docs = useInkStore.getState().documents;
    const visible = getVisiblePanes(config).flatMap((pane) => {
      const target = resolvePaneTargetId(pane, config, docs, pages);
      const canvas = target && canvasResource(config.resources, target);
      return target && canvas ? [{ canvas, target }] : [];
    });
    const active = getActiveTarget();
    const shown = visible.find(({ target }) => target === active) ?? visible[0];
    if (shown) return shown;
    const canvas = canvasResource(config.resources, active) ?? resolveDefaultWorkspaceCanvas(config.resources, workspaceId)
      ?? config.resources.find((item) => item.kind === 'canvas');
    const target = canvas && canvasTarget(config.resources, canvas.id, active);
    return canvas && target ? { canvas, target } : undefined;
  }

  function buildCanvasEmbed(canvas: WorkspaceResource, target: CanvasTargetId): CanvasEmbed {
    const owner = useInkStore.getState().documents.find((doc) => doc.id === documentIdForTarget(target));
    const camera = getCanvasCamera(target) ?? readCanvasCamera(target, owner);
    const view = Array.from(document.querySelectorAll<HTMLElement>('.ink-canvas')).find((node) => node.dataset.targetId === target);
    const bounds = { x: -camera.x / camera.zoom, y: -camera.y / camera.zoom,
      width: (view?.clientWidth || 720) / camera.zoom, height: (view?.clientHeight || 480) / camera.zoom };
    return { resourceId: canvas.id, targetId: target, title: canvas.label, bounds };
  }

  function currentView(): CanvasEmbed | Promise<CanvasEmbed> {
    const pending = pendingCanvasViews.get(workspaceId);
    if (pending) return pending;
    const destinationCanvas = destination();
    if (destinationCanvas) return buildCanvasEmbed(destinationCanvas.canvas, destinationCanvas.target);
    const prepare = (async () => {
      const canvas = await addNamedCanvasToWorkspace(workspaceId, DEFAULT_GLOBAL_CANVAS_TITLE);
      const target = resolveCanvasTargetId(canvas);
      if (!target) throw new Error('Canvas target is unavailable');
      if (blockWorkspace(workspaceId).layout === 'single') await openWorkspaceResourceInNextPane(workspaceId, canvas.id);
      return buildCanvasEmbed(canvas, target);
    })().finally(() => pendingCanvasViews.delete(workspaceId));
    pendingCanvasViews.set(workspaceId, prepare);
    return prepare;
  }

  function jump(anchor: SpatialAnchor) {
    // A split can leave a second, inactive copy of the destination tab in the editor's group.
    const config = blockWorkspace(workspaceId);
    const docs = useInkStore.getState().documents;
    const visible = getVisiblePanes(config).find((pane) => anchor.resourceId
      ? anchor.resourceId === pane.resourceId
      : resolvePaneTargetId(pane, config, docs, pages) === anchor.targetId);
    void context?.jumpToAnchor?.(anchor, visible?.paneId ?? paneId).catch(() => notify('无法跳转到关联位置'));
  }

  function showCanvas(id: string, bounds: BlockBounds, target?: CanvasTargetId) {
    const resolved = canvasTarget(resources, id, target);
    if (!resolved) return notify('来源画布已移除');
    jump(canvasAnchor(resolved, bounds));
  }

  async function send(block: BlockNode) {
    let place = destination();
    if (!place) {
      const canvas = await addNamedCanvasToWorkspace(workspaceId, DEFAULT_GLOBAL_CANVAS_TITLE);
      place = { canvas, target: resolveCanvasTargetId(canvas)! };
    }
    const { canvas, target } = place;
    const camera = readCanvasCamera(target);
    const center = getCanvasCenter(target) ?? { x: (360 - camera.x) / camera.zoom, y: (240 - camera.y) / camera.zoom };
    const bounds = { x: center.x - 160, y: center.y - 96, width: 320, height: 192 };
    const config = blockWorkspace(workspaceId);
    const cards = config.resources.flatMap((item) => item.blockDoc?.quoteCards ?? [])
      .filter((card) => canvasTarget(config.resources, card.canvasResourceId, card.targetId) === target);
    for (const { bounds: other } of cards.sort((a, b) => a.bounds.y - b.bounds.y)) {
      if (bounds.x < other.x + other.width && bounds.x + bounds.width > other.x
        && bounds.y < other.y + other.height && bounds.y + bounds.height > other.y) bounds.y = other.y + other.height + 16;
    }
    const card = { ...createQuoteCard(block.id, canvas.id, bounds), targetId: target };
    await changeBlockDocument(workspaceId, resource.id, (doc) => upsertQuoteCard(doc, card));
    if (config.layout === 'single') await openWorkspaceResourceInNextPane(workspaceId, canvas.id);
    jump(canvasAnchor(target, bounds));
  }

  if (!resource.blockDoc) return <div role="alert">无法读取块文档</div>;
  return <BlockDocWorkspace title={resource.label} data={resource.blockDoc} readOnly={readOnly}
    viewportKey={JSON.stringify([workspaceId, paneId, resource.id])}
    focusBlockId={focus.id} focusToken={focus.token}
    onChange={(data) => void changeBlockDocument(workspaceId, resource.id, () => data).catch(() => notify('无法保存块文档'))}
    onSendToCanvas={(block) => void send(block).catch(() => notify('无法创建画布卡片'))}
    onJumpToCard={(card) => showCanvas(card.canvasResourceId, card.bounds, card.targetId)}
    captureCanvas={currentView}
    onResolveCanvasEmbed={(id, canvasEmbed) => {
      void changeBlockDocument(workspaceId, resource.id, (doc) => doc.blocks.some((block) =>
        block.id === id && block.type === 'canvasEmbed' && !block.canvasEmbed)
        ? updateBlock(doc, id, { canvasEmbed }) : doc).catch(() => notify(t('block.canvasEmbedFailed')));
    }}
    onImportMedia={onImportMedia}
    renderCanvasPreview={(embed) => <CanvasPreview embed={embed} target={canvasTarget(resources, embed.resourceId, embed.targetId)} />}
    onJumpToCanvas={(embed) => showCanvas(embed.resourceId, embed.bounds, embed.targetId)}
    mediaSources={Array.from(sources, ([id, { resource: item, clip }]) => ({
      id, kind: item.kind as MediaRef['kind'], label: clip ? item.label + ' · 摘录 P.' + clip.sourcePage : item.label,
    }))}
    captureMedia={async (id, position) => {
      const source = sources.get(id);
      if (!source) throw new Error('来源已移除');
      const item = source.resource;
      return captureMedia(workspaceId, item, position ?? (item.kind === 'pdf' ? pages[item.docId ?? item.id] : undefined), source.clip);
    }}
    onJumpToMedia={(ref) => {
      const item = resources.find((entry) => entry.id === ref.resourceId && entry.kind === ref.kind);
      if (item) jump(mediaAnchor(workspaceId, item, ref));
      else notify('来源资料已移除');
    }} />;
}

interface ResolvedQuoteCard {
  resourceId: string;
  label: string;
  card: BlockQuoteCardData;
  block: BlockNode;
  bounds: BBox;
}

const BlockQuoteCardEntry = memo(function BlockQuoteCardEntry({
  workspaceId, resourceId, label, card, block, readOnly, paneId, getZoom, jumpToAnchor, notify, onDragCardChange,
}: {
  workspaceId: string;
  resourceId: string;
  label: string;
  card: BlockQuoteCardData;
  block: BlockNode;
  readOnly: boolean;
  paneId?: string;
  getZoom: () => number;
  jumpToAnchor?: (anchor: SpatialAnchor, paneId?: string) => Promise<void>;
  notify: (message: string) => void;
  onDragCardChange: (cardId: string, active: boolean) => void;
}) {
  const handleMove = useCallback((bounds: BlockBounds) => {
    void changeBlockDocument(workspaceId, resourceId, (doc) =>
      upsertQuoteCard(doc, { ...card, bounds })).catch(() => notify('无法保存画布卡片'));
  }, [workspaceId, resourceId, card, notify]);

  const handleRemove = useCallback(() => {
    void changeBlockDocument(workspaceId, resourceId, (doc) =>
      removeQuoteCard(doc, card.id)).catch(() => notify('无法保存画布卡片'));
  }, [workspaceId, resourceId, card.id, notify]);

  const handleJump = useCallback(() => {
    void jumpToAnchor?.(sourceAnchor(workspaceId, resourceId, card.blockId), paneId)
      .catch(() => notify('无法打开源块'));
  }, [jumpToAnchor, workspaceId, resourceId, card.blockId, paneId, notify]);

  const handleDragActive = useCallback((active: boolean) => {
    onDragCardChange(card.id, active);
  }, [card.id, onDragCardChange]);

  return <BlockQuoteCard title={label} card={card} block={block} getZoom={getZoom}
    onMove={readOnly ? undefined : handleMove}
    onRemove={readOnly ? undefined : handleRemove}
    onJump={handleJump}
    onDragActiveChange={handleDragActive} />;
});

export const BlockQuoteLayer = memo(function BlockQuoteLayer({ targetId, readOnly, paneId, zoom, worldBounds, includeAll = false, pinnedBounds }: {
  targetId: CanvasTargetId;
  readOnly: boolean;
  paneId?: string;
  zoom: number;
  worldBounds?: BBox | null;
  includeAll?: boolean;
  pinnedBounds?: BBox;
}) {
  const context = useSpatialLinkContext();
  const { notify } = useCanvasSurfaceCommands();
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const getZoom = useCallback(() => zoomRef.current, []);
  const [activeDragIds, setActiveDragIds] = useState<ReadonlySet<string>>(() => new Set());

  const handleDragCardChange = useCallback((cardId: string, active: boolean) => {
    setActiveDragIds((previous) => {
      if (active ? previous.has(cardId) : !previous.has(cardId)) return previous;
      const next = new Set(previous);
      if (active) next.add(cardId);
      else next.delete(cardId);
      return next;
    });
  }, []);

  const resources = context?.resources;
  const targetCards = useMemo<ResolvedQuoteCard[]>(() => {
    if (!resources?.length) return [];
    const resourceById = new Map<string, WorkspaceResource>();
    for (const item of resources) resourceById.set(item.id, item);
    const targetVisible = workspaceTargetFilter({ resources });
    const resolved: ResolvedQuoteCard[] = [];

    for (const { id, label, blockDoc } of resources) {
      if (!blockDoc?.quoteCards.length) continue;
      const blocksById = new Map<string, BlockNode>();
      for (const entry of blockDoc.blocks) blocksById.set(entry.id, entry);

      for (const card of blockDoc.quoteCards) {
        const resource = resourceById.get(card.canvasResourceId);
        const cardTarget = resource?.kind === 'companion' && card.targetId?.startsWith('pdf-scratch-page:')
          && targetVisible({ targetId: card.targetId })
          ? card.targetId
          : resolveCanvasTargetId(resource) ?? undefined;
        if (cardTarget !== targetId) continue;
        const block = blocksById.get(card.blockId);
        if (!block) continue;
        const effectiveWidth = block.type === 'math' ? Math.max(card.bounds.width, 620) : card.bounds.width;
        resolved.push({
          resourceId: id,
          label,
          card,
          block,
          bounds: {
            minX: card.bounds.x,
            minY: card.bounds.y,
            maxX: card.bounds.x + effectiveWidth,
            maxY: card.bounds.y + card.bounds.height,
          },
        });
      }
    }
    return resolved;
  }, [resources, targetId]);

  const visibleCards = useMemo(() => {
    if (includeAll || !worldBounds) return targetCards;
    return targetCards.filter((entry) =>
      activeDragIds.has(entry.card.id)
      || boxesOverlap(entry.bounds, worldBounds)
      || (pinnedBounds !== undefined && boxesOverlap(entry.bounds, pinnedBounds)));
  }, [targetCards, includeAll, worldBounds, activeDragIds, pinnedBounds]);

  if (!context || !visibleCards.length) return null;
  const { workspaceId, jumpToAnchor } = context;

  return visibleCards.map(({ resourceId, label, card, block }) => (
    <BlockQuoteCardEntry key={card.id} workspaceId={workspaceId} resourceId={resourceId}
      label={label} card={card} block={block} readOnly={readOnly} paneId={paneId}
      getZoom={getZoom} jumpToAnchor={jumpToAnchor} notify={notify} onDragCardChange={handleDragCardChange} />
  ));
});
