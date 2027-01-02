import type { ClientChunkStoreEngine } from '../boardStore/chunkClientBridge';
import { computePointsBBox, strokePaths } from '../engine/spatialIndex';
import { isClosedShape } from '../engine/shapeStroke';
import type { SpatialAnchorTransform, TargetSpatialLink } from '../store/spatialLinks';
import type { BBox, CanvasImage, CanvasPageFrame, DocRefCard, InkSelection, MarkdownNote, PdfClipCard, Stroke } from '../types/ink';
import type { CanvasEntitySpatialIndex } from './canvasEntitySpatialIndex';
import { applyMatrix, boxCorners, getSelectionBounds, intersectsPolygon, objectCorners,
  polygonBoxIntersectionArea, preparePolygon, type Matrix, type Point } from './geometry';

export function applyModifierSelection(currentIds: readonly string[], hitId: string | undefined, additive: boolean): string[] {
  if (!additive) return hitId ? [hitId] : [];
  if (!hitId) return [...currentIds];
  return currentIds.includes(hitId) ? currentIds.filter((id) => id !== hitId) : [...currentIds, hitId];
}

export function selectedElementIds({ strokes, notes, images, clips, docRefs = [], pageFrames }: InkSelection): string[] {
  return [...strokes, ...notes, ...images, ...clips, ...docRefs, ...pageFrames].map(({ id }) => id);
}

const backdropCoverageThreshold = 0.55;

function hasForeground({ strokes, notes }: Pick<InkSelection, 'strokes' | 'notes'>): boolean {
  return strokes.length > 0 || notes.length > 0;
}

export function isMixedSelection(selection: InkSelection): boolean {
  return hasForeground(selection) && (selection.images.length > 0 || selection.clips.length > 0 ||
    !!selection.docRefs?.length || selection.pageFrames.length > 0);
}

export function foregroundSelectionIds({ strokes, notes }: Pick<InkSelection, 'strokes' | 'notes'>): string[] {
  return [...strokes.map(({ id }) => id), ...notes.map(({ id }) => id)];
}

export const spatialAnchorSelectionId = ({ link, side }: TargetSpatialLink) => `spatial-anchor:${side}:${link.id}`;

export interface AreaSpatialAnchorOptions {
  readonly entityIndex?: CanvasEntitySpatialIndex;
  readonly region?: BBox;
  readonly isRect?: boolean;
}

export function areaSpatialAnchorIds(polygon: Point[], elementIds: readonly string[],
  anchors: readonly TargetSpatialLink[], options?: AreaSpatialAnchorOptions): string[] {
  const elements = new Set(elementIds);
  const prepared = preparePolygon(polygon, options?.region, options?.isRect);
  const candidates = options?.entityIndex
    ? options.entityIndex.queryAnchorsForSelection(prepared.bounds, elementIds)
    : anchors;
  return candidates.filter(({ localAnchor }) => {
    const boundIds = localAnchor.elementIds;
    if (boundIds?.length) {
      if (boundIds.some((id) => elements.has(id))) return true;
      if (elements.size > 0) return false;
    }
    const { bbox } = localAnchor;
    if (!intersectsPolygon(boxCorners(bbox), polygon, true, { prepared, pathBounds: bbox })) return false;
    const area = (bbox.maxX - bbox.minX) * (bbox.maxY - bbox.minY);
    if (!(area > 0 && Number.isFinite(area))) return true;
    return polygonBoxIntersectionArea(polygon, bbox) / area >= backdropCoverageThreshold;
  }).map(spatialAnchorSelectionId);
}

export function getSpatialSelectionBounds(selection: InkSelection, anchors: readonly TargetSpatialLink[]): BBox | null {
  const inkBounds = getSelectionBounds(selection);
  const points = anchors.flatMap(({ localAnchor }) => boxCorners(localAnchor.bbox));
  if (inkBounds) points.push(...boxCorners(inkBounds));
  return points.length ? computePointsBBox(points) : null;
}

export function transformSpatialSelection(anchors: readonly TargetSpatialLink[], matrix: Matrix): SpatialAnchorTransform[] {
  return anchors.map(({ link, side, localAnchor }) => {
    const { bbox, badgeOffset } = localAnchor;
    return {
      linkId: link.id, side,
      bbox: computePointsBBox(boxCorners(bbox).map((point) => applyMatrix(point, matrix))),
      badgeOffset: badgeOffset && {
        dx: matrix.a * badgeOffset.dx + matrix.c * badgeOffset.dy,
        dy: matrix.b * badgeOffset.dx + matrix.d * badgeOffset.dy,
      },
    };
  });
}

type BackgroundCard = CanvasImage | CanvasPageFrame | PdfClipCard | DocRefCard;

