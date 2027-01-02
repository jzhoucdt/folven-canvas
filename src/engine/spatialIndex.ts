import RBush from 'rbush';
import type { BBox, SnappedShape, Stroke, StrokePoint } from '../types/ink';
import { COMPACT_BBOX_STRIDE, CompactStrokeStore, getCompactPointsBacking, isCompactStrokePoints, materializeStrokePoints } from './compactStrokeStore';
import { activeRulerSnap, smoothPoints } from './pressure';
import { pointInShapeFill, shapeStrokePaths } from './shapeStroke';
import { getStrokePointBlocks } from './strokePointBlocks';

type Point = Pick<StrokePoint, 'x' | 'y'>;

/**
 * RBush subclass indexing 1-based integer stroke handles directly against a flat Float32Array
 * of [minX, minY, maxX, maxY] tuples. Eliminates per-stroke wrapper object allocations.
 *
 * Note: Handles MUST be 1-based (>= 1) because RBush skips falsy items (`if (item)`).
 */
class HandleRBush extends RBush<number> {
  bboxes: Float32Array;

  constructor(bboxes: Float32Array) {
    super();
    this.bboxes = bboxes;
  }

  override toBBox = (handle: number): BBox => {
    const base = (handle - 1) * COMPACT_BBOX_STRIDE;
    const bboxes = this.bboxes;
    return {
      minX: bboxes[base],
      minY: bboxes[base + 1],
      maxX: bboxes[base + 2],
      maxY: bboxes[base + 3],
    };
  };

  override compareMinX = (a: number, b: number): number =>
    this.bboxes[(a - 1) * COMPACT_BBOX_STRIDE] - this.bboxes[(b - 1) * COMPACT_BBOX_STRIDE];

  override compareMinY = (a: number, b: number): number =>
    this.bboxes[(a - 1) * COMPACT_BBOX_STRIDE + 1] - this.bboxes[(b - 1) * COMPACT_BBOX_STRIDE + 1];
}

function growBBoxes(source: Float32Array, minSlots: number): Float32Array {
  let nextSlots = Math.max(32, source.length / COMPACT_BBOX_STRIDE);
  while (nextSlots < minSlots) nextSlots *= 2;
  const next = new Float32Array(nextSlots * COMPACT_BBOX_STRIDE);
  next.set(source);
  return next;
}

interface EraserSegment extends BBox {
  start: Point;
  end: Point;
}

interface Interval {
  start: number;
  end: number;
}

const EPSILON = 1e-10;

