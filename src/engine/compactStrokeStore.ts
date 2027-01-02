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

export interface CompactPointsBacking {
  data: Float32Array | Float64Array;
  stride: 4 | 6;
  baseTimestamp: number;
}
declare const compactStrokePointsBrand: unique symbol;
export type CompactStrokePoints = StrokePoint[] & { readonly [compactStrokePointsBrand]: true };

const compactPointBackings = new WeakMap<object, CompactPointsBacking>();
const compactPointTargetBackings = new WeakMap<object, CompactPointsBacking>();
function* compactPointIterator(this: StrokePoint[]): IterableIterator<StrokePoint> {
  const backing = compactPointBackings.get(this);
  if (!backing) return;
  for (let index = 0; index < backing.data.length / backing.stride; index++) yield readCompactPoint(backing, index);
}
const compactPointsHandler: ProxyHandler<StrokePoint[]> = {
  get(target, property, receiver) {
    if (property === 'length') {
      const backing = compactPointBackings.get(receiver);
      return backing ? backing.data.length / backing.stride : 0;
    }
    if (property === Symbol.iterator) return compactPointIterator;
    if (typeof property === 'string') {
      const index = Number(property);
      if (Number.isInteger(index) && index >= 0 && String(index) === property) {
        const backing = compactPointBackings.get(receiver);
        return backing && index < backing.data.length / backing.stride ? readCompactPoint(backing, index) : undefined;
      }
    }
    return Reflect.get(target, property, receiver);
  },
  has(target, property) {
    if (property === 'length') return true;
    if (typeof property === 'string') {
      const index = Number(property);
      const backing = compactPointTargetBackings.get(target);
      if (Number.isInteger(index) && index >= 0 && String(index) === property) return !!backing && index < backing.data.length / backing.stride;
    }
    return property in Array.prototype;
  },
  ownKeys(target) {
    const backing = compactPointTargetBackings.get(target);
    const keys = Array.from({ length: backing ? backing.data.length / backing.stride : 0 }, (_, index) => String(index));
    keys.push('length');
    return keys;
  },
  getOwnPropertyDescriptor(_target, property) {
    if (property === 'length') return { value: _target.length, writable: true, enumerable: false, configurable: false };
    if (typeof property === 'string') {
      const index = Number(property);
      const backing = compactPointTargetBackings.get(_target);
      if (Number.isInteger(index) && index >= 0 && String(index) === property && backing && index < backing.data.length / backing.stride) {
        return { value: readCompactPoint(backing, index), writable: false, enumerable: true, configurable: true };
      }
    }
    return undefined;
  },
};

export function readCompactPoint(backing: CompactPointsBacking, index: number): StrokePoint {
  const offset = index * backing.stride;
  const data = backing.data;
  const dtIndex = offset + backing.stride - 1;
  return {
    x: data[offset],
    y: data[offset + 1],
    pressure: data[offset + 2],
    tiltX: backing.stride === 6 ? data[offset + 3] : 0,
    tiltY: backing.stride === 6 ? data[offset + 4] : 0,
    timestamp: backing.baseTimestamp + data[dtIndex],
  };
}

export function isCompactStrokePoints(points: unknown): points is CompactStrokePoints {
  return !!points && typeof points === 'object' && compactPointBackings.has(points);
}

export function getCompactPointsBacking(points: Stroke['points']): CompactPointsBacking | undefined {
  return compactPointBackings.get(points);
}

export function createCompactStrokePoints(backing: CompactPointsBacking): Stroke['points'] {
  if (backing.data.length % backing.stride !== 0) throw new RangeError('Compact point buffer has an invalid length');
  const target: StrokePoint[] = [];
  target.length = backing.data.length / backing.stride;
  const proxy = new Proxy(target, compactPointsHandler);
  compactPointBackings.set(proxy, backing);
  compactPointTargetBackings.set(target, backing);
  return proxy as CompactStrokePoints;
}