export function backgroundCardsInPaintOrder({ images, clips, docRefs = [], pageFrames }: Omit<InkSelection, 'strokes' | 'notes'>): BackgroundCard[] {
  return [...[...pageFrames].sort((a, b) => a.z - b.z), ...images, ...clips, ...docRefs];
}

export interface AreaSelectionOptions {
  readonly getCardLayerRank?: (card: BackgroundCard) => number;
  readonly entityIndex?: CanvasEntitySpatialIndex;
  readonly filterNote?: (note: MarkdownNote) => boolean;
  readonly filterCard?: (card: BackgroundCard) => boolean;
  readonly isRect?: boolean;
  readonly preselectedStrokeIds?: readonly string[];
}

export async function chunkAreaStrokeIds(engine: ClientChunkStoreEngine, polygon: Point[], region: BBox,
  layerIds: string[], visible?: (stroke: Stroke) => boolean): Promise<string[]> {
  const selection = await engine.queryLassoPolygon(polygon, region, layerIds);
  if (!visible) return engine.selectionStrokeIds(selection);
  return (await engine.resolveSelection(selection)).filter(visible).map(({ id }) => id);
}

export function areaSelectionIds(polygon: Point[], region: BBox, candidates: readonly Stroke[],
  objects: Omit<InkSelection, 'strokes'>,
  { getCardLayerRank = () => 0, entityIndex, filterNote, filterCard, isRect, preselectedStrokeIds }: AreaSelectionOptions = {}): string[] {
  const prepared = preparePolygon(polygon, region, isRect);
  const preparedOpts = { prepared };
  const strokeOpts: { prepared: typeof prepared; pathBounds?: BBox } = { prepared };
  const strokeIds = preselectedStrokeIds ?? candidates.filter((stroke) => {
    const { shape } = stroke;
    if (!shape && !stroke.snappedShape && !stroke.rulerSnap) {
      strokeOpts.pathBounds = stroke.bbox;
      return intersectsPolygon(stroke.points, polygon, false, strokeOpts);
    }
    const filled = !!shape && isClosedShape(shape) && (shape.fillMode !== 'stroke' || Boolean(shape.maskReveal));
    return strokePaths(stroke).some((path) => intersectsPolygon(path, polygon, filled, preparedOpts));
  }).map(({ id }) => id);
  const regionObjects = entityIndex ? entityIndex.queryRegion(region) : objects;
  const candidateNotes = filterNote ? regionObjects.notes.filter(filterNote) : regionObjects.notes;
  const notes = candidateNotes.filter((note) => intersectsPolygon(objectCorners(note), polygon, true, preparedOpts));
  const cards = backgroundCardsInPaintOrder(regionObjects);
  const filteredCards = filterCard ? cards.filter(filterCard) : cards;
  const cardOpts: { prepared: typeof prepared; pathBounds?: BBox } = { prepared };
  const polyBounds = prepared.bounds;
  const intersectingCards = filteredCards.flatMap((card) => {
    const corners = objectCorners(card);
    const bounds = computePointsBBox(corners);
    const cardArea = (bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY);
    if (bounds.maxX < region.minX || bounds.minX > region.maxX || bounds.maxY < region.minY || bounds.minY > region.maxY ||
      !(cardArea > 0 && Number.isFinite(cardArea) && ('w' in card ? card.w > 0 && card.h > 0 : card.width > 0 && card.height > 0))) return [];
    cardOpts.pathBounds = bounds;
    if (!intersectsPolygon(corners, polygon, true, cardOpts)) return [];
    const intersectionArea = prepared.isAxisAlignedRect
      ? Math.max(0, Math.min(polyBounds.maxX, bounds.maxX) - Math.max(polyBounds.minX, bounds.minX)) *
        Math.max(0, Math.min(polyBounds.maxY, bounds.maxY) - Math.max(polyBounds.minY, bounds.minY))
      : polygonBoxIntersectionArea(polygon, bounds);
    return [{ card, coverageRatio: intersectionArea / cardArea }];
  });
  const coveredCards = intersectingCards.filter(({ coverageRatio }) => coverageRatio >= backdropCoverageThreshold);
  if (strokeIds.length || notes.length || coveredCards.length) {
    return [...strokeIds, ...notes.map(({ id }) => id), ...coveredCards.map(({ card }) => card.id)];
  }

  let topmost: BackgroundCard | undefined;
  let topRank = -Infinity;
  // Cards paint in collection order within each layer.
  for (const { card } of intersectingCards) {
    const rank = getCardLayerRank(card);
    if (rank >= topRank) {
      topmost = card;
      topRank = rank;
    }
  }
  return topmost ? [topmost.id] : [];
}
