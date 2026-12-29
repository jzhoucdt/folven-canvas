import RBush from 'rbush';
import { computePointsBBox } from '../engine/spatialIndex';
import type { TargetSpatialLink } from '../store/spatialLinks';
import type { BBox, CanvasImage, CanvasPageFrame, DocRefCard, MarkdownNote, PdfClipCard } from '../types/ink';
import { objectCorners, type Point } from './geometry';

export type CanvasEntityKind = 'note' | 'image' | 'clip' | 'docRef' | 'pageFrame' | 'targetAnchor';

export type IndexedCanvasEntity =
  | MarkdownNote
  | CanvasImage
  | PdfClipCard
  | DocRefCard
  | CanvasPageFrame
  | TargetSpatialLink;

interface IndexedEntityEntry extends BBox {
  readonly kind: CanvasEntityKind;
  readonly id: string;
  entity: IndexedCanvasEntity;
  order: number;
  generation: number;
}

export interface CanvasEntityCollections {
  readonly notes: readonly MarkdownNote[];
  readonly images: readonly CanvasImage[];
  readonly clips: readonly PdfClipCard[];
  readonly docRefs?: readonly DocRefCard[];
  readonly pageFrames: readonly CanvasPageFrame[];
  readonly targetAnchors?: readonly TargetSpatialLink[];
}

export interface EntityQueryResult {
  readonly notes: MarkdownNote[];
  readonly images: CanvasImage[];
  readonly clips: PdfClipCard[];
  readonly docRefs: DocRefCard[];
  readonly pageFrames: CanvasPageFrame[];
  readonly targetAnchors: TargetSpatialLink[];
}

const emptyDocRefs: readonly DocRefCard[] = [];
const emptyTargetAnchors: readonly TargetSpatialLink[] = [];

function anchorKey({ link, side }: TargetSpatialLink): string {
  return `${side}:${link.id}`;
}

function positionedBounds(object: MarkdownNote | CanvasImage | PdfClipCard | DocRefCard | CanvasPageFrame): BBox {
  const rotation = object.rotation ?? 0;
  const skew = 'skew' in object ? object.skew ?? 0 : 0;
  if (rotation === 0 && skew === 0) {
    const width = 'w' in object ? object.w : object.width;
    const height = 'h' in object ? object.h : object.height;
    const x2 = object.x + width;
    const y2 = object.y + height;
    return {
      minX: Math.min(object.x, x2),
      minY: Math.min(object.y, y2),
      maxX: Math.max(object.x, x2),
      maxY: Math.max(object.y, y2),
    };
  }
  return computePointsBBox(objectCorners(object));
}

function anchorBounds(anchor: TargetSpatialLink): BBox {
  const { bbox } = anchor.localAnchor;
  return {
    minX: Math.min(bbox.minX, bbox.maxX),
    minY: Math.min(bbox.minY, bbox.maxY),
    maxX: Math.max(bbox.minX, bbox.maxX),
    maxY: Math.max(bbox.minY, bbox.maxY),
  };
}

function boundsEqual(a: BBox, b: BBox): boolean {
  return a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;
}

function sortByOrder<T>(entries: IndexedEntityEntry[]): T[] {
  if (entries.length > 1) entries.sort((a, b) => a.order - b.order);
  const result = new Array<T>(entries.length);
  for (let i = 0; i < entries.length; i++) result[i] = entries[i].entity as T;
  return result;
}

/**
 * Unified cross-type RBush spatial index for non-stroke canvas entities
 * (notes, images, clips, docRefs, pageFrames, targetAnchors) with incremental sync.
 */
export class CanvasEntitySpatialIndex {
  private readonly tree = new RBush<IndexedEntityEntry>();
  private readonly byKind: Record<CanvasEntityKind, Map<string, IndexedEntityEntry>> = {
    note: new Map(),
    image: new Map(),
    clip: new Map(),
    docRef: new Map(),
    pageFrame: new Map(),
    targetAnchor: new Map(),
  };
  private readonly sources: Partial<Record<CanvasEntityKind, readonly unknown[]>> = {};
  private readonly anchorsByBoundElementId = new Map<string, Set<IndexedEntityEntry>>();
  private generation = 0;
  private totalCount = 0;

  get size(): number {
    return this.totalCount;
  }

