import type {
  BBox,
  BrushPreset,
  CanvasTargetId,
  InkEngineVersion,
  InkTranscription,
  LayerId,
  ShapeStrokeData,
  SnappedShape,
  Stroke,
  StrokePoint,
} from '../types/ink';

/** Interleaved point stride: [x, y, pressure, tiltX, tiltY, dtMs]. */
export const COMPACT_POINT_STRIDE = 6;
/** BBox stride: [minX, minY, maxX, maxY]. */
export const COMPACT_BBOX_STRIDE = 4;

/** Maximum exact integer delta representable in IEEE-754 float32 (2^24 ms ≈ 4.66 hours). */
const FLOAT32_MAX_EXACT_INT = 16_777_216;

const FLAG_DIRTY = 1 << 0;
const FLAG_ENGINE_V1 = 1 << 1;
const FLAG_ENGINE_V2 = 1 << 2;
const FLAG_POINTER_SHIFT = 3;
const FLAG_POINTER_MASK = 0b11 << FLAG_POINTER_SHIFT;
const FLAG_VIA_SHIFT = 5;
const FLAG_VIA_MASK = 0b11 << FLAG_VIA_SHIFT;

const POINTER_TO_CODE: Record<NonNullable<Stroke['pointerType']>, number> = {
  pen: 1,
  mouse: 2,
  touch: 3,
};
const CODE_TO_POINTER: readonly (Stroke['pointerType'])[] = [undefined, 'pen', 'mouse', 'touch'];

const VIA_TO_CODE: Record<NonNullable<Stroke['via']>, number> = {
  gui: 1,
  mcp: 2,
  api: 3,
};
const CODE_TO_VIA: readonly (Stroke['via'])[] = [undefined, 'gui', 'mcp', 'api'];

interface CompactStrokeExtras {
  snappedShape?: SnappedShape;
  rulerSnap?: Stroke['rulerSnap'];
  shape?: ShapeStrokeData;
  cluster_id?: string | null;
  transcription?: InkTranscription;
  transcriptionFingerprint?: string;
  batchId?: string;
  authorUserId?: string;
  authorName?: string;
  exactTimestamps?: Float64Array;
}

function brushCanonicalKey(brush: BrushPreset): string {
  return [
    brush.id,
    brush.name,
    brush.kind,
    brush.color,
    brush.size,
    brush.opacity,
    brush.smoothing,
    brush.pressureGamma ?? '',
    brush.engineVersion ?? '',
    brush.engineeringSubMode ?? '',
    brush.eraserMode ?? '',
  ].join('\0');
}

function growFloat32(source: Float32Array, minLength: number): Float32Array {
  let nextLength = Math.max(64, source.length);
  while (nextLength < minLength) nextLength *= 2;
  const next = new Float32Array(nextLength);
  next.set(source);
  return next;
}

function growFloat64(source: Float64Array, minLength: number): Float64Array {
  let nextLength = Math.max(32, source.length);
  while (nextLength < minLength) nextLength *= 2;
  const next = new Float64Array(nextLength);
  next.set(source);
  return next;
}

function growUint32(source: Uint32Array, minLength: number): Uint32Array {
  let nextLength = Math.max(32, source.length);
  while (nextLength < minLength) nextLength *= 2;
  const next = new Uint32Array(nextLength);
  next.set(source);
  return next;
}

function growUint16(source: Uint16Array, minLength: number): Uint16Array {
  let nextLength = Math.max(32, source.length);
  while (nextLength < minLength) nextLength *= 2;
  const next = new Uint16Array(nextLength);
  next.set(source);
  return next;
}

function growUint8(source: Uint8Array, minLength: number): Uint8Array {
  let nextLength = Math.max(32, source.length);
  while (nextLength < minLength) nextLength *= 2;
  const next = new Uint8Array(nextLength);
  next.set(source);
  return next;
}

