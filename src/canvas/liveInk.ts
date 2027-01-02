import RBush from 'rbush';
import { decimatePointsForZoom, resolveGeometryVariant, type GeometryVariant } from '../engine/lod';
import {
  activeRulerSnap,
  appendSmoothedPoints,
  applyPressureCurve,
  buildStrokeOutline,
  computeTiltWidthMultiplier,
  isWritingBrush,
  localSmoothingRadius,
  maximumStrokeRadius,
  resolveSimulatePressure,
  rulerSmoothingThreshold,
  smoothPoints,
} from '../engine/pressure';
import { shouldUseInkEngineV2, StrokeModelerV2, V2_BRUSH_PROFILES } from '../engine/v2';
import { buildDynamicsProfile, type DynamicsCheckpoint } from '../engine/v2/dynamicsProfile';
import { buildEllipticalNibOutline } from '../engine/v2/ellipticalNibOutline';
import { predictStrokeEndTail } from '../engine/v2/strokeModeler';
import type { V2OutlineSample } from '../engine/v2/types';
import type { BBox, Stroke, StrokePoint } from '../types/ink';
import { compactPreparedGeometry, prepareStrokeGeometry, type PreparedStrokeGeometry } from '../workers/inkGeometry';
import { getHostMemoryTier } from '../runtime/hostMemoryTier';
import type { CommittedCapsulePixels } from './capsuleRaster';
import { combineBounds } from './dirtyRects';
import { strokeBounds, type Camera } from './geometry';
import { adaptStrokeColorForSurface, drawStroke, tracePencilGrain, traceStroke } from './strokeRenderer';
import { overlayDamage, pixelBounds, worldBounds } from './tileCache';

const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D | null>();

const MIN_INITIAL_BAKE_POINTS = 20;
const BAKE_CHUNK_POINTS = 24;
const OVERLAP_POINTS = 14;
const TILT_WIDTH_TOLERANCE = 0.02;
const PEN_PLACEHOLDER_SAMPLE_COUNT = 6;
const DENSE_CAPSULE_COUNT = 96;
const RETAINED_LIFT_MIN_POINTS = 512;

export function getLowLatency2DContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  if (contexts.has(canvas)) return contexts.get(canvas)!;
  let context: CanvasRenderingContext2D | null = null;
  try {
    context = canvas.getContext('2d');
  } catch {
    context = null;
  }
  contexts.set(canvas, context);
  return context;
}

type OffscreenBuffer = OffscreenCanvas | HTMLCanvasElement;
type OffscreenContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function createOffscreenBuffer(width: number, height: number): { canvas: OffscreenBuffer; ctx: OffscreenContext } | undefined {
  if (width <= 0 || height <= 0) return undefined;
  let canvas: OffscreenBuffer | undefined;
  let ctx: OffscreenContext | null | undefined;
  try {
    canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : undefined;
    ctx = canvas?.getContext('2d') as OffscreenContext | null | undefined;
  } catch {
    canvas = undefined;
    ctx = undefined;
  }
  if (!ctx && typeof document !== 'undefined') {
    const dom = document.createElement('canvas');
    dom.width = width;
    dom.height = height;
    canvas = dom;
    ctx = dom.getContext('2d');
  }
  if (!canvas || !ctx) return undefined;
  return { canvas, ctx };
}

function releaseOffscreenBuffer(canvas: OffscreenBuffer | undefined): void {
  if (!canvas) return;
  if ('close' in canvas && typeof (canvas as { close?: unknown }).close === 'function') {
    (canvas as unknown as { close: () => void }).close();
    return;
  }
  canvas.width = 0;
  canvas.height = 0;
}

interface RealPointCache {
  strokeId: string;
  geometryZoom: number;
  smoothing: number;
  brushKind: Stroke['brush']['kind'];
  pressureGamma: number;
  rulerSnap: Stroke['rulerSnap'];
  snappedShape: Stroke['snappedShape'];
  shape: Stroke['shape'];
  pointCount: number;
  geometry: PreparedStrokeGeometry;
  tiltWidthSum: number;
  pressureCurveSum: number;
  tiltOpacitySum: number;
  allPlaceholderPressure: boolean;
  cumulativeLength: number[];
}

interface PrefixCache {
  strokeId: string;
  width: number;
  height: number;
  screenScale: number;
  offsetX: number;
  offsetY: number;
  opacity: number;
  darkPaper: boolean;
  brushKind: Stroke['brush']['kind'];
  brushColor: string;
  brushSize: number;
  brushOpacity: number;
  brushSmoothing: number;
  translucent: boolean;
  bakedCount: number;
  bakedMeanTiltWidth: number;
  bakedSimulate: boolean;
  canvas: OffscreenBuffer;
  ctx: OffscreenContext;
}

interface FrozenCapsule extends BBox {
  order: number;
  ring: Float64Array;
}

interface V2PrefixCache {
  variant: GeometryVariant;
  pointerType: Stroke['pointerType'];
  pressureGamma: number;
  bakedCapsules: number;
  dynamics?: DynamicsCheckpoint;
  // Keep the endpoint of the last baked capsule and any frozen samples awaiting baking.
  frozenSamples: V2OutlineSample[];
  bounds?: BBox;
  rings: RBush<FrozenCapsule>;
  orderedRings: Float64Array[];
  denseRegion?: { bounds: BBox; path: Path2D };
  width: number;
  height: number;
}

interface LiveFrame {
  stroke: Stroke;
  geometry: PreparedStrokeGeometry;
  bounds: BBox;
  tailBounds: BBox;
  pixels: BBox;
  snappedShape: Stroke['snappedShape'];
  rulerSnap: Stroke['rulerSnap'];
  screenScale: number;
  offsetX: number;
  offsetY: number;
  opacity: number;
  darkPaper: boolean;
  predicted: boolean;
  baked: boolean;
  tailStart: number;
}

export interface LiveV2Overlay {
  bounds: BBox;
  tailBounds: BBox;
  variant: GeometryVariant;
  getGeometry: (bounds: BBox) => PreparedStrokeGeometry;
}

interface V2Frame {
  cache: V2PrefixCache;
  geometry: PreparedStrokeGeometry;
  bounds: BBox;
  tailBounds: BBox;
  bakedBounds?: BBox;
  reuse: boolean;
}

function clear(context: CanvasRenderingContext2D, area: BBox) {
  context.clearRect(area.minX, area.minY, area.maxX - area.minX, area.maxY - area.minY);
}

