import { getChunkStoreEngineForTarget } from '../boardStore/chunkClientBridge';
import { handwrittenStrokeBounds, isHandwritten, isHandwrittenStrokeInBounds } from '../engine/handwrittenMath';
import { StrokeSpatialIndex } from '../engine/spatialIndex';
import { getIncrementalStrokeChanges, type ErasePreviewChange } from '../store/useInkStore';
import { isStrokeMetadataOnlyUpdate } from '../sync/strokeMetadataPatch';
import type { BBox, CanvasTargetId, LayerId, Stroke } from '../types/ink';
import { strokeDisplayBounds } from './geometry';

type Replacements = ReadonlyMap<Stroke, readonly Stroke[]>;

/** Lightweight ReadonlyMap<string, number> backed by committed stroke positions plus sparse erase-fragment overrides. */
class CompactStrokeOrder implements ReadonlyMap<string, number> {
  private readonly committedIndex: StrokeSpatialIndex;
  private committedPositions: Int32Array = new Int32Array(0);
  private readonly fragmentOrder = new Map<string, number>();

  constructor(index: StrokeSpatialIndex) {
    this.committedIndex = index;
  }

  get size(): number {
    return this.committedIndex.size + this.fragmentOrder.size;
  }

  has(id: string): boolean {
    if (this.fragmentOrder.has(id)) return true;
    const handle = this.committedIndex.getHandle(id);
    if (handle === undefined) return false;
    const pos = this.committedPositions[handle - 1];
    return pos !== undefined && pos >= 0;
  }

  get(id: string): number | undefined {
    const fragmentPos = this.fragmentOrder.get(id);
    if (fragmentPos !== undefined) return fragmentPos;
    const handle = this.committedIndex.getHandle(id);
    if (handle === undefined) return undefined;
    const pos = this.committedPositions[handle - 1];
    return pos !== undefined && pos >= 0 ? pos : undefined;
  }

  setCommitted(id: string, position: number): void {
    this.fragmentOrder.delete(id);
    const handle = this.committedIndex.getHandle(id);
    if (handle === undefined) return;
    const slot = handle - 1;
    if (slot >= this.committedPositions.length) {
      let nextLen = Math.max(64, this.committedPositions.length);
      while (nextLen <= slot) nextLen *= 2;
      const next = new Int32Array(nextLen);
      next.fill(-1);
      next.set(this.committedPositions);
      this.committedPositions = next;
    }
    this.committedPositions[slot] = position;
  }

  setFragment(id: string, position: number): void {
    this.fragmentOrder.set(id, position);
  }

  deleteFragment(id: string): void {
    this.fragmentOrder.delete(id);
  }

  clearCommitted(): void {
    this.committedPositions.fill(-1);
  }

  clearAll(): void {
    this.committedPositions.fill(-1);
    this.fragmentOrder.clear();
  }

  forEach(callbackfn: (value: number, key: string, map: ReadonlyMap<string, number>) => void, thisArg?: unknown): void {
    for (const [k, v] of this.entries()) callbackfn.call(thisArg, v, k, this);
  }

  *entries(): MapIterator<[string, number]> {
    for (const handle of this.committedIndex.activeHandles()) {
      const pos = this.committedPositions[handle - 1];
      const id = this.committedIndex.getId(handle);
      if (id !== undefined && pos !== undefined && pos >= 0 && !this.fragmentOrder.has(id)) {
        yield [id, pos];
      }
    }
    yield* this.fragmentOrder.entries();
  }

  *keys(): MapIterator<string> {
    for (const [k] of this.entries()) yield k;
  }

  *values(): MapIterator<number> {
    for (const [, v] of this.entries()) yield v;
  }

  [Symbol.iterator](): MapIterator<[string, number]> {
    return this.entries();
  }
}

/** Keeps the committed ordering while an eraser substitutes individual strokes in the render index. */
export class CanvasStrokeIndex {
  private previewLegacyWithV2 = false;
  readonly index = new StrokeSpatialIndex([], (stroke) => strokeDisplayBounds(stroke, this.previewLegacyWithV2));
  readonly order: ReadonlyMap<string, number>;
  private readonly compactOrder: CompactStrokeOrder;
  private source?: readonly Stroke[];
  private readonly replacements = new Map<Stroke, readonly Stroke[]>();
  private readonly handwrittenBoundsOverrides = new StrokeSpatialIndex([], handwrittenStrokeBounds);
  private readonly handwrittenPositions = new Map<CanvasTargetId, Map<LayerId, number[]>>();
  private tallestHandwrittenStroke: Stroke | undefined;
  maxHandwrittenHeight = 0;

