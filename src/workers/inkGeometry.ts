import { assignDirtyClusters } from '../engine/cluster';
import { decimatePointsForZoom, resolveGeometryVariant } from '../engine/lod';
import { appendSmoothedPoints, buildStrokeOutline, isWritingBrush, rulerSmoothingThreshold, smoothPoints } from '../engine/pressure';
import { buildStrokeOutlineV2, shouldUseInkEngineV2 } from '../engine/v2';
import type { V2BuildOptions } from '../engine/v2/types';
import type { CanvasTargetId, Stroke, StrokePoint } from '../types/ink';
import type { ClusterStroke } from '../engine/cluster';
import { isCompactStrokePoints, materializeStrokePoints } from '../engine/compactStrokeStore';

export interface PreparedCenterlinePart {
  points: StrokePoint[];
  startsPath: boolean;
  endsPath: boolean;
}

type FlatOutline = Float32Array | Float64Array;

export interface PreparedStrokeGeometry {
  points?: StrokePoint[];
  outline?: number[][];
  outlineFlat?: FlatOutline;
  outlineSubpaths?: number[][][];
  outlineSubpathsFlat?: FlatOutline[];
  outlineMode?: 'midpoint-quadratic' | 'polyline';
  centerline?: StrokePoint[];
  centerlineParts?: PreparedCenterlinePart[];
}

export function longCapsuleRingCount(geometry: PreparedStrokeGeometry | undefined): number {
  if (geometry?.outlineMode !== 'polyline') return 0;
  const count = geometry.outlineSubpathsFlat?.length ?? geometry.outlineSubpaths?.length ?? 0;
  return count >= 512 ? count : 0;
}

/** Packs a ring of [x, y] pairs into a flat interleaved Float32Array [x0, y0, x1, y1, ...]. */
function flattenOutlineRing(ring: readonly (readonly number[])[], precise = false): FlatOutline {
  const flat = precise ? new Float64Array(ring.length * 2) : new Float32Array(ring.length * 2);
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    flat[i * 2] = pt[0];
    flat[i * 2 + 1] = pt[1];
  }
  return flat;
}

/** Packs multiple outline rings into flat Float32Array buffers. */
function flattenOutlineSubpaths(subpaths: readonly (readonly (readonly number[])[])[], precise: boolean): FlatOutline[] {
  const result = new Array<FlatOutline>(subpaths.length);
  for (let i = 0; i < subpaths.length; i++) {
    result[i] = flattenOutlineRing(subpaths[i], precise);
  }
  return result;
}

/**
 * Converts nested JS `number[][]` / `number[][][]` outlines into flat `Float32Array` buffers
 * and drops the nested arrays so cached geometry retains minimal V8 heap.
 */
export function compactPreparedGeometry(geometry: PreparedStrokeGeometry): PreparedStrokeGeometry {
  const hasOutline = Boolean(geometry.outline && !geometry.outlineFlat);
  const hasSubpaths = Boolean(geometry.outlineSubpaths && !geometry.outlineSubpathsFlat);
  if (!hasOutline && !hasSubpaths) return geometry;
  const compacted: PreparedStrokeGeometry = {
    outlineMode: geometry.outlineMode,
  };
  if (geometry.points) compacted.points = geometry.points;
  if (geometry.centerline) compacted.centerline = geometry.centerline;
  if (geometry.centerlineParts) compacted.centerlineParts = geometry.centerlineParts;
  const precise = geometry.outlineMode === 'polyline';
  if (geometry.outlineSubpathsFlat) {
    compacted.outlineSubpathsFlat = geometry.outlineSubpathsFlat;
  } else if (geometry.outlineSubpaths) {
    compacted.outlineSubpathsFlat = flattenOutlineSubpaths(geometry.outlineSubpaths, precise);
  } else if (geometry.outlineFlat) {
    compacted.outlineFlat = geometry.outlineFlat;
  } else if (geometry.outline) {
    compacted.outlineFlat = flattenOutlineRing(geometry.outline, precise);
  }
  return compacted;
}

/** Estimates retained heap bytes for a PreparedStrokeGeometry instance. */
export function estimatePreparedGeometryBytes(geometry: PreparedStrokeGeometry | undefined): number {
  if (!geometry) return 0;
  // Reserve space for the capsule raster's lazy spatial index with the outline it belongs to.
  let bytes = 64 + longCapsuleRingCount(geometry) * 96;
  if (geometry.outlineFlat) bytes += geometry.outlineFlat.byteLength + 32;
  if (geometry.outline) bytes += geometry.outline.length * 64 + 32;
  if (geometry.outlineSubpathsFlat) {
    bytes += geometry.outlineSubpathsFlat.length * 40 + 32;
    for (let i = 0; i < geometry.outlineSubpathsFlat.length; i++) {
      bytes += geometry.outlineSubpathsFlat[i].byteLength;
    }
  }
  if (geometry.outlineSubpaths) {
    bytes += geometry.outlineSubpaths.length * 40 + 32;
    for (let i = 0; i < geometry.outlineSubpaths.length; i++) {
      bytes += geometry.outlineSubpaths[i].length * 64;
    }
  }
  if (geometry.points) bytes += geometry.points.length * 64 + 32;
  if (geometry.centerline && geometry.centerline !== geometry.points) {
    bytes += geometry.centerline.length * 64 + 32;
  }
  if (geometry.centerlineParts) {
    for (let i = 0; i < geometry.centerlineParts.length; i++) {
      bytes += geometry.centerlineParts[i].points.length * 64 + 48;
    }
  }
  return bytes;
}