function expandBoundsWithOutline(bounds: BBox, { outline, outlineFlat, outlineSubpaths, outlineSubpathsFlat }: PreparedStrokeGeometry): BBox {
  if (outlineSubpathsFlat || outlineFlat) {
    for (const ring of outlineSubpathsFlat ?? (outlineFlat ? [outlineFlat] : [])) {
      for (let i = 0; i < ring.length; i += 2) {
        const x = ring[i], y = ring[i + 1];
        bounds.minX = Math.min(bounds.minX, x);
        bounds.maxX = Math.max(bounds.maxX, x);
        bounds.minY = Math.min(bounds.minY, y);
        bounds.maxY = Math.max(bounds.maxY, y);
      }
    }
    return bounds;
  }
  for (const ring of outlineSubpaths ?? (outline ? [outline] : [])) {
    for (const [x, y] of ring) {
      bounds.minX = Math.min(bounds.minX, x);
      bounds.maxX = Math.max(bounds.maxX, x);
      bounds.minY = Math.min(bounds.minY, y);
      bounds.maxY = Math.max(bounds.maxY, y);
    }
  }
  return bounds;
}

function v2DirtyTailBounds(stroke: Stroke): BBox {
  const { points, brush } = stroke;
  const dirtyTailArc = Math.max(brush.size * 5.5 + 16, 40);
  let start = points.length - 1;
  let arc = 0;
  while (start > 0 && arc < dirtyTailArc) {
    arc += Math.hypot(points[start].x - points[start - 1].x, points[start].y - points[start - 1].y);
    start--;
  }
  return strokeBounds({ ...stroke, points: points.slice(start) });
}

function containsBounds(outer: BBox, inner: BBox): boolean {
  return outer.minX <= inner.minX && outer.minY <= inner.minY && outer.maxX >= inner.maxX && outer.maxY >= inner.maxY;
}

function intersectsBounds(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;
}

function clampRect(area: BBox, width: number, height: number): { x: number; y: number; w: number; h: number } | undefined {
  const x = Math.max(0, Math.floor(area.minX));
  const y = Math.max(0, Math.floor(area.minY));
  const right = Math.min(width, Math.ceil(area.maxX));
  const bottom = Math.min(height, Math.ceil(area.maxY));
  const w = right - x;
  const h = bottom - y;
  return w > 0 && h > 0 ? { x, y, w, h } : undefined;
}

function isTranslucentStroke(stroke: Stroke, layerOpacity: number): boolean {
  return stroke.brush.kind === 'highlighter' || stroke.brush.kind === 'pencil' ||
    stroke.brush.opacity < 1 || layerOpacity < 1;
}

function capsuleBounds(rings: readonly number[][][] | undefined): BBox | undefined {
  if (!rings) return undefined;
  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const ring of rings) for (const [x, y] of ring) {
    bounds.minX = Math.min(bounds.minX, x);
    bounds.minY = Math.min(bounds.minY, y);
    bounds.maxX = Math.max(bounds.maxX, x);
    bounds.maxY = Math.max(bounds.maxY, y);
  }
  return Number.isFinite(bounds.minX) ? bounds : undefined;
}

function freezeCapsule(ring: number[][], order: number): FrozenCapsule {
  const flat = new Float64Array(ring.length * 2);
  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (let i = 0; i < ring.length; i++) {
    const [x, y] = ring[i];
    flat[i * 2] = x;
    flat[i * 2 + 1] = y;
    bounds.minX = Math.min(bounds.minX, x);
    bounds.maxX = Math.max(bounds.maxX, x);
    bounds.minY = Math.min(bounds.minY, y);
    bounds.maxY = Math.max(bounds.maxY, y);
  }
  return { ...bounds, ring: flat, order };
}

function canBakeStroke(stroke: Stroke, geometryZoom: number): boolean {
  const { brush } = stroke;
  return !stroke.shape && !stroke.snappedShape && !stroke.rulerSnap &&
    geometryZoom >= .75 && brush.smoothing <= .75 &&
    brush.kind !== 'engineering' && brush.kind !== 'neon';
}

function isTiltSensitive(kind: Stroke['brush']['kind']): boolean {
  return kind === 'fountain' || kind === 'pencil';
}

function resolveSimulateFromCache(cache: RealPointCache, pointerType: Stroke['pointerType']): boolean {
  if (pointerType === 'mouse') return true;
  if (pointerType === 'pen' && cache.pointCount < PEN_PLACEHOLDER_SAMPLE_COUNT) return false;
  return cache.allPlaceholderPressure;
}

function smoothTailWindow(
  realPoints: StrokePoint[],
  realSmoothed: StrokePoint[],
  tail: readonly StrokePoint[],
  tailStart: number,
  smoothing: number,
  adaptive: boolean,
): StrokePoint[] {
  if (!tail.length) return realSmoothed.slice(tailStart);
  if (smoothing <= 0) return realPoints.slice(tailStart).concat(tail);
  const radius = localSmoothingRadius(smoothing, adaptive);
  const firstChanged = Math.max(tailStart, realSmoothed.length - radius);
  const firstSample = firstChanged - radius;
  if (firstSample <= 0) {
    return smoothPoints(realPoints.concat(tail), smoothing, undefined, adaptive).slice(tailStart);
  }
  const suffixRaw = realPoints.slice(firstSample).concat(tail);
  const suffixSmoothed = smoothPoints(suffixRaw, smoothing, undefined, adaptive).slice(radius);
  return realSmoothed.slice(tailStart, firstChanged).concat(suffixSmoothed);
}

/** A committed stroke remains live until its static viewport coverage has been presented. */
export class ChunkLiveInkHandoff {
  private readonly pending = new Map<Stroke, { lsn?: number }>();

  get strokes(): Stroke[] {
    return [...this.pending.keys()];
  }

  retain(stroke: Stroke): (lsn: number | undefined) => void {
    const entry: { lsn?: number } = {};
    this.pending.set(stroke, entry);
    return (lsn) => {
      if (this.pending.get(stroke) !== entry) return;
      if (lsn === undefined) this.pending.delete(stroke);
      else entry.lsn = lsn;
    };
  }

  getCommitLsn(stroke: Stroke): number | undefined {
    return this.pending.get(stroke)?.lsn;
  }

  acknowledge(acknowledges: (stroke: Stroke, lsn: number) => boolean): boolean {
    let changed = false;
    for (const [stroke, { lsn }] of this.pending) {
      if (lsn === undefined || !acknowledges(stroke, lsn)) continue;
      this.pending.delete(stroke);
      changed = true;
    }
    return changed;
  }

  clear(): void {
    this.pending.clear();
  }
}

export class LiveInkLayer {
  private previous?: LiveFrame;
  private realCache?: RealPointCache;
  private prefixCache?: PrefixCache;
  private v2PrefixCache?: V2PrefixCache;
  private scratch?: { canvas: OffscreenBuffer; ctx: OffscreenContext };
  private contact?: {
    id: string;
    count: number;
    first?: StrokePoint;
    last?: StrokePoint;
    bounds: BBox;
  };
  private v2Modeler?: {
    strokeId: string;
    pointCount: number;
    firstPoint?: StrokePoint;
    lastPoint?: StrokePoint;
    brushKind: Stroke['brush']['kind'];
    size: number;
    smoothing: number;
    modeler: StrokeModelerV2;
  };