function needsExactTimestamps(points: readonly StrokePoint[], baseTimestamp: number): boolean {
  if (!Number.isFinite(baseTimestamp)) return true;
  for (let i = 0; i < points.length; i++) {
    const ts = points[i].timestamp;
    if (!Number.isFinite(ts)) return true;
    const dt = ts - baseTimestamp;
    if (Math.abs(dt) > FLOAT32_MAX_EXACT_INT) return true;
    // Check if float32 round-trip loses meaningful sub-millisecond precision (> 0.01ms).
    if (Math.abs(Math.fround(dt) - dt) > 0.01) return true;
  }
  return false;
}

/**
 * Compact Structure of Arrays (SoA) container for committed ink strokes.
 *
 * Uses 1-based integer handles (`handle >= 1`, `slot = handle - 1`) so handles can be
 * stored directly in RBush without conflicting with RBush's falsy `0` check.
 *
 * Memory footprint at 100,000 strokes (~16 points/stroke): ~16-18 MB vs ~228 MB for JS objects.
 */
export class CompactStrokeStore {
  /** Interleaved Float32Array: [x, y, pressure, tiltX, tiltY, dtMs] per point. */
  pointsData: Float32Array;
  private pointUsed = 0;
  private deadPoints = 0;

  /** Per-slot (0-based) typed-array columns. */
  pointOffsets: Uint32Array;
  pointCounts: Uint32Array;
  bboxes: Float32Array;
  brushIds: Uint16Array;
  layerIds: Uint16Array;
  targetIds: Uint16Array;
  baseTimestamps: Float64Array;
  createdAt: Float64Array;
  updatedAt: Float64Array;
  pressureGammas: Float32Array;
  flags: Uint8Array;

  private ids: (string | undefined)[] = [];
  private readonly idToHandle = new Map<string, number>();
  private readonly extras = new Map<number, CompactStrokeExtras>();
  private readonly freeHandles: number[] = [];
  private slotCount = 0;
  private activeCount = 0;
  private activeHandlesCache: number[] | null = null;

  /** Deduplicated palettes (Uint16 IDs). */
  private readonly brushPalette: BrushPreset[] = [];
  private readonly brushKeyToId = new Map<string, number>();
  private readonly layerPalette: LayerId[] = [];
  private readonly layerToId = new Map<LayerId, number>();
  private readonly targetPalette: CanvasTargetId[] = [];
  private readonly targetToId = new Map<CanvasTargetId, number>();

  constructor(initialStrokeCapacity = 64, initialPointCapacity = 1024) {
    const strokeCap = Math.max(16, initialStrokeCapacity);
    const pointCap = Math.max(64, initialPointCapacity);
    this.pointsData = new Float32Array(pointCap * COMPACT_POINT_STRIDE);
    this.pointOffsets = new Uint32Array(strokeCap);
    this.pointCounts = new Uint32Array(strokeCap);
    this.bboxes = new Float32Array(strokeCap * COMPACT_BBOX_STRIDE);
    this.brushIds = new Uint16Array(strokeCap);
    this.layerIds = new Uint16Array(strokeCap);
    this.targetIds = new Uint16Array(strokeCap);
    this.baseTimestamps = new Float64Array(strokeCap);
    this.createdAt = new Float64Array(strokeCap);
    this.updatedAt = new Float64Array(strokeCap);
    this.pressureGammas = new Float32Array(strokeCap);
    this.flags = new Uint8Array(strokeCap);
  }

  static fromStrokes(strokes: readonly Stroke[]): CompactStrokeStore {
    let totalPoints = 0;
    for (let i = 0; i < strokes.length; i++) totalPoints += strokes[i].points.length;
    const store = new CompactStrokeStore(Math.max(16, strokes.length), Math.max(64, totalPoints));
    store.load(strokes);
    return store;
  }

  get size(): number {
    return this.activeCount;
  }

  get capacity(): number {
    return this.slotCount;
  }

  get brushPaletteSize(): number {
    return this.brushPalette.length;
  }