  constructor() {
    this.compactOrder = new CompactStrokeOrder(this.index);
    this.order = this.compactOrder;
  }

  get maskCount(): number {
    return this.index.maskCount;
  }

  setSource(strokes: readonly Stroke[], preview?: Replacements, previewLegacyWithV2 = false, chunkBacked = false): void {
    const previous = this.source;
    const previewChanged = previewLegacyWithV2 !== this.previewLegacyWithV2;
    if (previous === strokes && !previewChanged) return;
    this.previewLegacyWithV2 = previewLegacyWithV2;

    const change = previous && !previewChanged ? getIncrementalStrokeChanges(previous, strokes) : undefined;
    if (previous && !previewChanged && !this.replacements.size && !preview?.size && change?.removed.length &&
      change.removed.length === change.inserted.length && previous.length === strokes.length &&
      change.removed.every((before, i) => {
        const position = this.order.get(before.id);
        const after = change.inserted[i];
        return position !== undefined && previous[position] === before && strokes[position] === after &&
          isStrokeMetadataOnlyUpdate(before, after);
      }) && (change.recorded || previous.every((stroke, i) => stroke.id === strokes[i].id))) {
      change.removed.forEach((before, i) => {
        const after = change.inserted[i];
        this.index.replaceStrokeReference(before, after);
        this.handwrittenBoundsOverrides.replaceStrokeReference(before, after);
        if (this.tallestHandwrittenStroke === before) this.tallestHandwrittenStroke = after;
      });
      this.source = strokes;
      return;
    }

    for (const [original, fragments] of this.replacements) {
      for (const fragment of fragments) {
        this.index.remove(fragment.id);
        this.compactOrder.deleteFragment(fragment.id);
      }
      this.index.insert(original);
    }
    this.replacements.clear();

    if (previewChanged || !change || !change.changed) {
      this.index.load(strokes);
      this.handwrittenBoundsOverrides.clear();
      this.resetHandwrittenHeight();
      for (const stroke of strokes) this.trackHandwrittenBounds(stroke);
    } else {
      const remeasure = change.removed.some((stroke) => stroke === this.tallestHandwrittenStroke);
      for (const stroke of change.removed) {
        this.index.remove(stroke.id);
        this.handwrittenBoundsOverrides.remove(stroke.id);
      }
      for (const stroke of change.inserted) {
        this.index.insert(stroke);
        this.trackHandwrittenBounds(stroke);
      }
      if (remeasure) {
        this.resetHandwrittenHeight();
        for (const stroke of strokes) this.trackHandwrittenBounds(stroke);
      }
    }

    if (previous && change?.recorded && !change.removed.length &&
      previous.length + change.inserted.length === strokes.length &&
      change.inserted.every((stroke, i) => strokes[previous.length + i] === stroke)) {
      change.inserted.forEach((stroke, i) => this.appendOrder(stroke, previous.length + i));
    } else {
      this.compactOrder.clearAll();
      this.handwrittenPositions.clear();
      strokes.forEach((stroke, i) => this.appendOrder(stroke, i));
    }
    this.source = strokes;

    for (const [row, fragments] of preview ?? []) {
      const position = this.order.get(row.id);
      if (position === undefined) continue;
      const original = strokes[position];
      if (chunkBacked ? original?.id !== row.id : original !== row) continue;
      this.index.remove(original.id);
      for (const fragment of fragments) this.index.insert(fragment);
      this.setReplacement(original, position, fragments);
    }
  }