  getV2BakedCapsuleCount(): number {
    return this.v2PrefixCache?.bakedCapsules ?? 0;
  }

  contactBounds(stroke: Stroke, predicted: readonly StrokePoint[] = []): BBox {
    const { points } = stroke;
    if (stroke.shape || stroke.snappedShape || activeRulerSnap(stroke) || !points.length) return strokeBounds(stroke);
    let contact = this.contact;
    if (!contact || contact.id !== stroke.id || contact.count > points.length ||
      contact.first !== points[0] || contact.last !== points[contact.count - 1]) {
      contact = { id: stroke.id, count: 0, first: points[0],
        bounds: { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity } };
      this.contact = contact;
    }
    const include = (bounds: BBox, { x, y }: StrokePoint) => {
      bounds.minX = Math.min(bounds.minX, x);
      bounds.minY = Math.min(bounds.minY, y);
      bounds.maxX = Math.max(bounds.maxX, x);
      bounds.maxY = Math.max(bounds.maxY, y);
    };
    for (let i = contact.count; i < points.length; i++) include(contact.bounds, points[i]);
    contact.count = points.length;
    contact.last = points.at(-1);
    const bounds = { ...contact.bounds };
    for (const point of predicted) include(bounds, point);
    const first = points[0];
    return strokeBounds({ ...stroke, points: [
      { ...first, x: bounds.minX, y: bounds.minY },
      { ...first, x: bounds.maxX, y: bounds.maxY },
    ] });
  }

  /** Reuse the exact frozen outline for committed rendering, with the last contact geometry updated. */
  finalGeometry(stroke: Stroke, zoom: number): PreparedStrokeGeometry | undefined {
    const active = this.v2Modeler;
    const cache = this.v2PrefixCache;
    const { brush, points } = stroke;
    if (!active || !cache?.bakedCapsules || active.strokeId !== stroke.id ||
      cache.variant !== resolveGeometryVariant(zoom) || cache.pointerType !== stroke.pointerType ||
      cache.pressureGamma !== (stroke.pressureGamma ?? 1) || active.brushKind !== brush.kind ||
      active.smoothing !== brush.smoothing || active.size !== brush.size || active.pointCount > points.length ||
      points[0] !== active.firstPoint || points[active.pointCount - 1] !== active.lastPoint ||
      !shouldUseInkEngineV2(stroke)) return undefined;

    if (brush.kind !== 'fountain' && brush.kind !== 'gel' && brush.kind !== 'ballpoint') return undefined;
    const profile = V2_BRUSH_PROFILES[brush.kind];
    if (active.pointCount < points.length) {
      active.modeler.feedBatch(points.slice(active.pointCount));
      active.pointCount = points.length;
      active.lastPoint = points.at(-1);
    }
    const committed = active.modeler.getCommittedSamples();
    const pending = committed.slice(cache.dynamics?.count ?? 0).concat(predictStrokeEndTail(committed, brush));
    const { samples } = buildDynamicsProfile(pending, brush, profile, cache.pressureGamma,
      { pointerType: stroke.pointerType }, { checkpoint: cache.dynamics, frozenCount: cache.dynamics?.count ?? 0 });
    const suffix = compactPreparedGeometry(buildEllipticalNibOutline(cache.frozenSamples.concat(samples), profile,
      { variant: cache.variant, sampleOffset: cache.bakedCapsules })).outlineSubpathsFlat ?? [];
    return { outlineMode: 'polyline', outlineSubpathsFlat: [...cache.orderedRings, ...suffix] };
  }

  /** Keep a device-aligned copy of the live ink for the static paint at lift. */
  captureFinalPixels(canvas: HTMLCanvasElement, stroke: Stroke, camera: Camera, dpr: number,
    previewLegacyWithV2: boolean, retainFrozenPrefix = false): CommittedCapsulePixels | undefined {
    const before = this.previous;
    const prefix = this.v2PrefixCache;
    if (typeof OffscreenCanvas !== 'function' || !before?.baked || before.stroke.id !== stroke.id ||
      before.geometry.outlineMode !== 'polyline' || prefix?.width !== canvas.width || prefix.height !== canvas.height ||
      before.screenScale !== camera.zoom * dpr || before.offsetX !== camera.x * dpr || before.offsetY !== camera.y * dpr)
      return undefined;
    if (!this.paint(canvas, stroke, [], camera, dpr, before.darkPaper, before.opacity, true,
      previewLegacyWithV2, retainFrozenPrefix)) return undefined;
    const frame = this.previous;
    if (!frame) return undefined;
    const visible = clampRect(frame.pixels, canvas.width, canvas.height);
    const maxPixels = getHostMemoryTier() === 'compact' ? 1_048_576 : 2_097_152;
    if (!visible || visible.w * visible.h > maxPixels) return undefined;
    const { x, y, w, h } = visible;
    try {
      const copy = new OffscreenCanvas(w, h);
      const ctx = copy.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(canvas, x, y, w, h, 0, 0, w, h);
      return { canvas: copy, scale: frame.screenScale, offsetX: frame.offsetX - x, offsetY: frame.offsetY - y, bounds: frame.bounds,
        color: adaptStrokeColorForSurface(stroke.brush.color, frame.darkPaper, stroke.brush.kind),
        alpha: stroke.brush.opacity * frame.opacity };
    } catch {
      return undefined;
    }
  }

