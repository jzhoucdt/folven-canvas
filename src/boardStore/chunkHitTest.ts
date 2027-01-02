import { boxCorners, intersectsPolygon, pointInPolygon, preparePolygon, type Point, type PreparedPolygon } from '../canvas/geometry';
import { isClosedShape, pointInShapeFill } from '../engine/shapeStroke';
import { strokePaths } from '../engine/spatialIndex';
import type { BBox, Stroke } from '../types/ink';
import {
  type EncodedFchkChunk,
  decodeFchkRow,
  queryFchkRows,
  readFchkRow,
  someFchkPointBlock,
} from './fchkCodec';

export type ChunkAwareSelection = { chunkKey: string; allRows?: boolean; strokeIds?: string[] }[];

function intersects(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function segmentBox(a: Point, b: Point, padding = 0): BBox {
  return {
    minX: Math.min(a.x, b.x) - padding,
    minY: Math.min(a.y, b.y) - padding,
    maxX: Math.max(a.x, b.x) + padding,
    maxY: Math.max(a.y, b.y) + padding,
  };
}

export function segmentMayHitBbox(
  x0: number, y0: number, x1: number, y1: number, radius: number, bbox: BBox,
): boolean {
  const minX = bbox.minX - radius;
  const maxX = bbox.maxX + radius;
  const minY = bbox.minY - radius;
  const maxY = bbox.maxY + radius;
  const dx = x1 - x0;
  const dy = y1 - y0;
  if ((!dx && (x0 < minX || x0 > maxX)) || (!dy && (y0 < minY || y0 > maxY))) return false;
  const xNear = dx ? ((dx > 0 ? minX : maxX) - x0) / dx : 0;
  const xFar = dx ? ((dx > 0 ? maxX : minX) - x0) / dx : 1;
  const yNear = dy ? ((dy > 0 ? minY : maxY) - y0) / dy : 0;
  const yFar = dy ? ((dy > 0 ? maxY : minY) - y0) / dy : 1;
  return Math.max(0, xNear, yNear) <= Math.min(1, xFar, yFar) + 1e-12;
}

function hasAlternatePath(stroke: Omit<Stroke, 'points'>): boolean {
  return !!(stroke.shape || stroke.snappedShape || stroke.rulerSnap);
}

function squaredDistanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0;
  return (point.x - a.x - t * dx) ** 2 + (point.y - a.y - t * dy) ** 2;
}

function orientation(a: Point, b: Point, p: Point): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function oppositeSigns(a: number, b: number): boolean {
  return (a < 0 && b > 0) || (a > 0 && b < 0);
}

function pathHitsSweep(path: readonly Point[], start: Point, end: Point, reach: number): boolean {
  const squaredReach = reach * reach;
  const sweep = segmentBox(start, end, reach);
  if (path.length === 1) return squaredDistanceToSegment(path[0], start, end) <= squaredReach;
  for (let index = 1; index < path.length; index++) {
    const a = path[index - 1];
    const b = path[index];
    if (!intersects(sweep, segmentBox(a, b))) continue;
    if (oppositeSigns(orientation(a, b, start), orientation(a, b, end))
      && oppositeSigns(orientation(start, end, a), orientation(start, end, b))) return true;
    if (squaredDistanceToSegment(a, start, end) <= squaredReach
      || squaredDistanceToSegment(b, start, end) <= squaredReach
      || squaredDistanceToSegment(start, a, b) <= squaredReach
      || squaredDistanceToSegment(end, a, b) <= squaredReach) return true;
  }
  return false;
}