export function materializeStrokePoints(points: Stroke['points']): StrokePoint[] {
  if (!isCompactStrokePoints(points)) return points;
  const backing = compactPointBackings.get(points)!;
  const result = new Array<StrokePoint>(backing.data.length / backing.stride);
  for (let index = 0; index < result.length; index++) result[index] = readCompactPoint(backing, index);
  return result;
}

export function compactStrokePoints(points: Stroke['points'], minimumPoints = 4): Stroke['points'] {
  if (isCompactStrokePoints(points) || points.length < minimumPoints || points.length === 0) return points;
  let tilted = false;
  let float32Exact = true;
  const firstTimestamp = points[0].timestamp;
  const plainPrototype = Object.keys(Object.prototype).length === 0 ? Object.prototype : undefined;
  let standardKeys: string[] | undefined;
  for (let index = 0; index < points.length; index++) {
    const point = points[index];
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.pressure) ||
      !Number.isFinite(point.tiltX) || !Number.isFinite(point.tiltY) || !Number.isFinite(point.timestamp)) return points;
    const keys = Object.keys(point);
    const plain = Object.getPrototypeOf(point) === plainPrototype;
    if (!plain || keys.length !== 6 || !standardKeys ||
      keys[0] !== standardKeys[0] || keys[1] !== standardKeys[1] || keys[2] !== standardKeys[2] ||
      keys[3] !== standardKeys[3] || keys[4] !== standardKeys[4] || keys[5] !== standardKeys[5]) {
      // Validate the first ordinary point's key order once per stroke. Atypical
      // points retain the previous check, including enumerable inherited fields.
      for (const key in point) {
        if (key !== 'x' && key !== 'y' && key !== 'pressure' && key !== 'tiltX' && key !== 'tiltY' && key !== 'timestamp') return points;
      }
      if (plain && keys.length === 6) standardKeys = keys;
    }
    if (point.tiltX !== 0 || point.tiltY !== 0) tilted = true;
    if (float32Exact) {
      const dt = point.timestamp - firstTimestamp;
      if (Math.fround(point.x) !== point.x || Math.fround(point.y) !== point.y ||
        Math.fround(point.pressure) !== point.pressure || Math.fround(point.tiltX) !== point.tiltX ||
        Math.fround(point.tiltY) !== point.tiltY || Math.abs(dt) > FLOAT32_MAX_EXACT_INT ||
        Math.fround(dt) !== dt || firstTimestamp + Math.fround(dt) !== point.timestamp) {
        float32Exact = false;
      }
    }
  }
  const stride = tilted ? 6 : 4;
  if (float32Exact) {
    const data = new Float32Array(points.length * stride);
    for (let index = 0; index < points.length; index++) {
      const point = points[index];
      const offset = index * stride;
      data[offset] = point.x;
      data[offset + 1] = point.y;
      data[offset + 2] = point.pressure;
      if (tilted) { data[offset + 3] = point.tiltX; data[offset + 4] = point.tiltY; }
      data[offset + stride - 1] = point.timestamp - firstTimestamp;
    }
    return createCompactStrokePoints({ data, stride, baseTimestamp: firstTimestamp });
  }
  const data = new Float64Array(points.length * stride);
  for (let index = 0; index < points.length; index++) {
    const point = points[index];
    const offset = index * stride;
    data[offset] = point.x;
    data[offset + 1] = point.y;
    data[offset + 2] = point.pressure;
    if (tilted) { data[offset + 3] = point.tiltX; data[offset + 4] = point.tiltY; }
    data[offset + stride - 1] = point.timestamp;
  }
  return createCompactStrokePoints({ data, stride, baseTimestamp: 0 });
}