  clear(): void {
    this.tree.clear();
    for (const map of Object.values(this.byKind)) map.clear();
    for (const kind of Object.keys(this.sources) as CanvasEntityKind[]) delete this.sources[kind];
    this.anchorsByBoundElementId.clear();
    this.totalCount = 0;
  }

  sync(collections: CanvasEntityCollections): void {
    const docRefs = collections.docRefs ?? emptyDocRefs;
    const targetAnchors = collections.targetAnchors ?? emptyTargetAnchors;

    if (this.totalCount === 0) {
      const bulk: IndexedEntityEntry[] = [];
      this.collectInitial('note', collections.notes, (item) => item.id, positionedBounds, bulk);
      this.collectInitial('image', collections.images, (item) => item.id, positionedBounds, bulk);
      this.collectInitial('clip', collections.clips, (item) => item.id, positionedBounds, bulk);
      this.collectInitial('docRef', docRefs, (item) => item.id, positionedBounds, bulk);
      this.collectInitial('pageFrame', collections.pageFrames, (item) => item.id, positionedBounds, bulk);
      this.collectInitial('targetAnchor', targetAnchors, anchorKey, anchorBounds, bulk);
      if (bulk.length) {
        this.tree.load(bulk);
        this.totalCount = bulk.length;
      }
      return;
    }

    this.syncKind('note', collections.notes, (item) => item.id, positionedBounds);
    this.syncKind('image', collections.images, (item) => item.id, positionedBounds);
    this.syncKind('clip', collections.clips, (item) => item.id, positionedBounds);
    this.syncKind('docRef', docRefs, (item) => item.id, positionedBounds);
    this.syncKind('pageFrame', collections.pageFrames, (item) => item.id, positionedBounds);
    this.syncKind('targetAnchor', targetAnchors, anchorKey, anchorBounds);
  }

  queryPoint(point: Point): EntityQueryResult {
    return this.queryRegion({ minX: point.x, minY: point.y, maxX: point.x, maxY: point.y });
  }

  queryRegion(bounds: BBox): EntityQueryResult {
    const notes: IndexedEntityEntry[] = [];
    const images: IndexedEntityEntry[] = [];
    const clips: IndexedEntityEntry[] = [];
    const docRefs: IndexedEntityEntry[] = [];
    const pageFrames: IndexedEntityEntry[] = [];
    const targetAnchors: IndexedEntityEntry[] = [];

    if (this.totalCount > 0) {
      const hits = this.tree.search(bounds);
      for (let i = 0; i < hits.length; i++) {
        const entry = hits[i];
        switch (entry.kind) {
          case 'note': notes.push(entry); break;
          case 'image': images.push(entry); break;
          case 'clip': clips.push(entry); break;
          case 'docRef': docRefs.push(entry); break;
          case 'pageFrame': pageFrames.push(entry); break;
          case 'targetAnchor': targetAnchors.push(entry); break;
        }
      }
    }

    return {
      notes: sortByOrder<MarkdownNote>(notes),
      images: sortByOrder<CanvasImage>(images),
      clips: sortByOrder<PdfClipCard>(clips),
      docRefs: sortByOrder<DocRefCard>(docRefs),
      pageFrames: sortByOrder<CanvasPageFrame>(pageFrames),
      targetAnchors: sortByOrder<TargetSpatialLink>(targetAnchors),
    };
  }

  queryAnchorsForSelection(region: BBox, elementIds: readonly string[]): TargetSpatialLink[] {
    if (this.byKind.targetAnchor.size === 0) return [];
    const seen = new Set<IndexedEntityEntry>();
    const candidates: IndexedEntityEntry[] = [];

    const hits = this.tree.search(region);
    for (let i = 0; i < hits.length; i++) {
      const entry = hits[i];
      if (entry.kind === 'targetAnchor' && !seen.has(entry)) {
        seen.add(entry);
        candidates.push(entry);
      }
    }

    for (let i = 0; i < elementIds.length; i++) {
      const bound = this.anchorsByBoundElementId.get(elementIds[i]);
      if (!bound) continue;
      for (const entry of bound) {
        if (!seen.has(entry)) {
          seen.add(entry);
          candidates.push(entry);
        }
      }
    }

    return sortByOrder<TargetSpatialLink>(candidates);
  }

