import { resolveStrokeLayerId } from '../store/layers';
import { AI_AUTHOR_KEY, authorFilterHelper, getStrokeDeltaChain } from '../store/useInkStore';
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

type StrokeListCounts = LayerPanelCounts & {
  source: readonly Stroke[];
  aiCount: number;
  layerCounts: Map<LayerId, number>;
  authorNameCounts: Map<string, Map<string, number>>;
};

type LayerPanelStrokeStats = {
  layers: readonly LayerMeta[];
  currentUserId: string | null;
  lists: StrokeListCounts[];
};

/** Updates the panel's private counting cache for the current document lists in O(delta) time. */
export function updateLayerPanelStats(
  previous: LayerPanelStrokeStats | undefined,
  strokeLists: readonly (readonly Stroke[])[],
  layers: readonly LayerMeta[],
  currentUserId: string | null,
): LayerPanelStrokeStats {
  const reusable = previous?.layers === layers && previous.currentUserId === currentUserId ? previous.lists : undefined;
  const layerById = new Map(layers.map((layer) => [layer.id, layer]));
  const visibleWithoutAi = authorFilterHelper([AI_AUTHOR_KEY], layers);

  const isAuthorVisibleOnLayer = (layerId: LayerId) => {
    const layer = layerById.get(layerId);
    return !(layer && (!layer.visible || (layer.visibility === 'private' && layer.ownerUserId !== currentUserId)));
  };

  const applyStroke = (counts: StrokeListCounts, stroke: Stroke, delta: 1 | -1) => {
    const layerId = resolveStrokeLayerId(stroke, layers);
    const nextLayerCount = (counts.layerCounts.get(layerId) ?? 0) + delta;
    if (nextLayerCount > 0) {
      counts.layerCounts.set(layerId, nextLayerCount);
      counts.occupied.add(layerId);
    } else {
      counts.layerCounts.delete(layerId);
      counts.occupied.delete(layerId);
    }

    if (stroke.authorUserId && isAuthorVisibleOnLayer(layerId)) {
      if (delta > 0) {
        addLayerPanelAuthor(counts.authors, stroke.authorUserId, stroke.authorName, 1);
        if (stroke.authorName) {
          let names = counts.authorNameCounts.get(stroke.authorUserId);
          if (!names) {
            names = new Map();
            counts.authorNameCounts.set(stroke.authorUserId, names);
          }
          // Re-insert so iteration order reflects most recently added name last.
          const prev = names.get(stroke.authorName) ?? 0;
          names.delete(stroke.authorName);
          names.set(stroke.authorName, prev + 1);
        }
      } else {
        const existing = counts.authors.get(stroke.authorUserId);
        if (existing) {
          existing.count -= 1;
          const names = counts.authorNameCounts.get(stroke.authorUserId);
          if (names && stroke.authorName) {
            const nextNameCount = (names.get(stroke.authorName) ?? 0) - 1;
            if (nextNameCount > 0) names.set(stroke.authorName, nextNameCount);
            else names.delete(stroke.authorName);
          }
          if (existing.count <= 0) {
            counts.authors.delete(stroke.authorUserId);
            counts.authorNameCounts.delete(stroke.authorUserId);
          } else if (names) {
            let latestName: string | undefined;
            for (const key of names.keys()) latestName = key;
            existing.name = latestName;
          }
        }
      }
    }

    if (!visibleWithoutAi(stroke)) {
      counts.aiCount = Math.max(0, counts.aiCount + delta);
    }
  };

  const lists = strokeLists.map((source, index) => {
    const cached = reusable?.[index];
    if (cached?.source === source) return cached;

    const deltaChain = cached && getStrokeDeltaChain(cached.source, source);
    if (cached && deltaChain) {
      for (let d = 0; d < deltaChain.length; d += 1) {
        const delta = deltaChain[d];
        for (let i = 0; i < delta.removed.length; i += 1) applyStroke(cached, delta.removed[i], -1);
        for (let i = 0; i < delta.inserted.length; i += 1) applyStroke(cached, delta.inserted[i], 1);
      }
      cached.source = source;
      return cached;
    }

    const counts: StrokeListCounts = {
      source,
      occupied: new Set(),
      authors: new Map(),
      aiCount: 0,
      layerCounts: new Map(),
      authorNameCounts: new Map(),
    };
    for (let i = 0; i < source.length; i += 1) {
      applyStroke(counts, source[i], 1);
    }
    return counts;
  });

  return { layers, currentUserId, lists };
}