export function compactPackedStrokePoints(data: Float64Array, offset: number, count: number, minimumPoints = 4): Stroke['points'] {
  if (count === 0) return [];
  if (count < minimumPoints) {
    const points = new Array<StrokePoint>(count);
    for (let index = 0; index < count; index++) {
      const start = offset + index * 6;
      points[index] = { x: data[start], y: data[start + 1], pressure: data[start + 2], tiltX: data[start + 3],
        tiltY: data[start + 4], timestamp: data[start + 5] };
    }
    return points;
  }
  let tilted = false;
  let float32Exact = true;
  const firstTimestamp = data[offset + 5];
  for (let index = 0; index < count; index++) {
    const start = offset + index * 6;
    const x = data[start];
    const y = data[start + 1];
    const pressure = data[start + 2];
    const tiltX = data[start + 3];
    const tiltY = data[start + 4];
    const timestamp = data[start + 5];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(pressure) ||
      !Number.isFinite(tiltX) || !Number.isFinite(tiltY) || !Number.isFinite(timestamp)) {
      const points = new Array<StrokePoint>(count);
      for (let i = 0; i < count; i++) {
        const s = offset + i * 6;
        points[i] = { x: data[s], y: data[s + 1], pressure: data[s + 2], tiltX: data[s + 3], tiltY: data[s + 4], timestamp: data[s + 5] };
      }
      return points;
    }
    if (tiltX !== 0 || tiltY !== 0) tilted = true;
    if (float32Exact) {
      const dt = timestamp - firstTimestamp;
      if (Math.fround(x) !== x || Math.fround(y) !== y || Math.fround(pressure) !== pressure ||
        Math.fround(tiltX) !== tiltX || Math.fround(tiltY) !== tiltY || Math.abs(dt) > FLOAT32_MAX_EXACT_INT ||
        Math.fround(dt) !== dt || firstTimestamp + Math.fround(dt) !== timestamp) {
        float32Exact = false;
      }
    }
  }
  const stride = tilted ? 6 : 4;
  if (float32Exact) {
    const compact = new Float32Array(count * stride);
    for (let index = 0; index < count; index++) {
      const start = offset + index * 6;
      const dst = index * stride;
      compact[dst] = data[start];
      compact[dst + 1] = data[start + 1];
      compact[dst + 2] = data[start + 2];
      if (tilted) { compact[dst + 3] = data[start + 3]; compact[dst + 4] = data[start + 4]; }
      compact[dst + stride - 1] = data[start + 5] - firstTimestamp;
    }
    return createCompactStrokePoints({ data: compact, stride, baseTimestamp: firstTimestamp });
  }
  const compact = new Float64Array(count * stride);
  for (let index = 0; index < count; index++) {
    const start = offset + index * 6;
    const dst = index * stride;
    compact[dst] = data[start];
    compact[dst + 1] = data[start + 1];
    compact[dst + 2] = data[start + 2];
    if (tilted) { compact[dst + 3] = data[start + 3]; compact[dst + 4] = data[start + 4]; }
    compact[dst + stride - 1] = data[start + 5];
  }
  return createCompactStrokePoints({ data: compact, stride, baseTimestamp: 0 });
}

export function compactPointArraysEqual(left: Stroke['points'], right: Stroke['points']): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  const leftBacking = getCompactPointsBacking(left);
  const rightBacking = getCompactPointsBacking(right);
  if (leftBacking && rightBacking && leftBacking.stride === rightBacking.stride && leftBacking.baseTimestamp === rightBacking.baseTimestamp) {
    for (let index = 0; index < leftBacking.data.length; index++) {
      if (leftBacking.data[index] !== rightBacking.data[index]) return false;
    }
    return true;
  }
  return materializedPointsEqual(left, right);
}

