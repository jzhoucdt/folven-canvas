import { resolveStrokeLayerId } from '../store/layers';
import { AI_AUTHOR_KEY, authorFilterHelper, getRecordedStrokeChanges } from '../store/useInkStore';
import type { InkAuthorship, LayerId, LayerMeta, Stroke } from '../types/ink';

type AuthorCount = { name?: string; count: number };

export type LayerPanelCounts = {
  occupied: Set<LayerId>;
  authors: Map<string, AuthorCount>;
};

export function addLayerPanelAuthor(authors: Map<string, AuthorCount>, id: string, name: string | undefined, count: number) {
  const author = authors.get(id);
  if (author) {
    author.name = name || author.name;
    author.count += count;
  } else {
    authors.set(id, { name, count });
  }
}

export function createLayerPanelCounter(layers: readonly LayerMeta[], currentUserId: string | null) {
  const layerById = new Map(layers.map((layer) => [layer.id, layer]));
  return ({ occupied, authors }: LayerPanelCounts, layerId: LayerId, { authorUserId, authorName }: InkAuthorship, count = 0) => {
    occupied.add(layerId);
    if (!authorUserId) return;
    const layer = layerById.get(layerId);
    if (layer && (!layer.visible || (layer.visibility === 'private' && layer.ownerUserId !== currentUserId))) return;
    addLayerPanelAuthor(authors, authorUserId, authorName, count);
  };
}

type StrokeListCounts = LayerPanelCounts & { source: readonly Stroke[]; aiCount: number };

type LayerPanelStrokeStats = {
  layers: readonly LayerMeta[];
  currentUserId: string | null;
  lists: StrokeListCounts[];
};

/** Updates the panel's private counting cache for the current document lists. */
export function updateLayerPanelStats(
  previous: LayerPanelStrokeStats | undefined,
  strokeLists: readonly (readonly Stroke[])[],
  layers: readonly LayerMeta[],
  currentUserId: string | null,
): LayerPanelStrokeStats {
  const reusable = previous?.layers === layers && previous.currentUserId === currentUserId ? previous.lists : undefined;
  const register = createLayerPanelCounter(layers, currentUserId);
  const visibleWithoutAi = authorFilterHelper([AI_AUTHOR_KEY], layers);
  const lists = strokeLists.map((source, index) => {
    const cached = reusable?.[index];
    if (cached?.source === source) return cached;

    // Keep the original author order and last non-empty name within each target.
    // Inserts away from the tail, removals, and replacements can change both.
    const delta = cached && getRecordedStrokeChanges(cached.source, source);
    const append = cached && delta?.recorded && delta.removed.length === 0
      && cached.source.length + delta.inserted.length === source.length
      && delta.inserted.every((stroke, offset) => source[cached.source.length + offset] === stroke);
    const counts: StrokeListCounts = append ? cached : { source, occupied: new Set(), authors: new Map(), aiCount: 0 };
    for (const stroke of append ? delta.inserted : source) {
      register(counts, resolveStrokeLayerId(stroke, layers), stroke, 1);
      if (!visibleWithoutAi(stroke)) counts.aiCount++;
    }
    counts.source = source;
    return counts;
  });
  return { layers, currentUserId, lists };
}