/** Returns the bounds of the sampled centerline with optional canvas-unit padding. */
export function computePointsBBox(points: readonly Point[], padding = 0): BBox {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  const backing = getCompactPointsBacking(points as Stroke['points']);
  let minX = backing ? backing.data[0] : points[0].x;
  let minY = backing ? backing.data[1] : points[0].y;
  let maxX = minX;
  let maxY = minY;
  if (backing) {
    const { data, stride } = backing;
    for (let i = stride; i < data.length; i += stride) {
      minX = Math.min(minX, data[i]);
      minY = Math.min(minY, data[i + 1]);
      maxX = Math.max(maxX, data[i]);
      maxY = Math.max(maxY, data[i + 1]);
    }
  } else {
    for (const { x, y } of points) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  const inset = Number.isFinite(padding) ? Math.max(0, padding) : 0;
  return { minX: minX - inset, minY: minY - inset, maxX: maxX + inset, maxY: maxY + inset };
}

function snappedPaths(shape: SnappedShape): readonly (readonly Point[])[] {
  const { kind, points, center, rx, ry = rx, angle = 0 } = shape;
  if (kind === 'line') return [points];
  if (kind === 'arrow') {
    const [tail, tip, firstWing, secondWing] = points;
    return points.length === 4 ? [[tail, tip], [firstWing, tip, secondWing]] : [points];
  }

  if ((kind === 'circle' || kind === 'ellipse') && center && rx !== undefined && ry !== undefined) {
    const cosAngle = Math.cos(angle);
    const sinAngle = Math.sin(angle);
    const segmentCount = Math.min(256, Math.max(64, Math.ceil(Math.sqrt(Math.max(rx, ry)) * 8)));
    const perimeter = Array.from({ length: segmentCount }, (_, index) => {
      const radians = (index / segmentCount) * 2 * Math.PI;
      const x = Math.cos(radians) * rx;
      const y = Math.sin(radians) * ry;
      return { x: center.x + x * cosAngle - y * sinAngle, y: center.y + x * sinAngle + y * cosAngle };
    });
    return [[...perimeter, perimeter[0]]];
  }

  return [points.length > 1 ? [...points, points[0]] : points];
}

export function strokePaths(stroke: Stroke): readonly (readonly Point[])[] {
  if (stroke.shape) return shapeStrokePaths(stroke.shape);
  if (stroke.snappedShape) return snappedPaths(stroke.snappedShape);
  const ruler = activeRulerSnap(stroke);
  return ruler ? [[ruler.start, ruler.end]] : [isCompactStrokePoints(stroke.points) ? materializeStrokePoints(stroke.points) : stroke.points];
}

function squaredDistanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  const projection = lengthSquared === 0 ? 0 :
    Math.min(1, Math.max(0, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
  return (point.x - start.x - projection * dx) ** 2 + (point.y - start.y - projection * dy) ** 2;
}

/** Indexes stroke bounds for coarse visibility queries and centerlines for precise eraser hits. */
export class StrokeSpatialIndex {
  private bboxes: Float32Array = new Float32Array(32 * COMPACT_BBOX_STRIDE);
  private readonly tree: HandleRBush;
  private readonly idToHandle = new Map<string, number>();
  private strokes: (Stroke | undefined)[] = [];
  private readonly freeHandles: number[] = [];
  private slotCount = 0;
  private activeCount = 0;
  private compactStore: CompactStrokeStore | null = null;
  private readonly boundsFor: (stroke: Stroke) => BBox;
  private readonly usesDefaultBounds: boolean;
  private _maskCount = 0;

  constructor(strokes: readonly Stroke[] | CompactStrokeStore = [], boundsFor?: (stroke: Stroke) => BBox) {
    this.usesDefaultBounds = boundsFor === undefined;
    this.boundsFor = boundsFor ?? ((stroke) => stroke.bbox);
    this.tree = new HandleRBush(this.bboxes);
    if (strokes instanceof CompactStrokeStore) this.loadCompact(strokes);
    else this.load(strokes);
  }

  get maskCount(): number {
    return this._maskCount;
  }

  get size(): number {
    return this.compactStore ? this.compactStore.size : this.activeCount;
  }

  getHandle(id: string): number | undefined {
    return this.compactStore ? this.compactStore.getHandle(id) : this.idToHandle.get(id);
  }

  getId(handle: number): string | undefined {
    if (this.compactStore) return this.compactStore.getId(handle);
    return this.strokes[handle - 1]?.id;
  }

  activeHandles(): readonly number[] {
    if (this.compactStore) return this.compactStore.activeHandles();
    const handles: number[] = [];
    for (let slot = 0; slot < this.slotCount; slot++) {
      if (this.strokes[slot] !== undefined) handles.push(slot + 1);
    }
    return handles;
  }

  loadCompact(store: CompactStrokeStore): void {
    this.tree.clear();
    this.idToHandle.clear();
    this.strokes.length = 0;
    this.freeHandles.length = 0;
    this.slotCount = 0;
    this.activeCount = 0;
    this._maskCount = 0;
    this.compactStore = store;
    const handles = store.activeHandles();
    if (this.usesDefaultBounds) {
      this.bboxes = store.bboxes;
      this.tree.bboxes = store.bboxes;
    } else {
      this.bboxes = new Float32Array(Math.max(32, store.capacity) * COMPACT_BBOX_STRIDE);
      this.tree.bboxes = this.bboxes;
      for (const handle of handles) {
        const stroke = store.materialize(handle);
        if (!stroke) continue;
        const box = this.boundsFor(stroke);
        const base = (handle - 1) * COMPACT_BBOX_STRIDE;
        this.bboxes[base] = box.minX;
        this.bboxes[base + 1] = box.minY;
        this.bboxes[base + 2] = box.maxX;
        this.bboxes[base + 3] = box.maxY;
      }
    }
    for (const handle of handles) {
      if (store.materialize(handle)?.shape?.maskReveal) this._maskCount += 1;
    }
    if (handles.length > 0) this.tree.load(handles.slice());
  }

  /** Adds a stroke or updates the indexed geometry for an existing ID. */
  insert(stroke: Stroke): void {
    if (this.compactStore) {
      const existing = this.compactStore.getHandle(stroke.id);
      if (existing !== undefined) {
        if (this.compactStore.materialize(existing)?.shape?.maskReveal) this._maskCount -= 1;
        this.tree.remove(existing);
      }
      const handle = this.compactStore.append(stroke);
      if (stroke.shape?.maskReveal) this._maskCount += 1;
      if (this.usesDefaultBounds) {
        this.bboxes = this.compactStore.bboxes;
        this.tree.bboxes = this.bboxes;
      } else {
        if (handle * COMPACT_BBOX_STRIDE > this.bboxes.length) {
          this.bboxes = growBBoxes(this.bboxes, handle);
          this.tree.bboxes = this.bboxes;
        }
        const box = this.boundsFor(stroke);
        const base = (handle - 1) * COMPACT_BBOX_STRIDE;
        this.bboxes[base] = box.minX;
        this.bboxes[base + 1] = box.minY;
        this.bboxes[base + 2] = box.maxX;
        this.bboxes[base + 3] = box.maxY;
      }
      this.tree.insert(handle);
      return;
    }

    this.remove(stroke.id);
    const handle = this.allocateHandle();
    const base = (handle - 1) * COMPACT_BBOX_STRIDE;
    const box = this.boundsFor(stroke);
    this.bboxes[base] = box.minX;
    this.bboxes[base + 1] = box.minY;
    this.bboxes[base + 2] = box.maxX;
    this.bboxes[base + 3] = box.maxY;
    this.strokes[handle - 1] = stroke;
    this.idToHandle.set(stroke.id, handle);
    this.activeCount += 1;
    if (stroke.shape?.maskReveal) this._maskCount += 1;
    this.tree.insert(handle);
  }

  /** Bulk-adds strokes, replacing any existing entries with the same IDs. */
  load(strokes: readonly Stroke[]): void {
    this.compactStore = null;
    this.tree.clear();
    this.idToHandle.clear();
    this.strokes.length = 0;
    this.freeHandles.length = 0;
    this.slotCount = 0;
    this.activeCount = 0;
    this._maskCount = 0;
    const deduped = new Map<string, Stroke>();
    for (const stroke of strokes) deduped.set(stroke.id, stroke);
    const count = deduped.size;
    if (count * COMPACT_BBOX_STRIDE > this.bboxes.length) {
      this.bboxes = new Float32Array(Math.max(32, count) * COMPACT_BBOX_STRIDE);
      this.tree.bboxes = this.bboxes;
    }
    const handles = new Array<number>(count);
    let slot = 0;
    for (const [id, stroke] of deduped) {
      const handle = slot + 1;
      const base = slot * COMPACT_BBOX_STRIDE;
      const box = this.boundsFor(stroke);
      this.bboxes[base] = box.minX;
      this.bboxes[base + 1] = box.minY;
      this.bboxes[base + 2] = box.maxX;
      this.bboxes[base + 3] = box.maxY;
      this.strokes[slot] = stroke;
      this.idToHandle.set(id, handle);
      handles[slot] = handle;
      if (stroke.shape?.maskReveal) this._maskCount += 1;
      slot += 1;
    }
    this.slotCount = count;
    this.activeCount = count;
    this.tree.load(handles);
  }

  remove(id: string): void {
    if (this.compactStore) {
      const handle = this.compactStore.getHandle(id);
      if (handle !== undefined) {
        const stroke = this.compactStore.materialize(handle);
        this.tree.remove(handle);
        this.compactStore.remove(handle);
        if (stroke?.shape?.maskReveal) this._maskCount -= 1;
      }
      return;
    }
    const handle = this.idToHandle.get(id);
    if (handle !== undefined) {
      const stroke = this.strokes[handle - 1];
      this.tree.remove(handle);
      this.idToHandle.delete(id);
      this.strokes[handle - 1] = undefined;
      this.freeHandles.push(handle);
      this.activeCount -= 1;
      if (stroke?.shape?.maskReveal) this._maskCount -= 1;
    }
  }

  get(id: string): Stroke | undefined {
    if (this.compactStore) return this.compactStore.getStrokeById(id);
    const handle = this.idToHandle.get(id);
    return handle === undefined ? undefined : this.strokes[handle - 1];
  }

  /** Refreshes an object reference after an edit that leaves indexed geometry and mask state unchanged. */
  replaceStrokeReference(previous: Stroke, next: Stroke): void {
    if (this.compactStore || previous.id !== next.id) return;
    const handle = this.idToHandle.get(previous.id);
    if (handle !== undefined && this.strokes[handle - 1] === previous) this.strokes[handle - 1] = next;
  }

  getBounds(id: string): BBox | undefined {
    const handle = this.getHandle(id);
    if (handle === undefined) return undefined;
    const base = (handle - 1) * COMPACT_BBOX_STRIDE;
    return {
      minX: this.bboxes[base], minY: this.bboxes[base + 1],
      maxX: this.bboxes[base + 2], maxY: this.bboxes[base + 3],
    };
  }

  clear(): void {
    this.tree.clear();
    this.idToHandle.clear();
    this.strokes.length = 0;
    this.freeHandles.length = 0;
    this.slotCount = 0;
    this.activeCount = 0;
    this.compactStore = null;
    this._maskCount = 0;
  }

  queryHandles(bbox: BBox): number[] {
    return this.tree.search(bbox);
  }

  queryViewport(bbox: BBox): Stroke[] {
    const result: Stroke[] = [];
    for (const handle of this.tree.search(bbox)) {
      const stroke = this.compactStore ? this.compactStore.materialize(handle) : this.strokes[handle - 1];
      if (stroke) result.push(stroke);
    }
    return result;
  }

  /** Finds strokes whose centerline intersects a circle in canvas coordinates. */
  hitTestPoint(x: number, y: number, radius: number): Stroke[] {
    if (!Number.isFinite(radius) || radius < 0) return [];

    const point = { x, y };
    const query = computePointsBBox([point], radius);
    return this.queryViewport(query).filter((stroke) => {
      const shape = stroke.shape;
      if (shape && (shape.fillMode !== 'stroke' || shape.maskReveal) && pointInShapeFill(shape, point)) return true;
      const radiusSquared = (radius + (shape?.strokeWidth ?? 0) / 2) ** 2;
      const blocks = !shape && !stroke.snappedShape && !activeRulerSnap(stroke) && getStrokePointBlocks(stroke.points);
      if (blocks) {
        const { points } = stroke;
        return blocks.some(({ start, end, minX, minY, maxX, maxY }) => {
          if (minX > query.maxX || maxX < query.minX || minY > query.maxY || maxY < query.minY) return false;
          let previous = points[start];
          for (let i = start + 1; i < end; i++) {
            const next = points[i];
            if (squaredDistanceToSegment(point, previous, next) <= radiusSquared) return true;
            previous = next;
          }
          return false;
        });
      }
      return strokePaths(stroke).some((path) => path.some((start, index) =>
        squaredDistanceToSegment(point, start, path[index + 1] ?? start) <= radiusSquared,
      ));
    });
  }

  private allocateHandle(): number {
    const recycled = this.freeHandles.pop();
    if (recycled !== undefined) return recycled;
    const slot = this.slotCount;
    if ((slot + 1) * COMPACT_BBOX_STRIDE > this.bboxes.length) {
      this.bboxes = growBBoxes(this.bboxes, slot + 1);
      this.tree.bboxes = this.bboxes;
    }
    this.slotCount = slot + 1;
    return slot + 1;
  }
}

function circleInterval(start: Point, end: Point, center: Point, radius: number): Interval | null {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const x = start.x - center.x;
  const y = start.y - center.y;
  const lengthSquared = dx * dx + dy * dy;
  const radiusSquared = radius * radius;
  if (lengthSquared === 0) {
    return x * x + y * y <= radiusSquared ? { start: 0, end: 1 } : null;
  }

  const projection = -(x * dx + y * dy) / lengthSquared;
  const distanceSquared = (x * dy - y * dx) ** 2 / lengthSquared;
  if (distanceSquared > radiusSquared) return null;

  const halfSpan = Math.sqrt((radiusSquared - distanceSquared) / lengthSquared);
  return { start: Math.max(0, projection - halfSpan), end: Math.min(1, projection + halfSpan) };
}

function coordinateInterval(value: number, delta: number, min: number, max: number): Interval | null {
  if (delta === 0) return value >= min && value <= max ? { start: 0, end: 1 } : null;
  const first = (min - value) / delta;
  const second = (max - value) / delta;
  return { start: Math.max(0, Math.min(first, second)), end: Math.min(1, Math.max(first, second)) };
}

/** Finds intersections with the swept circle by clipping against its rectangle and end caps. */
function capsuleIntervals(start: Point, end: Point, eraser: EraserSegment, radius: number): Interval[] {
  const dx = eraser.end.x - eraser.start.x;
  const dy = eraser.end.y - eraser.start.y;
  const length = Math.hypot(dx, dy);
  const firstCap = circleInterval(start, end, eraser.start, radius);
  const intervals = firstCap ? [firstCap] : [];
  if (length === 0) return intervals;

  const secondCap = circleInterval(start, end, eraser.end, radius);
  if (secondCap) intervals.push(secondCap);

  const alongX = dx / length;
  const alongY = dy / length;
  const x = start.x - eraser.start.x;
  const y = start.y - eraser.start.y;
  const travelX = end.x - start.x;
  const travelY = end.y - start.y;
  const along = coordinateInterval(x * alongX + y * alongY, travelX * alongX + travelY * alongY, 0, length);
  const across = coordinateInterval(y * alongX - x * alongY, travelY * alongX - travelX * alongY, -radius, radius);
  if (along && across) {
    intervals.push({ start: Math.max(along.start, across.start), end: Math.min(along.end, across.end) });
  }

  return intervals;
}

function interpolatePoint(start: StrokePoint, end: StrokePoint, fraction: number): StrokePoint {
  if (fraction <= 0) return start;
  if (fraction >= 1) return end;
  return {
    x: start.x + (end.x - start.x) * fraction,
    y: start.y + (end.y - start.y) * fraction,
    pressure: start.pressure + (end.pressure - start.pressure) * fraction,
    tiltX: start.tiltX + (end.tiltX - start.tiltX) * fraction,
    tiltY: start.tiltY + (end.tiltY - start.tiltY) * fraction,
    timestamp: start.timestamp + (end.timestamp - start.timestamp) * fraction,
  };
}

function resampleFragment(points: StrokePoint[], maxStep: number, minimumLength: number): StrokePoint[] {
  if (points.length === 1) return points; // A surviving dot from the original geometry.

  const resampled = [points[0]];
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const end = points[index];
    const distance = Math.hypot(end.x - start.x, end.y - start.y);
    length += distance;
    const steps = Math.ceil(distance / maxStep);
    for (let step = 1; step < steps; step += 1) {
      resampled.push(interpolatePoint(start, end, step / steps));
    }
    resampled.push(end);
  }
  return length > minimumLength ? resampled : [];
}

function toStrokePoints(path: readonly Point[], samples: StrokePoint[]): StrokePoint[] {
  if (samples.length === 0) {
    return path.map((point) => ({ ...point, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 0 }));
  }

  return path.map(({ x, y }, index) => {
    const sampleIndex = (index / Math.max(1, path.length - 1)) * (samples.length - 1);
    const before = Math.floor(sampleIndex);
    const sample = interpolatePoint(samples[before], samples[Math.ceil(sampleIndex)], sampleIndex - before);
    return { ...sample, x, y };
  });
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  const merged: Interval[] = [];
  intervals.sort((a, b) => a.start - b.start);
  for (const interval of intervals) {
    if (interval.end - interval.start <= EPSILON) continue;

    const last = merged.at(-1);
    if (last && interval.start <= last.end + EPSILON) last.end = Math.max(last.end, interval.end);
    else merged.push(interval);
  }
  return merged;
}

const LINEAR_ERASER_SEGMENT_LIMIT = 16;

export interface EraserSegmentIndex {
  readonly points: readonly Point[];
  readonly segments: readonly EraserSegment[];
  readonly tree: RBush<EraserSegment> | null;
}

export function createEraserSegmentIndex(eraserPoints: readonly Point[]): EraserSegmentIndex {
  if (eraserPoints.length === 0) {
    return { points: eraserPoints, segments: [], tree: null };
  }
  const segmentCount = Math.max(1, eraserPoints.length - 1);
  const segments = new Array<EraserSegment>(segmentCount);
  for (let index = 0; index < segmentCount; index += 1) {
    const start = eraserPoints[index];
    const end = eraserPoints[index + 1] ?? start;
    segments[index] = {
      minX: Math.min(start.x, end.x),
      minY: Math.min(start.y, end.y),
      maxX: Math.max(start.x, end.x),
      maxY: Math.max(start.y, end.y),
      start,
      end,
    };
  }
  let tree: RBush<EraserSegment> | null = null;
  if (segmentCount > LINEAR_ERASER_SEGMENT_LIMIT) {
    tree = new RBush<EraserSegment>();
    tree.load(segments);
  }
  return { points: eraserPoints, segments, tree };
}

export function sliceStrokeByEraserBatch(stroke: Stroke, eraser: EraserSegmentIndex, radius: number): Stroke[] {
  if (eraser.segments.length === 0 || !Number.isFinite(radius) || radius < 0) return [stroke];

  if (stroke.shape && (stroke.shape.fillMode !== 'stroke' || stroke.shape.maskReveal) &&
    eraser.points.some((point) => pointInShapeFill(stroke.shape!, point))) return [];
  const sourcePoints = isCompactStrokePoints(stroke.points) ? materializeStrokePoints(stroke.points) : stroke.points;
  const ruler = activeRulerSnap(stroke);
  const paths = stroke.snappedShape || stroke.shape
    ? strokePaths(stroke).map((path) => toStrokePoints(path, sourcePoints))
    : [ruler ? smoothPoints(sourcePoints, stroke.brush.smoothing, ruler) : sourcePoints];
  const fragments: StrokePoint[][] = [];
  const queryBox: BBox = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const radiusSquared = radius * radius;
  const { segments, tree } = eraser;
  let cut = false;

  for (const path of paths) {
    const pathFragments: StrokePoint[][] = [];
    if (path.length === 1) {
      const [point] = path;
      const minX = point.x - radius;
      const minY = point.y - radius;
      const maxX = point.x + radius;
      const maxY = point.y + radius;
      let erased = false;
      if (tree) {
        queryBox.minX = minX;
        queryBox.minY = minY;
        queryBox.maxX = maxX;
        queryBox.maxY = maxY;
        const hits = tree.search(queryBox);
        for (let segmentIndex = 0; segmentIndex < hits.length; segmentIndex += 1) {
          if (squaredDistanceToSegment(point, hits[segmentIndex].start, hits[segmentIndex].end) <= radiusSquared) {
            erased = true;
            break;
          }
        }
      } else {
        for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
          const segment = segments[segmentIndex];
          if (segment.maxX < minX || segment.minX > maxX || segment.maxY < minY || segment.minY > maxY) continue;
          if (squaredDistanceToSegment(point, segment.start, segment.end) <= radiusSquared) {
            erased = true;
            break;
          }
        }
      }
      if (erased) cut = true;
      else pathFragments.push(path);
    }

    let active: StrokePoint[] = [];
    for (let index = 1; index < path.length; index += 1) {
      const start = path[index - 1];
      const end = path[index];
      const minX = Math.min(start.x, end.x) - radius;
      const minY = Math.min(start.y, end.y) - radius;
      const maxX = Math.max(start.x, end.x) + radius;
      const maxY = Math.max(start.y, end.y) + radius;

      const rawIntervals: Interval[] = [];
      if (tree) {
        queryBox.minX = minX;
        queryBox.minY = minY;
        queryBox.maxX = maxX;
        queryBox.maxY = maxY;
        const hits = tree.search(queryBox);
        for (let segmentIndex = 0; segmentIndex < hits.length; segmentIndex += 1) {
          const hitIntervals = capsuleIntervals(start, end, hits[segmentIndex], radius);
          for (let intervalIndex = 0; intervalIndex < hitIntervals.length; intervalIndex += 1) rawIntervals.push(hitIntervals[intervalIndex]);
        }
      } else {
        for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
          const segment = segments[segmentIndex];
          if (segment.maxX < minX || segment.minX > maxX || segment.maxY < minY || segment.minY > maxY) continue;
          const hitIntervals = capsuleIntervals(start, end, segment, radius);
          for (let intervalIndex = 0; intervalIndex < hitIntervals.length; intervalIndex += 1) rawIntervals.push(hitIntervals[intervalIndex]);
        }
      }

      if (rawIntervals.length === 0) {
        if (active.length === 0) active.push(start);
        active.push(end);
        continue;
      }

      const intervals = mergeIntervals(rawIntervals);
      let cursor = 0;
      for (const interval of intervals) {
        if (stroke.shape) return [];
        cut = true;
        if (interval.start > cursor) {
          if (active.length === 0) active.push(interpolatePoint(start, end, cursor));
          active.push(interpolatePoint(start, end, interval.start));
        }
        if (active.length > 0) pathFragments.push(active);
        active = [];
        cursor = interval.end;
      }

      if (cursor < 1) {
        if (active.length === 0) active.push(interpolatePoint(start, end, cursor));
        active.push(end);
      }
    }
    if (active.length > 0) pathFragments.push(active);

    const first = pathFragments[0];
    const last = pathFragments.at(-1);
    if (stroke.snappedShape && first && last && first !== last) {
      const start = path[0];
      const end = path[path.length - 1];
      if (start.x === end.x && start.y === end.y && first[0] === start && last.at(-1) === end) {
        pathFragments.pop();
        pathFragments[0] = toStrokePoints([...last, ...first.slice(1)], stroke.points);
      }
    }
    fragments.push(...pathFragments);
  }

  if (!cut) return [stroke];

  const { snappedShape: _snappedShape, rulerSnap: _rulerSnap, ...original } = stroke;
  const updatedAt = Date.now();
  const maxStep = Math.max(6, radius * 0.5);
  const minimumLength = Math.max(EPSILON, Math.min(stroke.brush.size, radius) * 0.25);
  return fragments.flatMap((fragment) => {
    const points = resampleFragment(fragment, maxStep, minimumLength);
    if (!points.length) return [];
    return [{
      ...original,
      id: globalThis.crypto.randomUUID(),
      points,
      bbox: computePointsBBox(points, stroke.brush.size / 2),
      dirty: true,
      updatedAt,
    }];
  });
}

export function sliceStrokeByEraser(stroke: Stroke, eraserPoints: readonly Point[], radius: number): Stroke[] {
  if (eraserPoints.length === 0 || !Number.isFinite(radius) || radius < 0) return [stroke];
  return sliceStrokeByEraserBatch(stroke, createEraserSegmentIndex(eraserPoints), radius);
}