function materializedPointsEqual(left: Stroke['points'], right: Stroke['points']): boolean {
  const leftBacking = getCompactPointsBacking(left);
  const rightBacking = getCompactPointsBacking(right);
  for (let index = 0; index < left.length; index++) {
    const leftOffset = index * (leftBacking?.stride ?? 0);
    const rightOffset = index * (rightBacking?.stride ?? 0);
    const leftX = leftBacking ? leftBacking.data[leftOffset] : left[index].x;
    const leftY = leftBacking ? leftBacking.data[leftOffset + 1] : left[index].y;
    const leftPressure = leftBacking ? leftBacking.data[leftOffset + 2] : left[index].pressure;
    const leftTiltX = leftBacking ? (leftBacking.stride === 6 ? leftBacking.data[leftOffset + 3] : 0) : left[index].tiltX;
    const leftTiltY = leftBacking ? (leftBacking.stride === 6 ? leftBacking.data[leftOffset + 4] : 0) : left[index].tiltY;
    const leftTimestamp = leftBacking ? leftBacking.baseTimestamp + leftBacking.data[leftOffset + leftBacking.stride - 1] : left[index].timestamp;
    const rightX = rightBacking ? rightBacking.data[rightOffset] : right[index].x;
    const rightY = rightBacking ? rightBacking.data[rightOffset + 1] : right[index].y;
    const rightPressure = rightBacking ? rightBacking.data[rightOffset + 2] : right[index].pressure;
    const rightTiltX = rightBacking ? (rightBacking.stride === 6 ? rightBacking.data[rightOffset + 3] : 0) : right[index].tiltX;
    const rightTiltY = rightBacking ? (rightBacking.stride === 6 ? rightBacking.data[rightOffset + 4] : 0) : right[index].tiltY;
    const rightTimestamp = rightBacking ? rightBacking.baseTimestamp + rightBacking.data[rightOffset + rightBacking.stride - 1] : right[index].timestamp;
    if (leftX !== rightX || leftY !== rightY || leftPressure !== rightPressure || leftTiltX !== rightTiltX ||
      leftTiltY !== rightTiltY || leftTimestamp !== rightTimestamp) return false;
    if (!leftBacking || !rightBacking) {
      const leftPoint = leftBacking ? readCompactPoint(leftBacking, index) : left[index];
      const rightPoint = rightBacking ? readCompactPoint(rightBacking, index) : right[index];
      if (!samePointFields(leftPoint, rightPoint)) return false;
    }
  }
  return true;
}

function samePointFields(left: StrokePoint, right: StrokePoint): boolean {
  const leftFields = left as unknown as Record<string, unknown>;
  const rightFields = right as unknown as Record<string, unknown>;
  for (const key in leftFields) if (!Object.is(leftFields[key], rightFields[key])) return false;
  for (const key in rightFields) if (!Object.hasOwn(leftFields, key)) return false;
  return true;
}

export function createBrushInterner(): (brush: BrushPreset) => BrushPreset {
  const palette = new Map<string, BrushPreset>();
  return (brush) => {
    const key = brushCanonicalKey(brush);
    let canonical = palette.get(key);
    if (!canonical) { canonical = Object.freeze(brush); palette.set(key, canonical); }
    return canonical;
  };
}

export interface StrokeInterner {
  brush: (brush: BrushPreset) => BrushPreset;
  transcription: (transcription: InkTranscription) => InkTranscription;
}

export function createStrokeInterner(maxTranscriptions = 4096): StrokeInterner {
  const internBrush = createBrushInterner();
  const transcriptions = new Map<string, WeakRef<InkTranscription>[]>();
  return {
    brush: internBrush,
    transcription(value) {
      const key = [value.clusterId, value.updatedAt, value.source, value.strokeCount, value.strokeHash, value.geometryHash,
        value.bbox.minX, value.bbox.minY, value.bbox.maxX, value.bbox.maxY, value.text, value.latex ?? ''].map((part) => `${String(part).length}:${String(part)}`).join('|');
      const bucket = transcriptions.get(key) ?? [];
      for (let index = bucket.length - 1; index >= 0; index--) {
        const existing = bucket[index].deref();
        if (!existing) bucket.splice(index, 1);
        else return existing;
      }
      const canonical = Object.freeze({ ...value, bbox: Object.freeze({ ...value.bbox }) });
      bucket.push(new WeakRef(canonical));
      transcriptions.set(key, bucket);
      if (transcriptions.size > maxTranscriptions) transcriptions.delete(transcriptions.keys().next().value!);
      return canonical;
    },
  };
}

export function compactStroke(stroke: Stroke, interner?: StrokeInterner): Stroke {
  const points = compactStrokePoints(stroke.points);
  const brush = interner?.brush(stroke.brush) ?? stroke.brush;
  const transcription = stroke.transcription ? interner?.transcription(stroke.transcription) ?? stroke.transcription : undefined;
  if (points !== stroke.points) stroke.points = points;
  if (brush !== stroke.brush) stroke.brush = brush;
  if (transcription !== stroke.transcription) stroke.transcription = transcription;
  return stroke;
}