export interface PrepareStrokeOptions {
  isFinal?: boolean;
  previewLegacyWithV2?: boolean;
  modelSamples?: V2BuildOptions['modelSamples'];
}

/** V2 reuses one bucket for each world-space capsule tessellation. */
export function strokeGeometryZoomBucket(stroke: Stroke, zoom: number, previewLegacyWithV2 = false): number {
  if (!shouldUseInkEngineV2(stroke, previewLegacyWithV2)) return zoom;
  return resolveGeometryVariant(zoom) === 'compactCapsules' ? .35 : 1;
}

/** Stable low-zoom geometry steps keep wheel input from creating a geometry variant per event. */
export function geometryZoomBucket(zoom: number): number {
  if (zoom >= .75) return 1;
  if (zoom >= .5) return .75;
  if (zoom >= .25) return .5;
  if (zoom >= .125) return .25;
  return .125;
}

export function prepareStrokeGeometry(stroke: Stroke, zoom: number, options?: PrepareStrokeOptions,
  previous?: PreparedStrokeGeometry): PreparedStrokeGeometry {
  const { brush, snappedShape, shape } = stroke;
  if (shape || snappedShape || !stroke.points.length) return {};
  const points = isCompactStrokePoints(stroke.points) ? materializeStrokePoints(stroke.points) : stroke.points;
  if (shouldUseInkEngineV2(stroke, options?.previewLegacyWithV2)) {
    return buildStrokeOutlineV2(points, brush, stroke.pressureGamma ?? 1, {
      pointerType: stroke.pointerType,
      isFinal: options?.isFinal,
      modelSamples: options?.modelSamples,
      geometryVariant: resolveGeometryVariant(zoom),
    });
  }

  // Keep every raw corner at zero and preserve the original arc length and pressure in ruler mode.
  const smoothing = brush.smoothing;
  const centerline = brush.kind === 'engineering' || brush.kind === 'neon';
  const adaptive = !centerline && isWritingBrush(brush.kind);
  const samples = smoothing > 0 && smoothing < rulerSmoothingThreshold ? decimatePointsForZoom(points, zoom) : points;
  const smoothed = previous?.points && previous.points.length < points.length && zoom >= .75 &&
    smoothing > 0 && smoothing <= .75 ? appendSmoothedPoints(points, smoothing, previous.points, adaptive) :
    smoothPoints(samples, smoothing, stroke.rulerSnap, adaptive);
  const geometry: PreparedStrokeGeometry = samples !== points || smoothing > 0 ? { points: smoothed } : {};
  if (centerline) geometry.centerline = smoothed;
  else geometry.outline = buildStrokeOutline(smoothed, brush, stroke.pressureGamma ?? 1, {
    pointerType: stroke.pointerType,
    pressureSamples: points,
    isFinal: options?.isFinal,
  });
  return geometry;
}

export const OCR_CLUSTER_METRICS_PER_STROKE = 6;

export interface OcrClusterGeometry {
  targetId: CanvasTargetId;
  metrics: Float64Array<ArrayBuffer>;
  colorIndexes: Uint32Array<ArrayBuffer>;
  palette: string[];
}

export type GeometryRequest =
  | { kind: 'prepare'; strokes: readonly Stroke[]; zoom: number; options?: PrepareStrokeOptions }
  | { kind: 'cluster'; geometry: OcrClusterGeometry };

export type GeometryResponse =
  | { kind: 'prepare'; geometry: PreparedStrokeGeometry[] }
  | { kind: 'cluster'; clusterIds: Stroke['cluster_id'][] }
  | { kind: 'error' };

export function performGeometryRequest(request: GeometryRequest): GeometryResponse {
  if (request.kind === 'prepare') {
    return { kind: 'prepare', geometry: request.strokes.map((stroke) => prepareStrokeGeometry(stroke, request.zoom, request.options)) };
  }
  const { targetId, metrics, colorIndexes, palette } = request.geometry;
  const strokes = Array.from({ length: colorIndexes.length }, (_, index): ClusterStroke => {
    const offset = index * OCR_CLUSTER_METRICS_PER_STROKE;
    const opening = metrics[offset + 5];
    return { targetId, cluster_id: null, brush: { color: palette[colorIndexes[index]] }, createdAt: metrics[offset + 4],
      bbox: { minX: metrics[offset], minY: metrics[offset + 1], maxX: metrics[offset + 2], maxY: metrics[offset + 3] },
      boundaryOpening: Number.isNaN(opening) ? null : opening };
  });
  const clusterIds = assignDirtyClusters(strokes).map((stroke) => stroke.cluster_id);
  return { kind: 'cluster', clusterIds };
}