  private collectInitial<T extends IndexedCanvasEntity>(
    kind: CanvasEntityKind,
    items: readonly T[],
    getId: (item: T) => string,
    getBounds: (item: T) => BBox,
    bulk: IndexedEntityEntry[],
  ): void {
    this.sources[kind] = items;
    if (items.length === 0) return;
    const map = this.byKind[kind];
    const gen = ++this.generation;
    for (let i = 0; i < items.length; i++) {
      const entity = items[i];
      const id = getId(entity);
      const bounds = getBounds(entity);
      const existing = map.get(id);
      if (existing) {
        if (kind === 'targetAnchor') this.unindexAnchorBindings(existing);
        existing.minX = bounds.minX;
        existing.minY = bounds.minY;
        existing.maxX = bounds.maxX;
        existing.maxY = bounds.maxY;
        existing.entity = entity;
        existing.order = i;
        existing.generation = gen;
        if (kind === 'targetAnchor') this.indexAnchorBindings(existing);
        continue;
      }
      const entry: IndexedEntityEntry = {
        minX: bounds.minX,
        minY: bounds.minY,
        maxX: bounds.maxX,
        maxY: bounds.maxY,
        kind,
        id,
        entity,
        order: i,
        generation: gen,
      };
      map.set(id, entry);
      if (kind === 'targetAnchor') this.indexAnchorBindings(entry);
      bulk.push(entry);
    }
  }

  private syncKind<T extends IndexedCanvasEntity>(
    kind: CanvasEntityKind,
    items: readonly T[],
    getId: (item: T) => string,
    getBounds: (item: T) => BBox,
  ): void {
    if (this.sources[kind] === items) return;
    this.sources[kind] = items;
    const map = this.byKind[kind];

    if (items.length === 0) {
      if (map.size === 0) return;
      for (const entry of map.values()) {
        this.tree.remove(entry);
        if (kind === 'targetAnchor') this.unindexAnchorBindings(entry);
        this.totalCount -= 1;
      }
      map.clear();
      return;
    }

    const gen = ++this.generation;
    for (let i = 0; i < items.length; i++) {
      const entity = items[i];
      const id = getId(entity);
      const existing = map.get(id);
      if (existing) {
        existing.generation = gen;
        existing.order = i;
        if (existing.entity === entity) continue;
        if (kind === 'targetAnchor') this.unindexAnchorBindings(existing);
        existing.entity = entity;
        if (kind === 'targetAnchor') this.indexAnchorBindings(existing);
        const nextBounds = getBounds(entity);
        if (!boundsEqual(existing, nextBounds)) {
          this.tree.remove(existing);
          existing.minX = nextBounds.minX;
          existing.minY = nextBounds.minY;
          existing.maxX = nextBounds.maxX;
          existing.maxY = nextBounds.maxY;
          this.tree.insert(existing);
        }
      } else {
        const bounds = getBounds(entity);
        const entry: IndexedEntityEntry = {
          minX: bounds.minX,
          minY: bounds.minY,
          maxX: bounds.maxX,
          maxY: bounds.maxY,
          kind,
          id,
          entity,
          order: i,
          generation: gen,
        };
        map.set(id, entry);
        this.tree.insert(entry);
        if (kind === 'targetAnchor') this.indexAnchorBindings(entry);
        this.totalCount += 1;
      }
    }

    for (const [id, entry] of map) {
      if (entry.generation !== gen) {
        this.tree.remove(entry);
        if (kind === 'targetAnchor') this.unindexAnchorBindings(entry);
        map.delete(id);
        this.totalCount -= 1;
      }
    }
  }

  private indexAnchorBindings(entry: IndexedEntityEntry): void {
    const boundIds = (entry.entity as TargetSpatialLink).localAnchor.elementIds;
    if (!boundIds?.length) return;
    for (let i = 0; i < boundIds.length; i++) {
      const elementId = boundIds[i];
      let set = this.anchorsByBoundElementId.get(elementId);
      if (!set) {
        set = new Set();
        this.anchorsByBoundElementId.set(elementId, set);
      }
      set.add(entry);
    }
  }

  private unindexAnchorBindings(entry: IndexedEntityEntry): void {
    const boundIds = (entry.entity as TargetSpatialLink).localAnchor.elementIds;
    if (!boundIds?.length) return;
    for (let i = 0; i < boundIds.length; i++) {
      const elementId = boundIds[i];
      const set = this.anchorsByBoundElementId.get(elementId);
      if (!set) continue;
      set.delete(entry);
      if (set.size === 0) this.anchorsByBoundElementId.delete(elementId);
    }
  }
}