export function estimateStrokeHeapBytes(stroke: Stroke, claim?: (value: object) => boolean): number {
  const include = (value: object) => claim ? claim(value) : true;
  let bytes = include(stroke) ? 192 : 0;
  if (Array.isArray(stroke.points) && include(stroke.points)) {
    const backing = getCompactPointsBacking(stroke.points);
    if (backing) {
      if (include(backing)) bytes += 64 + (include(backing.data) ? backing.data.byteLength : 0);
    } else bytes += 48 + stroke.points.length * 96;
  }
  if (stroke.brush && typeof stroke.brush === 'object' && include(stroke.brush)) bytes += 96;
  if (stroke.bbox && typeof stroke.bbox === 'object' && include(stroke.bbox)) bytes += 64;
  if (stroke.transcription && include(stroke.transcription)) bytes += 128 + stroke.transcription.text.length * 2 + (stroke.transcription.latex?.length ?? 0) * 2 + (include(stroke.transcription.bbox) ? 64 : 0);
  if (stroke.snappedShape && include(stroke.snappedShape)) bytes += 96 + stroke.snappedShape.points.length * 32;
  if (stroke.shape && include(stroke.shape)) bytes += 128;
  if (stroke.rulerSnap && include(stroke.rulerSnap)) bytes += 96;
  return bytes;
}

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
  private readonly strokeInterner = createStrokeInterner();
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
    stroke = compactStroke(stroke, this.strokeInterner);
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

    const compactBacking = getCompactPointsBacking(points);
    const pointValue = (index: number, field: keyof StrokePoint): number => {
      if (!compactBacking) return points[index][field];
      const offset = index * compactBacking.stride;
      if (field === 'x') return compactBacking.data[offset];
      if (field === 'y') return compactBacking.data[offset + 1];
      if (field === 'pressure') return compactBacking.data[offset + 2];
      if (field === 'tiltX') return compactBacking.stride === 6 ? compactBacking.data[offset + 3] : 0;
      if (field === 'tiltY') return compactBacking.stride === 6 ? compactBacking.data[offset + 4] : 0;
      return compactBacking.baseTimestamp + compactBacking.data[offset + compactBacking.stride - 1];
    };
    const baseTimestamp = pointCount > 0 ? pointValue(0, 'timestamp') : 0;
    let useExactTs = false;
    if (pointCount > 0) {
      if (compactBacking) {
        if (compactBacking.data instanceof Float64Array) {
          for (let i = 0; i < pointCount; i++) {
            const dt = pointValue(i, 'timestamp') - baseTimestamp;
            if (!Number.isFinite(dt) || Math.abs(dt) > FLOAT32_MAX_EXACT_INT || Math.abs(Math.fround(dt) - dt) > 0.01) {
              useExactTs = true;
              break;
            }
          }
        }
      } else {
        useExactTs = needsExactTimestamps(points, baseTimestamp);
      }
    }
    let exactTimestamps: Float64Array | undefined;
    if (useExactTs) exactTimestamps = new Float64Array(pointCount);

    const data = this.pointsData;
    for (let i = 0; i < pointCount; i++) {
      const o = (pointOffset + i) * COMPACT_POINT_STRIDE;
      const timestamp = pointValue(i, 'timestamp');
      data[o] = pointValue(i, 'x');
      data[o + 1] = pointValue(i, 'y');
      data[o + 2] = pointValue(i, 'pressure');
      data[o + 3] = pointValue(i, 'tiltX');
      data[o + 4] = pointValue(i, 'tiltY');
      data[o + 5] = useExactTs ? 0 : timestamp - baseTimestamp;
      if (exactTimestamps) exactTimestamps[i] = timestamp;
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
    this.brushPalette.push(this.strokeInterner.brush(brush));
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
    points: materializeStrokePoints(stroke.points),
  };
}
