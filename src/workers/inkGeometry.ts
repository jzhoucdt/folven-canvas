import { assignDirtyClusters } from '../engine/cluster';
import { decimatePointsForZoom } from '../engine/lod';
import { appendSmoothedPoints, applyPressureCurve, buildStrokeOutline, isWritingBrush, rulerSmoothingThreshold, smoothPoints } from '../engine/pressure';
import { buildStrokeOutlineV2, shouldUseInkEngineV2, V2_BRUSH_PROFILES } from '../engine/v2';
import type { V2BuildOptions } from '../engine/v2/types';
import type { CanvasTargetId, Stroke, StrokePoint } from '../types/ink';
import type { ClusterStroke } from '../engine/cluster';
import { isCompactStrokePoints, materializeStrokePoints } from '../engine/compactStrokeStore';

export interface PreparedCenterlinePart {
  points: StrokePoint[];
  startsPath: boolean;
  endsPath: boolean;
}

export interface PreparedStrokeGeometry {
  points?: StrokePoint[];
  outline?: number[][];
  outlineFlat?: Float32Array;
  outlineSubpaths?: number[][][];
  outlineSubpathsFlat?: Float32Array[];
  outlineMode?: 'midpoint-quadratic' | 'polyline';
  centerline?: StrokePoint[];
  centerlineParts?: PreparedCenterlinePart[];
}

/** Packs a ring of [x, y] pairs into a flat interleaved Float32Array [x0, y0, x1, y1, ...]. */
export function flattenOutlineRing(ring: readonly (readonly number[])[]): Float32Array {
  const flat = new Float32Array(ring.length * 2);
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    flat[i * 2] = pt[0];
    flat[i * 2 + 1] = pt[1];
  }
  return flat;
}

/** Packs multiple outline rings into flat Float32Array buffers. */
export function flattenOutlineSubpaths(subpaths: readonly (readonly (readonly number[])[])[]): Float32Array[] {
  const result = new Array<Float32Array>(subpaths.length);
  for (let i = 0; i < subpaths.length; i++) {
    result[i] = flattenOutlineRing(subpaths[i]);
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
  if (geometry.outlineFlat) {
    compacted.outlineFlat = geometry.outlineFlat;
  } else if (geometry.outline) {
    compacted.outlineFlat = flattenOutlineRing(geometry.outline);
  }
  if (geometry.outlineSubpathsFlat) {
    compacted.outlineSubpathsFlat = geometry.outlineSubpathsFlat;
  } else if (geometry.outlineSubpaths) {
    compacted.outlineSubpathsFlat = flattenOutlineSubpaths(geometry.outlineSubpaths);
  }
  return compacted;
}

/** Estimates retained heap bytes for a PreparedStrokeGeometry instance. */
export function estimatePreparedGeometryBytes(geometry: PreparedStrokeGeometry | undefined): number {
  if (!geometry) return 0;
  let bytes = 64;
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

/** V2 outlines are world-space, so screen zoom does not affect their geometry. */
export function strokeGeometryZoomBucket(stroke: Stroke, zoom: number, previewLegacyWithV2 = false): number {
  return shouldUseInkEngineV2(stroke, previewLegacyWithV2) && zoom >= .5 ? 1 : zoom;
}

/** Stable low-zoom geometry steps keep wheel input from creating a geometry variant per event. */
export function geometryZoomBucket(zoom: number): number {
  if (zoom >= .75) return 1;
  if (zoom >= .5) return .75;
  if (zoom >= .25) return .5;
  if (zoom >= .125) return .25;
  return .125;
}

function prepareLowZoomV2Ribbon(stroke: Stroke, zoom: number): PreparedStrokeGeometry {
  const points = decimatePointsForZoom(stroke.points, zoom);
  if (!points.length) return {};
  const profile = V2_BRUSH_PROFILES[stroke.brush.kind as 'fountain' | 'gel'];
  const pressure = points.reduce((sum, point) => sum + applyPressureCurve(point.pressure, stroke.pressureGamma ?? 1), 0) / points.length;
  const width = Math.max(.35, stroke.brush.size * profile.baseScale *
    (1 + profile.thinning * (2 * pressure - 1)) * profile.minBodyRatio);
  const left: number[][] = [];
  const right: number[][] = [];
  for (let index = 0; index < points.length; index++) {
    const previous = points[Math.max(0, index - 1)];
    const next = points[Math.min(points.length - 1, index + 1)];
    const length = Math.hypot(next.x - previous.x, next.y - previous.y) || 1;
    const radius = width / 2;
    const nx = (next.y - previous.y) / length * radius;
    const ny = (previous.x - next.x) / length * radius;
    left.push([points[index].x + nx, points[index].y + ny]);
    right.push([points[index].x - nx, points[index].y - ny]);
  }
  const ribbon = [...left, ...right.reverse()];
  return { outlineMode: 'polyline', outlineSubpaths: [ribbon] };
}

export function prepareStrokeGeometry(stroke: Stroke, zoom: number, options?: PrepareStrokeOptions,
  previous?: PreparedStrokeGeometry): PreparedStrokeGeometry {
  const { brush, snappedShape, shape } = stroke;
  const points = isCompactStrokePoints(stroke.points) ? materializeStrokePoints(stroke.points) : stroke.points;
  if (shape || snappedShape || !points.length) return {};
  if (shouldUseInkEngineV2(stroke, options?.previewLegacyWithV2)) {
    if (zoom < .5) return prepareLowZoomV2Ribbon(stroke, zoom);
    return buildStrokeOutlineV2(points, brush, stroke.pressureGamma ?? 1, {
      pointerType: stroke.pointerType,
      isFinal: options?.isFinal,
      modelSamples: options?.modelSamples,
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