  applyErasePreview(changes: readonly ErasePreviewChange[], chunkBacked = false): { removed: Stroke[]; inserted: Stroke[] } {
    const removed: Stroke[] = [];
    const inserted: Stroke[] = [];
    for (const change of changes) {
      const position = this.order.get(change.original.id);
      // The committed source may have changed while the preview was waiting for its frame.
      if (position === undefined) continue;
      const original = this.source?.[position];
      if (!original || (chunkBacked ? original.id !== change.original.id : original !== change.original)) continue;
      const current = change.current[0] === change.original ? [original] : change.current;
      const previous = this.replacements.get(original);
      if (previous === current || (!previous && current[0] === original)) continue;
      for (const row of change.removed) {
        const stroke: Stroke = row === change.original ? original : row;
        this.index.remove(stroke.id);
        if (stroke !== original) this.compactOrder.deleteFragment(stroke.id);
        removed.push(stroke);
      }
      for (const row of change.inserted) {
        const stroke: Stroke = row === change.original ? original : row;
        this.index.insert(stroke);
        inserted.push(stroke);
      }
      this.setReplacement(original, position, current);
    }
    return { removed, inserted };
  }

  hitTestPoint(targetId: CanvasTargetId, x: number, y: number, radius: number,
    layerIds?: LayerId[]): Stroke[] | Promise<Stroke[]> {
    const chunk = getChunkStoreEngineForTarget(targetId);
    return chunk ? chunk.hitTestPoint(x, y, radius, layerIds) : this.index.hitTestPoint(x, y, radius);
  }

  *visibleStrokes(): IterableIterator<Stroke> {
    for (const stroke of this.source ?? []) {
      const fragments = this.replacements.get(stroke);
      if (fragments) yield* fragments;
      else yield stroke;
    }
  }

  getCommitted(id: string): Stroke | undefined {
    const position = this.order.get(id);
    const stroke = position === undefined ? undefined : this.source?.[position];
    return stroke?.id === id ? stroke : undefined;
  }

  queryHandwritten(bounds: BBox): Stroke[] {
    const result = new Set(this.index.queryViewport(bounds).filter((stroke) => {
      const position = this.order.get(stroke.id);
      return position !== undefined && this.source?.[position] === stroke;
    }));
    for (const stroke of this.replacements.keys()) {
      if (isHandwrittenStrokeInBounds(stroke, bounds)) result.add(stroke);
    }
    for (const stroke of this.handwrittenBoundsOverrides.queryViewport(bounds)) result.add(stroke);
    return [...result];
  }

  *precedingHandwritten(stroke: Stroke, position: number): IterableIterator<Stroke> {
    const positions = this.handwrittenPositions.get(stroke.targetId)?.get(stroke.layerId);
    const source = this.source;
    if (!positions || !source) return;
    let left = 0, right = positions.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (positions[middle] < position) left = middle + 1;
      else right = middle;
    }
    for (let i = left - 1; i >= 0; i--) yield source[positions[i]];
  }

  private appendOrder(stroke: Stroke, position: number): void {
    this.compactOrder.setCommitted(stroke.id, position);
    if (!isHandwritten(stroke)) return;
    let layers = this.handwrittenPositions.get(stroke.targetId);
    if (!layers) {
      layers = new Map();
      this.handwrittenPositions.set(stroke.targetId, layers);
    }
    const positions = layers.get(stroke.layerId);
    if (positions) positions.push(position);
    else layers.set(stroke.layerId, [position]);
  }

  private resetHandwrittenHeight(): void {
    this.maxHandwrittenHeight = 0;
    this.tallestHandwrittenStroke = undefined;
  }

  private trackHandwrittenBounds(stroke: Stroke): void {
    if (!isHandwritten(stroke)) return;
    const bounds = handwrittenStrokeBounds(stroke);
    if (bounds !== stroke.bbox) this.handwrittenBoundsOverrides.insert(stroke);
    const height = bounds.maxY - bounds.minY;
    if (height > this.maxHandwrittenHeight) {
      this.maxHandwrittenHeight = height;
      this.tallestHandwrittenStroke = stroke;
    }
  }

  private setReplacement(original: Stroke, position: number, fragments: readonly Stroke[]): void {
    if (fragments[0] === original) {
      this.replacements.delete(original);
      return;
    }
    this.replacements.set(original, fragments);
    this.compactOrder.setFragment(original.id, position);
    fragments.forEach((fragment, i) => this.compactOrder.setFragment(fragment.id, position + i / fragments.length));
  }
}
