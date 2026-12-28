import { handwrittenStrokeBounds, isHandwritten, isHandwrittenStrokeInBounds } from '../engine/handwrittenMath';
import { StrokeSpatialIndex } from '../engine/spatialIndex';
import { getIncrementalStrokeChanges, type ErasePreviewChange } from '../store/useInkStore';
import type { BBox, CanvasTargetId, LayerId, Stroke } from '../types/ink';
import { strokeDisplayBounds } from './geometry';

type Replacements = ReadonlyMap<Stroke, readonly Stroke[]>;

/** Keeps the committed ordering while an eraser substitutes individual strokes in the render index. */
export class CanvasStrokeIndex {
  private previewLegacyWithV2 = false;
  readonly index = new StrokeSpatialIndex([], (stroke) => strokeDisplayBounds(stroke, this.previewLegacyWithV2));
  readonly order = new Map<string, number>();
  private source?: readonly Stroke[];
  private readonly replacements = new Map<Stroke, readonly Stroke[]>();
  private readonly handwrittenBoundsOverrides = new StrokeSpatialIndex([], handwrittenStrokeBounds);
  private readonly handwrittenPositions = new Map<CanvasTargetId, Map<LayerId, number[]>>();
  private tallestHandwrittenStroke: Stroke | undefined;
  maxHandwrittenHeight = 0;

  setSource(strokes: readonly Stroke[], preview?: Replacements, previewLegacyWithV2 = false): void {
    const previous = this.source;
    const previewChanged = previewLegacyWithV2 !== this.previewLegacyWithV2;
    if (previous === strokes && !previewChanged) return;
    this.previewLegacyWithV2 = previewLegacyWithV2;

    for (const [original, fragments] of this.replacements) {
      for (const fragment of fragments) {
        this.index.remove(fragment.id);
        this.order.delete(fragment.id);
      }
      this.index.insert(original);
    }
    this.replacements.clear();

    const change = previous && getIncrementalStrokeChanges(previous, strokes);
    if (previewChanged || !change || !change.changed) {
      this.index.load(strokes);
      this.handwrittenBoundsOverrides.clear();
      this.resetHandwrittenHeight();
      for (const stroke of strokes) this.trackHandwrittenBounds(stroke);
    } else {
      const remeasure = change.removed.some((stroke) => stroke === this.tallestHandwrittenStroke);
      if (change.removed.length) {
        const removedIds = change.removed.map((stroke) => stroke.id);
        this.index.removeBatch(removedIds);
        this.handwrittenBoundsOverrides.removeBatch(removedIds);
      }
      if (change.inserted.length) {
        this.index.insertBatch(change.inserted);
        for (const stroke of change.inserted) this.trackHandwrittenBounds(stroke);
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
      this.order.clear();
      this.handwrittenPositions.clear();
      strokes.forEach((stroke, i) => this.appendOrder(stroke, i));
    }
    this.source = strokes;

    for (const [original, fragments] of preview ?? []) {
      const position = this.order.get(original.id);
      if (position === undefined || strokes[position] !== original) continue;
      this.index.remove(original.id);
      for (const fragment of fragments) this.index.insert(fragment);
      this.setReplacement(original, position, fragments);
    }
  }

  /** Incrementally attaches a newly loaded spatial chunk without rebuilding the RBush tree. */
  attachChunk(strokes: readonly Stroke[]): void {
    if (!strokes.length) return;
    const baseOrder = this.source?.length ?? this.order.size;
    const toInsert: Stroke[] = [];
    for (let i = 0; i < strokes.length; i++) {
      const stroke = strokes[i];
      if (this.index.get(stroke.id)) continue;
      toInsert.push(stroke);
      this.trackHandwrittenBounds(stroke);
      this.appendOrder(stroke, baseOrder + toInsert.length - 1);
    }
    if (toInsert.length) this.index.insertBatch(toInsert);
  }

  /** Incrementally detaches evicted chunk strokes without rebuilding the RBush tree. */
  detachChunk(strokeIds: Iterable<string>): void {
    const ids: string[] = [];
    let remeasure = false;
    for (const id of strokeIds) {
      const existing = this.index.get(id);
      if (!existing) continue;
      if (existing === this.tallestHandwrittenStroke) remeasure = true;
      ids.push(id);
      this.order.delete(id);
    }
    if (!ids.length) return;
    this.index.removeBatch(ids);
    this.handwrittenBoundsOverrides.removeBatch(ids);
    if (remeasure) {
      this.resetHandwrittenHeight();
      for (const stroke of this.visibleStrokes()) this.trackHandwrittenBounds(stroke);
    }
  }

  applyErasePreview(changes: readonly ErasePreviewChange[]): { removed: Stroke[]; inserted: Stroke[] } {
    const removed: Stroke[] = [];
    const inserted: Stroke[] = [];
    for (const change of changes) {
      const { original, current } = change;
      const position = this.order.get(original.id);
      // The committed source may have changed while the preview was waiting for its frame.
      if (position === undefined || this.source?.[position] !== original) continue;
      const previous = this.replacements.get(original);
      if (previous === current || (!previous && current[0] === original)) continue;
      for (const stroke of change.removed) {
        this.index.remove(stroke.id);
        if (stroke !== original) this.order.delete(stroke.id);
        removed.push(stroke);
      }
      for (const stroke of change.inserted) {
        this.index.insert(stroke);
        inserted.push(stroke);
      }
      this.setReplacement(original, position, current);
    }
    return { removed, inserted };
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
    this.order.set(stroke.id, position);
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
    fragments.forEach((fragment, i) => this.order.set(fragment.id, position + i / fragments.length));
  }
}