  private prepareV2Frame(real: Stroke, zoom: number, canBake: boolean): V2Frame | undefined {
    const { brush, points } = real;
    if (!points.length || !shouldUseInkEngineV2(real) ||
      (brush.kind !== 'fountain' && brush.kind !== 'gel' && brush.kind !== 'ballpoint')) return;
    const profile = V2_BRUSH_PROFILES[brush.kind];
    let active = this.v2Modeler;
    if (!active || active.strokeId !== real.id || active.smoothing !== brush.smoothing ||
      active.size !== brush.size || active.brushKind !== brush.kind || active.pointCount > points.length ||
      (active.pointCount > 0 && (points[0] !== active.firstPoint || points[active.pointCount - 1] !== active.lastPoint))) {
      this.v2PrefixCache = undefined;
      active = {
        strokeId: real.id, pointCount: 0, brushKind: brush.kind, size: brush.size, smoothing: brush.smoothing,
        modeler: new StrokeModelerV2(brush, profile),
      };
      this.v2Modeler = active;
    }
    if (active.pointCount < points.length) active.modeler.feedBatch(points.slice(active.pointCount));
    active.pointCount = points.length;
    active.firstPoint = points[0];
    active.lastPoint = points.at(-1);
    // Both endpoints of each frozen capsule are stable across live frames and lift.
    const frozenCount = active.modeler.getFrozenCount();
    const frozenCapEnd = frozenCount - 1;
    const prefixEligible = canBake && frozenCapEnd >= BAKE_CHUNK_POINTS;
    const variant = resolveGeometryVariant(zoom);
    const pressureGamma = real.pressureGamma ?? 1;
    let cache = this.v2PrefixCache;
    const reuse = cache?.variant === variant && cache.pointerType === real.pointerType &&
      cache.pressureGamma === pressureGamma && (cache.dynamics?.count ?? 0) <= frozenCount &&
      (prefixEligible || cache.bakedCapsules === 0);
    if (!cache || !reuse) {
      cache = { variant, pointerType: real.pointerType, pressureGamma, bakedCapsules: 0, frozenSamples: [],
        rings: new RBush<FrozenCapsule>(), orderedRings: [], width: 0, height: 0 };
      this.v2PrefixCache = cache;
    }
    const committed = active.modeler.getCommittedSamples();
    const continuation = { checkpoint: cache.dynamics, frozenCount };
    const modeledTail = committed.slice(cache.dynamics?.count ?? 0).concat(predictStrokeEndTail(committed, brush));
    const { samples: tailSamples } = buildDynamicsProfile(modeledTail, brush, profile, pressureGamma,
      { pointerType: real.pointerType }, continuation);
    cache.dynamics = continuation.checkpoint;
    if (!prefixEligible) {
      const samples = cache.frozenSamples;
      for (const sample of tailSamples) samples.push(sample);
      const geometry = buildEllipticalNibOutline(samples, profile, { variant });
      samples.length = frozenCount;
      const bounds = expandBoundsWithOutline(this.contactBounds(real), geometry);
      return { cache, geometry, bounds, tailBounds: bounds, reuse };
    }

    const sampleOffset = cache.bakedCapsules;
    const samples = cache.frozenSamples.concat(tailSamples);
    let bakedBounds: BBox | undefined;
    if (!reuse || frozenCapEnd - cache.bakedCapsules >= BAKE_CHUNK_POINTS / 2) {
      const { outlineSubpaths = [] } = buildEllipticalNibOutline(samples, profile, {
        variant, sampleOffset, startCapsuleIndex: cache.bakedCapsules, endCapsuleIndex: frozenCapEnd,
      });
      const additions = outlineSubpaths.map((ring) => {
        const capsule = freezeCapsule(ring, cache.orderedRings.length);
        cache.orderedRings.push(capsule.ring);
        return capsule;
      });
      cache.rings.load(additions);
      for (const capsule of additions) {
        bakedBounds = bakedBounds ? combineBounds(bakedBounds, capsule) : capsule;
        if (cache.denseRegion && intersectsBounds(cache.denseRegion.bounds, capsule)) {
          traceStroke(cache.denseRegion.path, real, { outlineSubpathsFlat: [capsule.ring] });
        }
      }
      if (bakedBounds) cache.bounds = cache.bounds ? combineBounds(cache.bounds, bakedBounds) : bakedBounds;
      cache.bakedCapsules = frozenCapEnd;
    }
    const tailStart = cache.bakedCapsules;
    cache.frozenSamples = samples.slice(tailStart - sampleOffset, frozenCount - sampleOffset);
    const geometry = buildEllipticalNibOutline(samples, profile, { variant, sampleOffset, startCapsuleIndex: tailStart });
    const tailBounds = capsuleBounds(geometry.outlineSubpaths) ?? strokeBounds({ ...real, points: [points[points.length - 1]] });
    const bounds = cache.bounds ? combineBounds(cache.bounds, tailBounds) : tailBounds;
    return { cache, geometry, bounds, tailBounds, bakedBounds, reuse };
  }

  private overlayGeometry(tail: PreparedStrokeGeometry, candidates: FrozenCapsule[]): PreparedStrokeGeometry {
    const rings = candidates.sort((a, b) => a.order - b.order).map(({ ring }) => ring);
    const suffix = compactPreparedGeometry(tail).outlineSubpathsFlat ?? [];
    return { outlineMode: 'polyline', outlineSubpathsFlat: [...rings, ...suffix] };
  }

  prepareV2Overlay(stroke: Stroke, zoom: number): LiveV2Overlay | undefined {
    const frame = this.prepareV2Frame(stroke, zoom, true);
    if (!frame) return;
    return {
      bounds: frame.bounds,
      tailBounds: frame.bakedBounds ? combineBounds(frame.bakedBounds, frame.tailBounds) : frame.tailBounds,
      variant: frame.cache.variant,
      getGeometry: (bounds) => this.overlayGeometry(frame.geometry, frame.cache.rings.search(bounds)),
    };
  }

  private releasePrefix(): void {
    if (!this.prefixCache) return;
    releaseOffscreenBuffer(this.prefixCache.canvas);
    this.prefixCache = undefined;
  }

  private releaseScratch(): void {
    if (!this.scratch) return;
    releaseOffscreenBuffer(this.scratch.canvas);
    this.scratch = undefined;
  }

  private releaseBuffers(): void {
    this.releasePrefix();
    this.releaseScratch();
    this.v2PrefixCache = undefined;
  }

  private ensureScratch(width: number, height: number): { canvas: OffscreenBuffer; ctx: OffscreenContext } | undefined {
    if (this.scratch && this.scratch.canvas.width >= width && this.scratch.canvas.height >= height) {
      return this.scratch;
    }
    const nextWidth = Math.max(width, this.scratch?.canvas.width ?? 0);
    const nextHeight = Math.max(height, this.scratch?.canvas.height ?? 0);
    this.releaseScratch();
    const created = createOffscreenBuffer(nextWidth, nextHeight);
    if (created) this.scratch = created;
    return created;
  }