  get layerPaletteSize(): number {
    return this.layerPalette.length;
  }

  get targetPaletteSize(): number {
    return this.targetPalette.length;
  }

  has(handle: number): boolean {
    const slot = handle - 1;
    return slot >= 0 && slot < this.slotCount && this.ids[slot] !== undefined;
  }

  getHandle(id: string): number | undefined {
    return this.idToHandle.get(id);
  }

  getId(handle: number): string | undefined {
    return this.ids[handle - 1];
  }

  getBrush(handle: number): BrushPreset {
    return this.brushPalette[this.brushIds[handle - 1]];
  }

  getLayerId(handle: number): LayerId {
    return this.layerPalette[this.layerIds[handle - 1]];
  }

  getTargetId(handle: number): CanvasTargetId {
    return this.targetPalette[this.targetIds[handle - 1]];
  }

  getPointCount(handle: number): number {
    return this.pointCounts[handle - 1];
  }

  getBaseTimestamp(handle: number): number {
    return this.baseTimestamps[handle - 1];
  }

  getBBox(handle: number, out?: BBox): BBox {
    const base = (handle - 1) * COMPACT_BBOX_STRIDE;
    const minX = this.bboxes[base];
    const minY = this.bboxes[base + 1];
    const maxX = this.bboxes[base + 2];
    const maxY = this.bboxes[base + 3];
    if (out) {
      out.minX = minX;
      out.minY = minY;
      out.maxX = maxX;
      out.maxY = maxY;
      return out;
    }
    return { minX, minY, maxX, maxY };
  }

  /** Zero-allocation iteration over a stroke's points. */
  forEachPoint(
    handle: number,
    fn: (x: number, y: number, pressure: number, tiltX: number, tiltY: number, timestamp: number, index: number) => void,
  ): void {
    const slot = handle - 1;
    const count = this.pointCounts[slot];
    if (count === 0) return;
    const start = this.pointOffsets[slot] * COMPACT_POINT_STRIDE;
    const baseTs = this.baseTimestamps[slot];
    const exactTs = this.extras.get(handle)?.exactTimestamps;
    const data = this.pointsData;
    for (let i = 0; i < count; i++) {
      const o = start + i * COMPACT_POINT_STRIDE;
      fn(
        data[o],
        data[o + 1],
        data[o + 2],
        data[o + 3],
        data[o + 4],
        exactTs ? exactTs[i] : baseTs + data[o + 5],
        i,
      );
    }
  }

  readPoints(handle: number): StrokePoint[] {
    const slot = handle - 1;
    const count = this.pointCounts[slot];
    const points = new Array<StrokePoint>(count);
    if (count === 0) return points;
    const start = this.pointOffsets[slot] * COMPACT_POINT_STRIDE;
    const baseTs = this.baseTimestamps[slot];
    const exactTs = this.extras.get(handle)?.exactTimestamps;
    const data = this.pointsData;
    for (let i = 0; i < count; i++) {
      const o = start + i * COMPACT_POINT_STRIDE;
      points[i] = {
        x: data[o],
        y: data[o + 1],
        pressure: data[o + 2],
        tiltX: data[o + 3],
        tiltY: data[o + 4],
        timestamp: exactTs ? exactTs[i] : baseTs + data[o + 5],
      };
    }
    return points;
  }