export function hitTestChunkSegment(
  chunk: EncodedFchkChunk, x0: number, y0: number, x1: number, y1: number,
  radius: number, layerIds?: readonly string[],
): Stroke[] {
  if (!Number.isFinite(radius) || radius < 0) return [];
  const start = { x: x0, y: y0 };
  const end = { x: x1, y: y1 };
  const bbox = segmentBox(start, end, radius);
  const hits: Stroke[] = [];
  for (const index of queryFchkRows(chunk, bbox).rows) {
    const row = readFchkRow(chunk, index);
    const { stroke } = row;
    if (!segmentMayHitBbox(x0, y0, x1, y1, radius, stroke.bbox)
      || (layerIds && !layerIds.includes(stroke.layerId))) continue;
    const { shape } = stroke;
    const reach = radius + Math.max(0, shape?.strokeWidth ?? stroke.brush.size) / 2;
    if (hasAlternatePath(stroke)) {
      const decoded = decodeFchkRow(chunk, index, row);
      const filled = shape && (shape.fillMode !== 'stroke' || shape.maskReveal);
      if ((filled && (pointInShapeFill(shape, start) || pointInShapeFill(shape, end)))
        || strokePaths(decoded).some((path) => pathHitsSweep(path, start, end, reach))) hits.push(decoded);
    } else if (someFchkPointBlock(chunk, row, segmentBox(start, end, reach),
      (path) => pathHitsSweep(path, start, end, reach))) {
      hits.push(decodeFchkRow(chunk, index, row));
    }
  }
  return hits;
}

export function queryChunkRect(chunk: EncodedFchkChunk, bbox: BBox, layerIds?: readonly string[]): Stroke[] {
  const hits: Stroke[] = [];
  for (const index of queryFchkRows(chunk, bbox).rows) {
    const row = readFchkRow(chunk, index);
    if (intersects(row.stroke.bbox, bbox) && (!layerIds || layerIds.includes(row.stroke.layerId))) {
      hits.push(decodeFchkRow(chunk, index, row));
    }
  }
  return hits;
}

export function polygonEnclosesBbox(
  polygon: readonly Point[], bbox: BBox, prepared = preparePolygon(polygon),
): boolean {
  const { bounds, isAxisAlignedRect, edgeMinX, edgeMaxX, edgeMinY, edgeMaxY } = prepared;
  if (bbox.minX <= bounds.minX || bbox.minY <= bounds.minY || bbox.maxX >= bounds.maxX || bbox.maxY >= bounds.maxY) {
    return false;
  }
  if (isAxisAlignedRect) return true;
  // A connected box away from the boundary shares one even-odd parity throughout.
  for (let edge = 0; edge < polygon.length; edge++) {
    if (edgeMinX[edge] > bbox.maxX || edgeMaxX[edge] < bbox.minX
      || edgeMinY[edge] > bbox.maxY || edgeMaxY[edge] < bbox.minY) continue;
    const start = polygon[edge];
    const end = polygon[(edge + 1) % polygon.length];
    if (segmentMayHitBbox(start.x, start.y, end.x, end.y, 0, bbox)) return false;
  }
  return pointInPolygon({ x: bbox.minX, y: bbox.minY }, polygon);
}

export function polygonMayHitBbox(
  polygon: readonly Point[], bbox: BBox, prepared: PreparedPolygon,
): boolean {
  return intersectsPolygon(boxCorners(bbox), polygon, true, { prepared, pathBounds: bbox });
}

export function queryChunkLasso(
  chunk: EncodedFchkChunk, polygon: readonly Point[], bbox: BBox, layerIds?: readonly string[],
  prepared: PreparedPolygon = preparePolygon(polygon, bbox),
): string[] {
  if (polygon.length < 3) return [];
  const ids: string[] = [];
  for (const index of queryFchkRows(chunk, bbox).rows) {
    const row = readFchkRow(chunk, index);
    const { stroke } = row;
    if (!intersects(stroke.bbox, bbox) || (layerIds && !layerIds.includes(stroke.layerId))) continue;
    if (hasAlternatePath(stroke)) {
      const { shape } = stroke;
      const filled = !!shape && isClosedShape(shape) && (shape.fillMode !== 'stroke' || Boolean(shape.maskReveal));
      const paths = strokePaths(decodeFchkRow(chunk, index, row));
      if (paths.some((path) => intersectsPolygon(path, polygon, filled, { prepared }))) ids.push(stroke.id);
    } else if (someFchkPointBlock(chunk, row, bbox,
      (path) => intersectsPolygon(path, polygon, false, { prepared }))) {
      ids.push(stroke.id);
    }
  }
  return ids;
}