  private updateRealCache(real: Stroke, geometryZoom: number): RealPointCache {
    const { points, brush } = real;
    const smoothing = brush.smoothing;
    const gamma = real.pressureGamma ?? 1;
    const centerline = brush.kind === 'engineering' || brush.kind === 'neon';
    const adaptive = !centerline && isWritingBrush(brush.kind);
    const existing = this.realCache;
    const reusable = existing &&
      existing.strokeId === real.id &&
      existing.geometryZoom === geometryZoom &&
      existing.smoothing === smoothing &&
      existing.brushKind === brush.kind &&
      existing.pressureGamma === gamma &&
      existing.rulerSnap === real.rulerSnap &&
      existing.snappedShape === real.snappedShape &&
      existing.shape === real.shape &&
      !real.shape &&
      !real.snappedShape &&
      points.length >= existing.pointCount;

    if (reusable) {
      if (points.length > existing.pointCount) {
        if (geometryZoom >= .75 && smoothing > 0 && smoothing <= .75 && existing.geometry.points) {
          existing.geometry.points = appendSmoothedPoints(points, smoothing, existing.geometry.points, adaptive);
        } else if (smoothing === 0 && geometryZoom >= .75) {
          existing.geometry.points = undefined;
        } else {
          const samples = smoothing > 0 && smoothing < rulerSmoothingThreshold
            ? decimatePointsForZoom(points, geometryZoom) : points;
          const smoothed = smoothPoints(samples, smoothing, real.rulerSnap, adaptive);
          existing.geometry.points = samples !== points || smoothing > 0 ? smoothed : undefined;
        }
        const startIndex = existing.pointCount;
        let runningLength = existing.cumulativeLength[startIndex - 1] ?? 0;
        for (let i = startIndex; i < points.length; i++) {
          const point = points[i];
          const tilt = computeTiltWidthMultiplier(brush.kind, point.tiltX, point.tiltY);
          existing.tiltWidthSum += tilt.widthScale;
          existing.tiltOpacitySum += tilt.opacityScale;
          existing.pressureCurveSum += applyPressureCurve(point.pressure, gamma);
          if (point.pressure !== 0 && point.pressure !== 0.5) existing.allPlaceholderPressure = false;
          if (i > 0) {
            const prev = points[i - 1];
            runningLength += Math.hypot(point.x - prev.x, point.y - prev.y);
          }
          existing.cumulativeLength.push(runningLength);
        }
        existing.pointCount = points.length;
      }
      return existing;
    }

    const samples = smoothing > 0 && smoothing < rulerSmoothingThreshold
      ? decimatePointsForZoom(points, geometryZoom) : points;
    const smoothed = smoothPoints(samples, smoothing, real.rulerSnap, adaptive);
    const geometry: PreparedStrokeGeometry = samples !== points || smoothing > 0 ? { points: smoothed } : {};
    let tiltWidthSum = 0;
    let pressureCurveSum = 0;
    let tiltOpacitySum = 0;
    let allPlaceholderPressure = true;
    const cumulativeLength: number[] = [];
    let runningLength = 0;
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      const tilt = computeTiltWidthMultiplier(brush.kind, point.tiltX, point.tiltY);
      tiltWidthSum += tilt.widthScale;
      tiltOpacitySum += tilt.opacityScale;
      pressureCurveSum += applyPressureCurve(point.pressure, gamma);
      if (point.pressure !== 0 && point.pressure !== 0.5) allPlaceholderPressure = false;
      if (i > 0) {
        const prev = points[i - 1];
        runningLength += Math.hypot(point.x - prev.x, point.y - prev.y);
      }
      cumulativeLength.push(runningLength);
    }
    const created: RealPointCache = {
      strokeId: real.id,
      geometryZoom,
      smoothing,
      brushKind: brush.kind,
      pressureGamma: gamma,
      rulerSnap: real.rulerSnap,
      snappedShape: real.snappedShape,
      shape: real.shape,
      pointCount: points.length,
      geometry,
      tiltWidthSum,
      pressureCurveSum,
      tiltOpacitySum,
      allPlaceholderPressure,
      cumulativeLength,
    };
    this.realCache = created;
    return created;
  }

  private bakeChunk(
    prefix: PrefixCache,
    real: Stroke,
    realSmoothed: StrokePoint[],
    fromIndex: number,
    toIndex: number,
    totalLength: number,
    darkPaper: boolean,
    opacity: number,
  ): void {
    const chunkStart = fromIndex === 0 ? 0 : Math.max(0, fromIndex - OVERLAP_POINTS);
    const chunkSmoothed = realSmoothed.slice(chunkStart, toIndex + 1);
    const chunkRaw = real.points.slice(chunkStart, toIndex + 1);
    const outline = buildStrokeOutline(chunkSmoothed, real.brush, real.pressureGamma ?? 1, {
      pointerType: real.pointerType,
      simulatePressure: prefix.bakedSimulate,
      isFinal: false,
      meanTiltWidth: prefix.bakedMeanTiltWidth,
      skipStartTaper: chunkStart > 0,
      skipEndTaper: true,
      totalLengthHint: totalLength,
    });
    const chunkStroke: Stroke = { ...real, points: chunkRaw };
    const chunkGeometry: PreparedStrokeGeometry = {
      points: real.brush.smoothing > 0 ? chunkSmoothed : undefined,
      outline,
    };
    prefix.ctx.save();
    prefix.ctx.setTransform(prefix.screenScale, 0, 0, prefix.screenScale, prefix.offsetX, prefix.offsetY);
    drawStroke(
      prefix.ctx,
      chunkStroke,
      darkPaper,
      false,
      chunkGeometry,
      prefix.translucent ? 1 : opacity,
      false,
      prefix.translucent,
    );
    prefix.ctx.restore();
    prefix.bakedCount = toIndex;
  }

  clear(canvas: HTMLCanvasElement | null) {
    this.releaseBuffers();
    this.realCache = undefined;
    this.v2Modeler = undefined;
    this.contact = undefined;
    this.clearPixels(canvas);
  }

  clearPixels(canvas: HTMLCanvasElement | null) {
    if (!this.previous || !canvas) {
      this.previous = undefined;
      return;
    }
    const context = getLowLatency2DContext(canvas);
    if (context) clear(context, this.previous.pixels);
    canvas.style.mixBlendMode = '';
    this.previous = undefined;
  }

  paint(canvas: HTMLCanvasElement, real: Stroke, predicted: readonly StrokePoint[], camera: Camera, dpr: number,
    darkPaper: boolean, opacity: number, final: boolean, previewLegacyWithV2 = false, retainFrozenPrefix = false): boolean {
    const context = getLowLatency2DContext(canvas);
    if (!context) return false;
    const before = this.previous;
    const transform = { screenScale: camera.zoom * dpr, offsetX: camera.x * dpr, offsetY: camera.y * dpr };
    const geometryZoom = camera.zoom >= .75 ? 1 : camera.zoom;
    const useV2 = shouldUseInkEngineV2(real, previewLegacyWithV2);
    const sameView = !!before && (before.geometry.outlineMode === 'polyline') === useV2 &&
      before.stroke.id === real.id && before.screenScale === transform.screenScale &&
      before.offsetX === transform.offsetX && before.offsetY === transform.offsetY && before.opacity === opacity &&
      before.darkPaper === darkPaper && before.stroke.brush.kind === real.brush.kind &&
      before.stroke.brush.color === real.brush.color && before.stroke.brush.size === real.brush.size &&
      before.stroke.brush.opacity === real.brush.opacity && before.stroke.brush.smoothing === real.brush.smoothing &&
      before.stroke.pointerType === real.pointerType && before.stroke.pressureGamma === real.pressureGamma;

    if (useV2 || final || real.shape || real.snappedShape || !real.points.length) {
      this.releasePrefix();
      this.releaseScratch();
      this.realCache = undefined;
      const tail = final ? [] : predicted;
      // V2 models its own catch-up from confirmed points. Its contact payload
      // may include hardware predictions, but the renderer only needs the end.
      const stroke = tail.length ? { ...real, points: useV2 ? real.points.slice(-1).concat(tail) :
        real.points.concat(resolveSimulatePressure(real.points, real.pointerType)
          ? tail.map((point) => ({ ...point, pressure: real.points.at(-1)!.pressure })) : tail) } : real;
      // Short strokes can cheaply establish committed antialias coverage in one fill.
      // Keep their existing baked pixels when chunk presentation still needs the live layer.
      const keepChunkPrefix = retainFrozenPrefix && this.v2Modeler?.strokeId === real.id &&
        (this.v2PrefixCache?.bakedCapsules ?? 0) > 0;
      const reuseLiveAtLift = !final || keepChunkPrefix || real.points.length >= RETAINED_LIFT_MIN_POINTS;
      const frame = useV2 && reuseLiveAtLift
        ? this.prepareV2Frame(real, geometryZoom, canvas.width > 0 && canvas.height > 0)
        : undefined;
      if (!frame) {
        this.v2Modeler = undefined;
        this.v2PrefixCache = undefined;
      } else if (frame.cache.bakedCapsules > 0) {
        const { cache, bounds, tailBounds, geometry: tailGeometry, bakedBounds, reuse } = frame;
        const pixels = pixelBounds(transform, bounds);
        const reusePixels = reuse && sameView && before.baked && cache.width === canvas.width && cache.height === canvas.height;
        const next: LiveFrame = {
          ...transform, stroke, geometry: tailGeometry, bounds, tailBounds, pixels, darkPaper, opacity,
          predicted: !!tail.length, snappedShape: stroke.snappedShape, rulerSnap: stroke.rulerSnap, baked: true,
          tailStart: cache.bakedCapsules,
        };
        this.previous = next;
        cache.width = canvas.width;
        cache.height = canvas.height;
        if (reusePixels && !bakedBounds && !overlayDamage(before, next)) return true;

        let damage = reusePixels ? pixelBounds(transform, combineBounds(before.tailBounds, tailBounds)) : pixels;
        if (reusePixels && bakedBounds) damage = combineBounds(damage, pixelBounds(transform, bakedBounds));
        if (!reusePixels && before) damage = combineBounds(damage, before.pixels);

        // The live canvas retains baked pixels outside damage. Refill the dirty region
        // with one winding fill so intersecting frozen and active edges share coverage.
        const visible = clampRect(damage, canvas.width, canvas.height);
        if (!visible) return true;
        const { x, y, w, h } = visible;
        let query = worldBounds(transform, { minX: x, minY: y, maxX: x + w, maxY: y + h });
        const dense = cache.denseRegion;
        const candidates = dense && containsBounds(dense.bounds, query) ? [] : cache.rings.search(query);
        const useDensePath = candidates.length > DENSE_CAPSULE_COUNT && typeof Path2D.prototype.addPath === 'function';
        const cachedDensePath = dense && containsBounds(dense.bounds, query);
        if (cachedDensePath || useDensePath) {
          // Rasterize a compact cluster together so repeated local clipping cannot
          // leave a patchwork of subpixel coverage along its intersecting edges.
          const cluster = before ? combineBounds(before.pixels, pixels) : pixels;
          if (cluster.maxX - cluster.minX <= 128 && cluster.maxY - cluster.minY <= 128) {
            damage = cluster;
            query = worldBounds(transform, cluster);
          }
        }
        let path: Path2D | undefined;
        let geometry: PreparedStrokeGeometry = tailGeometry;
        if (dense && containsBounds(dense.bounds, query)) {
          path = new Path2D();
          path.addPath(dense.path);
          traceStroke(path, real, tailGeometry);
        } else {
          if (cachedDensePath || useDensePath) {
            // Keep one native path at the last dense scribble. Expand by a small guard
            // so adjacent dirty rectangles can reuse it without tracing older rings.
            const guard = 16 / transform.screenScale;
            const bounds = {
              minX: query.minX - guard, minY: query.minY - guard,
              maxX: query.maxX + guard, maxY: query.maxY + guard,
            };
            const frozenPath = new Path2D();
            const frozen = cache.rings.search(bounds).sort((a, b) => a.order - b.order).map(({ ring }) => ring);
            traceStroke(frozenPath, real, { outlineSubpathsFlat: frozen });
            cache.denseRegion = { bounds, path: frozenPath };
            path = new Path2D();
            path.addPath(frozenPath);
            traceStroke(path, real, tailGeometry);
          } else {
            geometry = this.overlayGeometry(tailGeometry, candidates);
          }
        }
        context.save();
        context.resetTransform();
        context.beginPath();
        context.rect(damage.minX, damage.minY, damage.maxX - damage.minX, damage.maxY - damage.minY);
        context.clip();
        clear(context, damage);
        context.setTransform(transform.screenScale, 0, 0, transform.screenScale, transform.offsetX, transform.offsetY);
        drawStroke(context, stroke, darkPaper, false, geometry, opacity, false, false, false, false, { path });
        context.restore();
        canvas.style.mixBlendMode = '';
        return true;
      }
      const geometry = frame?.geometry ?? prepareStrokeGeometry(useV2 ? real : stroke, geometryZoom,
        { isFinal: final, previewLegacyWithV2 });
      if (final) this.v2PrefixCache = undefined;
      if (final) this.v2Modeler = undefined;
      const bounds = expandBoundsWithOutline(this.contactBounds(real, tail), geometry);
      const pixels = pixelBounds(transform, bounds);
      const tailBounds = useV2 && real.points.length ? v2DirtyTailBounds(real) : bounds;
      const next: LiveFrame = {
        ...transform, stroke, geometry, bounds, tailBounds, pixels, darkPaper, opacity,
        predicted: !!tail.length, snappedShape: stroke.snappedShape, rulerSnap: stroke.rulerSnap,
        baked: false, tailStart: 0,
      };
      this.previous = next;
      canvas.style.mixBlendMode = stroke.brush.kind === 'highlighter' ? (darkPaper ? 'screen' : 'multiply') : '';
      let damage = pixels;
      if ((!final || useV2) && sameView && !before.baked) {
        const changed = overlayDamage(before, next);
        if (!changed) return true;
        damage = pixelBounds(transform, useV2
          ? combineBounds(changed, combineBounds(before.tailBounds, tailBounds)) : changed);
      } else if (before) damage = combineBounds(before.pixels, pixels);
      context.save();
      context.resetTransform();
      context.beginPath();
      context.rect(damage.minX, damage.minY, damage.maxX - damage.minX, damage.maxY - damage.minY);
      context.clip();
      clear(context, damage);
      context.setTransform(transform.screenScale, 0, 0, transform.screenScale, transform.offsetX, transform.offsetY);
      drawStroke(context, stroke, darkPaper, false, geometry, opacity);
      context.restore();
      return true;
    }

    const realCache = this.updateRealCache(real, geometryZoom);
    const { brush } = real;
    const smoothing = brush.smoothing;
    const centerline = brush.kind === 'engineering' || brush.kind === 'neon';
    const adaptive = !centerline && isWritingBrush(brush.kind);
    const simulate = resolveSimulateFromCache(realCache, real.pointerType);
    const tail = predicted.length && simulate
      ? predicted.map((point) => ({ ...point, pressure: real.points.at(-1)!.pressure })) : predicted;

    const totalRealLength = realCache.cumulativeLength[realCache.pointCount - 1] ?? 0;
    let tailArcLength = 0;
    let tailTiltWidthSum = 0;
    let tailTiltOpacitySum = 0;
    let tailPressureCurveSum = 0;
    const gamma = real.pressureGamma ?? 1;
    for (let i = 0; i < tail.length; i++) {
      const point = tail[i];
      const prev = i === 0 ? real.points[real.points.length - 1] : tail[i - 1];
      tailArcLength += Math.hypot(point.x - prev.x, point.y - prev.y);
      const tilt = computeTiltWidthMultiplier(brush.kind, point.tiltX, point.tiltY);
      tailTiltWidthSum += tilt.widthScale;
      tailTiltOpacitySum += tilt.opacityScale;
      tailPressureCurveSum += applyPressureCurve(point.pressure, gamma);
    }
    const totalCount = real.points.length + tail.length;
    const totalLength = totalRealLength + tailArcLength;
    const currentMeanTiltWidth = (realCache.tiltWidthSum + tailTiltWidthSum) / totalCount;
    const translucent = isTranslucentStroke(real, opacity);

    // Check if offscreen prefix baking is eligible and valid.
    const bakeEligible = canBakeStroke(real, geometryZoom) && canvas.width > 0 && canvas.height > 0;
    if (!bakeEligible) {
      this.releaseBuffers();
    } else if (this.prefixCache) {
      const p = this.prefixCache;
      const tiltDrifted = isTiltSensitive(brush.kind) &&
        Math.abs(currentMeanTiltWidth - p.bakedMeanTiltWidth) > TILT_WIDTH_TOLERANCE;
      const valid = p.strokeId === real.id &&
        p.width === canvas.width &&
        p.height === canvas.height &&
        p.screenScale === transform.screenScale &&
        p.offsetX === transform.offsetX &&
        p.offsetY === transform.offsetY &&
        p.opacity === opacity &&
        p.darkPaper === darkPaper &&
        p.brushKind === brush.kind &&
        p.brushColor === brush.color &&
        p.brushSize === brush.size &&
        p.brushOpacity === brush.opacity &&
        p.brushSmoothing === smoothing &&
        p.translucent === translucent &&
        p.bakedSimulate === simulate &&
        !tiltDrifted;
      if (!valid) this.releasePrefix();
    }

    const realSmoothed = realCache.geometry.points ?? real.points;
    if (bakeEligible) {
      const smoothRadius = smoothing > 0 ? localSmoothingRadius(smoothing, adaptive) : 0;
      const writingHalo = isWritingBrush(brush.kind) ? 16 : 10;
      const tailMarginPoints = smoothRadius + writingHalo;
      const endTaperMax = isWritingBrush(brush.kind) ? Math.min(brush.size * 3.5, 24) : 0;
      const minTailArcLength = endTaperMax + maximumStrokeRadius(brush) * 4 + 16;
      const minTotalLength = isWritingBrush(brush.kind) ? Math.max(brush.size * 6, 96) : Math.max(brush.size * 2, 24);

      if (totalRealLength >= minTotalLength && real.points.length > tailMarginPoints) {
        let candidate = real.points.length - tailMarginPoints;
        const minBound = this.prefixCache?.bakedCount ?? 0;
        while (candidate > minBound && totalRealLength - realCache.cumulativeLength[candidate] < minTailArcLength) {
          candidate--;
        }
        if (!this.prefixCache && candidate >= MIN_INITIAL_BAKE_POINTS) {
          const created = createOffscreenBuffer(canvas.width, canvas.height);
          if (created) {
            this.prefixCache = {
              strokeId: real.id,
              width: canvas.width,
              height: canvas.height,
              screenScale: transform.screenScale,
              offsetX: transform.offsetX,
              offsetY: transform.offsetY,
              opacity,
              darkPaper,
              brushKind: brush.kind,
              brushColor: brush.color,
              brushSize: brush.size,
              brushOpacity: brush.opacity,
              brushSmoothing: smoothing,
              translucent,
              bakedCount: 0,
              bakedMeanTiltWidth: currentMeanTiltWidth,
              bakedSimulate: simulate,
              canvas: created.canvas,
              ctx: created.ctx,
            };
            this.bakeChunk(this.prefixCache, real, realSmoothed, 0, candidate, totalLength, darkPaper, opacity);
          }
        } else if (this.prefixCache && candidate - this.prefixCache.bakedCount >= BAKE_CHUNK_POINTS) {
          this.bakeChunk(
            this.prefixCache,
            real,
            realSmoothed,
            this.prefixCache.bakedCount,
            candidate,
            totalLength,
            darkPaper,
            opacity,
          );
        }
      }
    }

    // Fast path: composite baked prefix + active tail window only.
    if (this.prefixCache && this.prefixCache.bakedCount > 0) {
      const prefix = this.prefixCache;
      const tailStart = Math.max(0, prefix.bakedCount - OVERLAP_POINTS);
      const tailSmoothed = smoothTailWindow(real.points, realSmoothed, tail, tailStart, smoothing, adaptive);
      const tailRaw = tail.length ? real.points.slice(tailStart).concat(tail) : real.points.slice(tailStart);
      const tailOutline = buildStrokeOutline(tailSmoothed, brush, gamma, {
        pointerType: real.pointerType,
        simulatePressure: simulate,
        isFinal: false,
        meanTiltWidth: currentMeanTiltWidth,
        skipStartTaper: tailStart > 0,
        skipEndTaper: false,
        totalLengthHint: totalLength,
      });
      const tailGeometry: PreparedStrokeGeometry = {
        points: smoothing > 0 ? tailSmoothed : undefined,
        outline: tailOutline,
      };
      const tailStroke: Stroke = { ...real, points: tailRaw };
      const tailBounds = expandBoundsWithOutline(strokeBounds(tailStroke), tailGeometry);
      const fullBounds = before && before.stroke.id === real.id
        ? combineBounds(before.bounds, tailBounds)
        : expandBoundsWithOutline(strokeBounds(real), tailGeometry);
      const pixels = pixelBounds(transform, fullBounds);
      const next: LiveFrame = {
        ...transform,
        stroke: tailStroke,
        geometry: tailGeometry,
        bounds: fullBounds,
        tailBounds,
        pixels,
        darkPaper,
        opacity,
        predicted: !!tail.length,
        snappedShape: real.snappedShape,
        rulerSnap: real.rulerSnap,
        baked: true,
        tailStart,
      };
      this.previous = next;
      canvas.style.mixBlendMode = brush.kind === 'highlighter' ? (darkPaper ? 'screen' : 'multiply') : '';

      let damage = pixels;
      if (sameView && before.baked && brush.kind !== 'pencil') {
        if (before.tailStart === tailStart) {
          const changed = overlayDamage(before, next);
          if (!changed) return true;
          damage = pixelBounds(transform, changed);
        } else {
          damage = pixelBounds(transform, combineBounds(before.tailBounds, tailBounds));
        }
      } else if (before) {
        damage = combineBounds(before.pixels, pixels);
      }

      const clamped = clampRect(damage, canvas.width, canvas.height);
      context.save();
      context.resetTransform();
      context.beginPath();
      context.rect(damage.minX, damage.minY, damage.maxX - damage.minX, damage.maxY - damage.minY);
      context.clip();
      clear(context, damage);

      if (!prefix.translucent) {
        if (clamped) {
          context.drawImage(prefix.canvas, clamped.x, clamped.y, clamped.w, clamped.h,
            clamped.x, clamped.y, clamped.w, clamped.h);
        }
        context.setTransform(transform.screenScale, 0, 0, transform.screenScale, transform.offsetX, transform.offsetY);
        drawStroke(context, tailStroke, darkPaper, false, tailGeometry, opacity);
      } else if (clamped) {
        const scratch = this.ensureScratch(clamped.w, clamped.h);
        let effectiveAlpha = brush.opacity * opacity;
        if (brush.kind === 'pencil') {
          const meanPressure = simulate ? .5 : (realCache.pressureCurveSum + tailPressureCurveSum) / totalCount;
          const meanTiltOpacity = (realCache.tiltOpacitySum + tailTiltOpacitySum) / totalCount;
          effectiveAlpha = brush.opacity * (.35 + .65 * meanPressure) * meanTiltOpacity * opacity;
        }
        if (scratch) {
          scratch.ctx.resetTransform();
          scratch.ctx.clearRect(0, 0, clamped.w, clamped.h);
          scratch.ctx.drawImage(prefix.canvas, clamped.x, clamped.y, clamped.w, clamped.h, 0, 0, clamped.w, clamped.h);
          scratch.ctx.setTransform(
            transform.screenScale, 0, 0, transform.screenScale,
            transform.offsetX - clamped.x, transform.offsetY - clamped.y,
          );
          drawStroke(scratch.ctx, tailStroke, darkPaper, false, tailGeometry, 1, false, true);
          context.globalAlpha = effectiveAlpha;
          context.globalCompositeOperation = 'source-over';
          context.drawImage(scratch.canvas, 0, 0, clamped.w, clamped.h, clamped.x, clamped.y, clamped.w, clamped.h);
          if (brush.kind === 'pencil') {
            context.setTransform(transform.screenScale, 0, 0, transform.screenScale, transform.offsetX, transform.offsetY);
            context.fillStyle = adaptStrokeColorForSurface(brush.color, darkPaper, brush.kind);
            context.globalAlpha = effectiveAlpha * .28;
            const grainPoints = tail.length ? realSmoothed.slice(0, tailStart).concat(tailSmoothed) : realSmoothed;
            tracePencilGrain(real, grainPoints, (x, y, size) => context.fillRect(x, y, size, size));
          }
        } else {
          // Fallback if scratch canvas cannot be created.
          context.setTransform(transform.screenScale, 0, 0, transform.screenScale, transform.offsetX, transform.offsetY);
          const fullStroke = tail.length ? { ...real, points: real.points.concat(tail) } : real;
          drawStroke(context, fullStroke, darkPaper, false, prepareStrokeGeometry(fullStroke, geometryZoom, { isFinal: false }), opacity);
        }
      }
      context.restore();
      return true;
    }

    // Unbaked path: reuse cached real-point smoothing and append predicted tail suffix without invalidating realCache.
    const stroke = tail.length ? { ...real, points: real.points.concat(tail) } : real;
    let displaySmoothed: StrokePoint[];
    let hasSmoothed = smoothing > 0;
    if (!tail.length) {
      displaySmoothed = realSmoothed;
      hasSmoothed = realCache.geometry.points !== undefined;
    } else if (geometryZoom >= .75 && smoothing > 0 && smoothing <= .75 && realCache.geometry.points) {
      displaySmoothed = appendSmoothedPoints(stroke.points, smoothing, realCache.geometry.points, adaptive);
    } else if (smoothing === 0 && geometryZoom >= .75) {
      displaySmoothed = stroke.points;
      hasSmoothed = false;
    } else {
      const samples = smoothing > 0 && smoothing < rulerSmoothingThreshold
        ? decimatePointsForZoom(stroke.points, geometryZoom) : stroke.points;
      displaySmoothed = smoothPoints(samples, smoothing, stroke.rulerSnap, adaptive);
      hasSmoothed = samples !== stroke.points || smoothing > 0;
    }
    const geometry: PreparedStrokeGeometry = hasSmoothed ? { points: displaySmoothed } : {};
    if (centerline) {
      geometry.centerline = displaySmoothed;
    } else {
      geometry.outline = buildStrokeOutline(displaySmoothed, brush, gamma, {
        pointerType: stroke.pointerType,
        simulatePressure: simulate,
        isFinal: false,
        meanTiltWidth: currentMeanTiltWidth,
      });
    }
    const bounds = expandBoundsWithOutline(strokeBounds(stroke), geometry);
    const pixels = pixelBounds(transform, bounds);
    const next: LiveFrame = {
      ...transform,
      stroke,
      geometry,
      bounds,
      tailBounds: bounds,
      pixels,
      darkPaper,
      opacity,
      predicted: !!tail.length,
      snappedShape: stroke.snappedShape,
      rulerSnap: stroke.rulerSnap,
      baked: false,
      tailStart: 0,
    };
    this.previous = next;
    canvas.style.mixBlendMode = brush.kind === 'highlighter' ? (darkPaper ? 'screen' : 'multiply') : '';
    let damage = pixels;
    if (sameView && !before.baked) {
      const changed = overlayDamage(before, next);
      if (!changed) return true;
      damage = pixelBounds(transform, changed);
    } else if (before) damage = combineBounds(before.pixels, pixels);
    context.save();
    context.resetTransform();
    context.beginPath();
    context.rect(damage.minX, damage.minY, damage.maxX - damage.minX, damage.maxY - damage.minY);
    context.clip();
    clear(context, damage);
    context.setTransform(transform.screenScale, 0, 0, transform.screenScale, transform.offsetX, transform.offsetY);
    drawStroke(context, stroke, darkPaper, false, geometry, opacity);
    context.restore();
    return true;
  }
}