  append(stroke: Stroke): number {
    const existing = this.idToHandle.get(stroke.id);
    if (existing !== undefined) {
      this.remove(existing);
    }
    const handle = this.allocateHandle();
    const slot = handle - 1;
    const points = stroke.points;
    const pointCount = points.length;

    const pointOffset = this.pointUsed;
    const requiredFloats = (pointOffset + pointCount) * COMPACT_POINT_STRIDE;
    if (requiredFloats > this.pointsData.length) {
      this.pointsData = growFloat32(this.pointsData, requiredFloats);
    }

    const baseTimestamp = pointCount > 0 ? points[0].timestamp : 0;
    const useExactTs = pointCount > 0 && needsExactTimestamps(points, baseTimestamp);
    let exactTimestamps: Float64Array | undefined;
    if (useExactTs) exactTimestamps = new Float64Array(pointCount);

    const data = this.pointsData;
    for (let i = 0; i < pointCount; i++) {
      const p = points[i];
      const o = (pointOffset + i) * COMPACT_POINT_STRIDE;
      data[o] = p.x;
      data[o + 1] = p.y;
      data[o + 2] = p.pressure;
      data[o + 3] = p.tiltX;
      data[o + 4] = p.tiltY;
      data[o + 5] = useExactTs ? 0 : p.timestamp - baseTimestamp;
      if (exactTimestamps) exactTimestamps[i] = p.timestamp;
    }

    this.pointUsed = pointOffset + pointCount;
    this.pointOffsets[slot] = pointOffset;
    this.pointCounts[slot] = pointCount;

    const bboxBase = slot * COMPACT_BBOX_STRIDE;
    this.bboxes[bboxBase] = stroke.bbox.minX;
    this.bboxes[bboxBase + 1] = stroke.bbox.minY;
    this.bboxes[bboxBase + 2] = stroke.bbox.maxX;
    this.bboxes[bboxBase + 3] = stroke.bbox.maxY;

    this.brushIds[slot] = this.internBrush(stroke.brush);
    this.layerIds[slot] = this.internLayer(stroke.layerId);
    this.targetIds[slot] = this.internTarget(stroke.targetId);
    this.baseTimestamps[slot] = baseTimestamp;
    this.createdAt[slot] = stroke.createdAt;
    this.updatedAt[slot] = stroke.updatedAt;
    this.pressureGammas[slot] = stroke.pressureGamma === undefined ? Number.NaN : stroke.pressureGamma;

    let f = 0;
    if (stroke.dirty) f |= FLAG_DIRTY;
    if (stroke.engineVersion === 1) f |= FLAG_ENGINE_V1;
    else if (stroke.engineVersion === 2) f |= FLAG_ENGINE_V2;
    if (stroke.pointerType) f |= (POINTER_TO_CODE[stroke.pointerType] << FLAG_POINTER_SHIFT);
    if (stroke.via) f |= (VIA_TO_CODE[stroke.via] << FLAG_VIA_SHIFT);
    this.flags[slot] = f;

    this.ids[slot] = stroke.id;
    this.idToHandle.set(stroke.id, handle);

    const hasExtras =
      stroke.snappedShape !== undefined ||
      stroke.rulerSnap !== undefined ||
      stroke.shape !== undefined ||
      stroke.cluster_id != null ||
      stroke.transcription !== undefined ||
      stroke.transcriptionFingerprint !== undefined ||
      stroke.batchId !== undefined ||
      stroke.authorUserId !== undefined ||
      stroke.authorName !== undefined ||
      exactTimestamps !== undefined;

    if (hasExtras) {
      const extra: CompactStrokeExtras = {};
      if (stroke.snappedShape !== undefined) extra.snappedShape = stroke.snappedShape;
      if (stroke.rulerSnap !== undefined) extra.rulerSnap = stroke.rulerSnap;
      if (stroke.shape !== undefined) extra.shape = stroke.shape;
      if (stroke.cluster_id != null) extra.cluster_id = stroke.cluster_id;
      if (stroke.transcription !== undefined) extra.transcription = stroke.transcription;
      if (stroke.transcriptionFingerprint !== undefined) extra.transcriptionFingerprint = stroke.transcriptionFingerprint;
      if (stroke.batchId !== undefined) extra.batchId = stroke.batchId;
      if (stroke.authorUserId !== undefined) extra.authorUserId = stroke.authorUserId;
      if (stroke.authorName !== undefined) extra.authorName = stroke.authorName;
      if (exactTimestamps !== undefined) extra.exactTimestamps = exactTimestamps;
      this.extras.set(handle, extra);
    } else {
      this.extras.delete(handle);
    }

    this.activeCount++;
    this.activeHandlesCache = null;
    return handle;
  }

