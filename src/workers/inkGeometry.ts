import { assignDirtyClusters } from '../engine/cluster';
import { decimatePointsForZoom } from '../engine/lod';
import { appendSmoothedPoints, applyPressureCurve, buildStrokeOutline, isWritingBrush, rulerSmoothingThreshold, smoothPoints } from '../engine/pressure';
import { buildStrokeOutlineV2, shouldUseInkEngineV2, V2_BRUSH_PROFILES } from '../engine/v2';
import type { V2BuildOptions } from '../engine/v2/types';
import type { Stroke, StrokePoint } from '../types/ink';

type ClusterStroke = Pick<Stroke, 'bbox' | 'targetId' | 'cluster_id'>;

export interface PreparedCenterlinePart {
  points: StrokePoint[];
  startsPath: boolean;
  endsPath: boolean;
}

export interface PreparedStrokeGeometry {
  points?: StrokePoint[];
  outline?: number[][];
  outlineSubpaths?: number[][][];
  outlineMode?: 'midpoint-quadratic' | 'polyline';
  centerline?: StrokePoint[];
  centerlineParts?: PreparedCenterlinePart[];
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
  const { points, brush, snappedShape, shape } = stroke;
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

export type GeometryRequest =
  | { kind: 'prepare'; strokes: readonly Stroke[]; zoom: number; options?: PrepareStrokeOptions }
  | { kind: 'cluster'; strokes: readonly ClusterStroke[]; proximityThreshold?: number };

export type GeometryResponse =
  | { kind: 'prepare'; geometry: PreparedStrokeGeometry[] }
  | { kind: 'cluster'; clusterIds: Stroke['cluster_id'][] }
  | { kind: 'error' };

export function performGeometryRequest(request: GeometryRequest): GeometryResponse {
  if (request.kind === 'prepare') {
    return { kind: 'prepare', geometry: request.strokes.map((stroke) => prepareStrokeGeometry(stroke, request.zoom, request.options)) };
  }
  const clusterIds = assignDirtyClusters(request.strokes, request.proximityThreshold).map((stroke) => stroke.cluster_id);
  return { kind: 'cluster', clusterIds };
}