  load(strokes: readonly Stroke[]): Uint32Array {
    this.clear();
    let totalPoints = 0;
    for (let i = 0; i < strokes.length; i++) totalPoints += strokes[i].points.length;
    if (strokes.length > this.pointOffsets.length) {
      this.ensureStrokeCapacity(strokes.length);
    }
    const neededFloats = totalPoints * COMPACT_POINT_STRIDE;
    if (neededFloats > this.pointsData.length) {
      this.pointsData = new Float32Array(Math.max(64, neededFloats));
    }
    const handles = new Uint32Array(strokes.length);
    for (let i = 0; i < strokes.length; i++) {
      handles[i] = this.append(strokes[i]);
    }
    return handles;
  }

  remove(handle: number): boolean {
    const slot = handle - 1;
    if (slot < 0 || slot >= this.slotCount) return false;
    const id = this.ids[slot];
    if (id === undefined) return false;
    this.ids[slot] = undefined;
    this.idToHandle.delete(id);
    this.extras.delete(handle);
    this.deadPoints += this.pointCounts[slot];
    this.pointCounts[slot] = 0;
    this.freeHandles.push(handle);
    this.activeCount--;
    this.activeHandlesCache = null;

    if (this.deadPoints > 4096 && this.deadPoints * 2 > this.pointUsed) {
      this.compactPoints();
    }
    return true;
  }

  removeById(id: string): boolean {
    const handle = this.idToHandle.get(id);
    return handle === undefined ? false : this.remove(handle);
  }

  clear(): void {
    this.pointUsed = 0;
    this.deadPoints = 0;
    this.slotCount = 0;
    this.activeCount = 0;
    this.ids.length = 0;
    this.idToHandle.clear();
    this.extras.clear();
    this.freeHandles.length = 0;
    this.activeHandlesCache = null;
  }

  /** Reclaims dead point buffer space while preserving all active integer handles. */
  compactPoints(): void {
    if (this.deadPoints === 0) return;
    let livePoints = 0;
    for (let slot = 0; slot < this.slotCount; slot++) {
      if (this.ids[slot] !== undefined) livePoints += this.pointCounts[slot];
    }
    const nextPoints = new Float32Array(Math.max(64, livePoints) * COMPACT_POINT_STRIDE);
    let writePoint = 0;
    for (let slot = 0; slot < this.slotCount; slot++) {
      if (this.ids[slot] === undefined) continue;
      const count = this.pointCounts[slot];
      if (count > 0) {
        const srcStart = this.pointOffsets[slot] * COMPACT_POINT_STRIDE;
        const srcEnd = srcStart + count * COMPACT_POINT_STRIDE;
        nextPoints.set(this.pointsData.subarray(srcStart, srcEnd), writePoint * COMPACT_POINT_STRIDE);
        this.pointOffsets[slot] = writePoint;
        writePoint += count;
      } else {
        this.pointOffsets[slot] = writePoint;
      }
    }
    this.pointsData = nextPoints;
    this.pointUsed = writePoint;
    this.deadPoints = 0;
  }

  /** Materializes a standard plain `Stroke` object suitable for rendering, editing, IndexedDB, and sync. */
  materialize(handle: number): Stroke | undefined {
    const slot = handle - 1;
    const id = this.ids[slot];
    if (id === undefined) return undefined;
    const f = this.flags[slot];
    const engineVersion: InkEngineVersion | undefined =
      (f & FLAG_ENGINE_V2) ? 2 : (f & FLAG_ENGINE_V1) ? 1 : undefined;
    const pointerType = CODE_TO_POINTER[(f & FLAG_POINTER_MASK) >>> FLAG_POINTER_SHIFT];
    const via = CODE_TO_VIA[(f & FLAG_VIA_MASK) >>> FLAG_VIA_SHIFT];
    const gamma = this.pressureGammas[slot];
    const extra = this.extras.get(handle);

    const stroke: Stroke = {
      id,
      targetId: this.targetPalette[this.targetIds[slot]],
      layerId: this.layerPalette[this.layerIds[slot]],
      brush: this.brushPalette[this.brushIds[slot]],
      points: this.readPoints(handle),
      bbox: this.getBBox(handle),
      cluster_id: extra?.cluster_id ?? null,
      dirty: Boolean(f & FLAG_DIRTY),
      createdAt: this.createdAt[slot],
      updatedAt: this.updatedAt[slot],
    };

    if (via !== undefined) stroke.via = via;
    if (engineVersion !== undefined) stroke.engineVersion = engineVersion;
    if (pointerType !== undefined) stroke.pointerType = pointerType;
    if (!Number.isNaN(gamma)) stroke.pressureGamma = gamma;
    if (extra) {
      if (extra.batchId !== undefined) stroke.batchId = extra.batchId;
      if (extra.authorUserId !== undefined) stroke.authorUserId = extra.authorUserId;
      if (extra.authorName !== undefined) stroke.authorName = extra.authorName;
      if (extra.snappedShape !== undefined) stroke.snappedShape = extra.snappedShape;
      if (extra.rulerSnap !== undefined) stroke.rulerSnap = extra.rulerSnap;
      if (extra.shape !== undefined) stroke.shape = extra.shape;
      if (extra.transcription !== undefined) stroke.transcription = extra.transcription;
      if (extra.transcriptionFingerprint !== undefined) stroke.transcriptionFingerprint = extra.transcriptionFingerprint;
    }
    return stroke;
  }

  getStrokeById(id: string): Stroke | undefined {
    const handle = this.idToHandle.get(id);
    return handle === undefined ? undefined : this.materialize(handle);
  }

  activeHandles(): readonly number[] {
    if (this.activeHandlesCache) return this.activeHandlesCache;
    const handles: number[] = [];
    for (let slot = 0; slot < this.slotCount; slot++) {
      if (this.ids[slot] !== undefined) handles.push(slot + 1);
    }
    this.activeHandlesCache = handles;
    return handles;
  }

  toPlainStrokes(): Stroke[] {
    const handles = this.activeHandles();
    const result = new Array<Stroke>(handles.length);
    for (let i = 0; i < handles.length; i++) {
      result[i] = this.materialize(handles[i])!;
    }
    return result;
  }

  /**
   * Returns a lightweight read-only array view over the SoA store that materializes
   * strokes lazily on index access without allocating all `Stroke` objects upfront.
   */
  createArrayAdapter(): readonly Stroke[] {
    const store = this;
    return new Proxy([] as Stroke[], {
      get(_target, prop, receiver) {
        if (prop === 'length') return store.size;
        if (prop === Symbol.iterator) {
          return function* () {
            const handles = store.activeHandles();
            for (let i = 0; i < handles.length; i++) {
              yield store.materialize(handles[i])!;
            }
          };
        }
        if (typeof prop === 'string') {
          const index = Number(prop);
          if (Number.isInteger(index) && index >= 0 && String(index) === prop) {
            const handles = store.activeHandles();
            return index < handles.length ? store.materialize(handles[index]) : undefined;
          }
        }
        return Reflect.get(Array.prototype, prop, receiver);
      },
      has(_target, prop) {
        if (typeof prop === 'string') {
          const index = Number(prop);
          if (Number.isInteger(index) && index >= 0 && String(index) === prop) {
            return index < store.size;
          }
        }
        return prop in Array.prototype;
      },
      ownKeys() {
        const keys: string[] = [];
        for (let i = 0; i < store.size; i++) keys.push(String(i));
        keys.push('length');
        return keys;
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (prop === 'length') {
          return { value: store.size, writable: true, enumerable: false, configurable: false };
        }
        if (typeof prop === 'string') {
          const index = Number(prop);
          if (Number.isInteger(index) && index >= 0 && String(index) === prop && index < store.size) {
            const handle = store.activeHandles()[index];
            return {
              value: store.materialize(handle),
              writable: false,
              enumerable: true,
              configurable: true,
            };
          }
        }
        return undefined;
      },
    });
  }

  estimateBytes(): number {
    let bytes =
      this.pointsData.byteLength +
      this.pointOffsets.byteLength +
      this.pointCounts.byteLength +
      this.bboxes.byteLength +
      this.brushIds.byteLength +
      this.layerIds.byteLength +
      this.targetIds.byteLength +
      this.baseTimestamps.byteLength +
      this.createdAt.byteLength +
      this.updatedAt.byteLength +
      this.pressureGammas.byteLength +
      this.flags.byteLength;
    // Estimate string IDs + Map overhead (~64 bytes per active stroke)
    bytes += this.activeCount * 64;
    for (const extra of this.extras.values()) {
      bytes += 128 + (extra.exactTimestamps?.byteLength ?? 0);
    }
    return bytes;
  }

  private allocateHandle(): number {
    const recycled = this.freeHandles.pop();
    if (recycled !== undefined) return recycled;
    const slot = this.slotCount;
    this.ensureStrokeCapacity(slot + 1);
    this.slotCount = slot + 1;
    return slot + 1;
  }

  private ensureStrokeCapacity(minCapacity: number): void {
    if (minCapacity <= this.pointOffsets.length) return;
    this.pointOffsets = growUint32(this.pointOffsets, minCapacity);
    this.pointCounts = growUint32(this.pointCounts, minCapacity);
    this.bboxes = growFloat32(this.bboxes, minCapacity * COMPACT_BBOX_STRIDE);
    this.brushIds = growUint16(this.brushIds, minCapacity);
    this.layerIds = growUint16(this.layerIds, minCapacity);
    this.targetIds = growUint16(this.targetIds, minCapacity);
    this.baseTimestamps = growFloat64(this.baseTimestamps, minCapacity);
    this.createdAt = growFloat64(this.createdAt, minCapacity);
    this.updatedAt = growFloat64(this.updatedAt, minCapacity);
    this.pressureGammas = growFloat32(this.pressureGammas, minCapacity);
    this.flags = growUint8(this.flags, minCapacity);
  }

  private internBrush(brush: BrushPreset): number {
    const key = brushCanonicalKey(brush);
    const existing = this.brushKeyToId.get(key);
    if (existing !== undefined) return existing;
    const id = this.brushPalette.length;
    if (id > 0xffff) {
      throw new RangeError('BrushPreset palette exceeded Uint16 capacity');
    }
    this.brushPalette.push({ ...brush });
    this.brushKeyToId.set(key, id);
    return id;
  }

  private internLayer(layerId: LayerId): number {
    const existing = this.layerToId.get(layerId);
    if (existing !== undefined) return existing;
    const id = this.layerPalette.length;
    if (id > 0xffff) {
      throw new RangeError('LayerId palette exceeded Uint16 capacity');
    }
    this.layerPalette.push(layerId);
    this.layerToId.set(layerId, id);
    return id;
  }

  private internTarget(targetId: CanvasTargetId): number {
    const existing = this.targetToId.get(targetId);
    if (existing !== undefined) return existing;
    const id = this.targetPalette.length;
    if (id > 0xffff) {
      throw new RangeError('CanvasTargetId palette exceeded Uint16 capacity');
    }
    this.targetPalette.push(targetId);
    this.targetToId.set(targetId, id);
    return id;
  }
}

/** Ensures a stroke is a plain, structured-clone-safe object for IndexedDB or sync serialization. */
export function toPlainStroke(stroke: Stroke): Stroke {
  return {
    ...stroke,
    brush: { ...stroke.brush },
    bbox: { ...stroke.bbox },
    points: Array.isArray(stroke.points) ? stroke.points : Array.from(stroke.points),
  };
}
