import type { GeometryVariant } from '../lod';
import type { V2BrushProfile, V2OutlineResult } from './types';

type Point = [number, number];
type NibSample = { x: number; y: number; radius: number; isCornerPin?: boolean };

interface NibOutlineOptions {
  variant?: GeometryVariant;
  /** Index of the first sample in the full stroke. Capsule indices remain absolute. */
  sampleOffset?: number;
  startCapsuleIndex?: number;
  endCapsuleIndex?: number;
}

const fullTurn = 2 * Math.PI;
const maxSagitta = 0.03;
const degenerateDistance = 1e-8;

function atAngle(x: number, y: number, radius: number, angle: number): Point {
  return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
}

function arcSteps(sweep: number, worldRadius: number, maxStep: number): number {
  const baseSteps = Math.ceil(sweep / maxStep);
  // The major semi-axis bounds the world-space sagitta in every direction.
  const sagittaStep = 2 * Math.acos(Math.max(-1, 1 - maxSagitta / worldRadius));
  return Math.min(baseSteps * 8, Math.max(baseSteps, Math.ceil(sweep / sagittaStep)));
}

function circlePolygon(x: number, y: number, radius: number, scale: number): Point[] {
  const steps = arcSteps(fullTurn, radius * scale, fullTurn / 16);
  return Array.from({ length: steps }, (_, index) => atAngle(x, y, radius, fullTurn * index / steps));
}

/** Append only interior samples so the arc shares its endpoints with the rails. */
function appendArc(points: Point[], x: number, y: number, radius: number, startAngle: number, sweep: number,
  scale: number, maxStep: number): void {
  const steps = arcSteps(sweep, radius * scale, maxStep);
  for (let index = 1; index < steps; index++) {
    points.push(atAngle(x, y, radius, startAngle + sweep * index / steps));
  }
}

function capsulePolygon(dx: number, dy: number, startRadius: number, endRadius: number, scale: number,
  maxStep: number): Point[] {
  const distance = Math.hypot(dx, dy);
  const radiusDelta = startRadius - endRadius;
  if (distance <= Math.max(degenerateDistance, Math.abs(radiusDelta))) {
    return radiusDelta >= 0 ? circlePolygon(0, 0, startRadius, scale) : circlePolygon(dx, dy, endRadius, scale);
  }

  const direction = Math.atan2(dy, dx);
  const halfEndCap = Math.acos(radiusDelta / distance);
  const right = direction - halfEndCap;
  const left = direction + halfEndCap;
  const points = [atAngle(0, 0, startRadius, right), atAngle(dx, dy, endRadius, right)];
  appendArc(points, dx, dy, endRadius, right, 2 * halfEndCap, scale, maxStep);
  points.push(atAngle(dx, dy, endRadius, left), atAngle(0, 0, startRadius, left));
  appendArc(points, 0, 0, startRadius, left, fullTurn - 2 * halfEndCap, scale, maxStep);
  return points;
}

function turn(a: Point, b: Point, c: Point): number {
  return (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
}

function halfHull(points: readonly Point[]): Point[] {
  const hull: Point[] = [];
  for (const point of points) {
    while (hull.length >= 2 && !(turn(hull[hull.length - 2], hull[hull.length - 1], point) > 0)) hull.pop();
    hull.push(point);
  }
  hull.pop();
  return hull;
}

function isStrictlyConvex(points: readonly Point[]): boolean {
  return points.length >= 3 && points.every((point, index) =>
    Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
    turn(point, points[(index + 1) % points.length], points[(index + 2) % points.length]) > 0);
}

/** Clean up nearly coincident tangencies within a single local capsule. */
function strictlyConvexRing(points: Point[]): Point[] | undefined {
  if (isStrictlyConvex(points)) return points;
  const finite = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  finite.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const hull = halfHull(finite).concat(halfHull(finite.reverse()));
  return isStrictlyConvex(hull) ? hull : undefined;
}

function isValidSample({ x, y, radius }: NibSample): boolean {
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(radius) && radius > 0;
}

export function buildEllipticalNibOutline(
  samples: readonly NibSample[],
  profile: Pick<V2BrushProfile, 'aspect' | 'nibAngleDeg'>,
  { variant, sampleOffset = 0, startCapsuleIndex = sampleOffset,
    endCapsuleIndex = sampleOffset + samples.length - 1 }: NibOutlineOptions = {},
): V2OutlineResult {
  const outlineSubpaths: number[][][] = [];
  const aspect = profile.aspect;
  const phi = profile.nibAngleDeg * Math.PI / 180;
  if (!samples.length || !Number.isFinite(phi) || !Number.isFinite(aspect) || aspect <= 0) {
    return { outline: [], outlineSubpaths, outlineMode: 'polyline' };
  }

  const cosine = Math.cos(phi);
  const sine = Math.sin(phi);
  const scale = Math.max(1, aspect);
  const maxStep = variant === 'compactCapsules' ? Math.PI / 6 : Math.PI / 10;
  const appendRing = (points: Point[], origin: NibSample) => {
    const localRing = strictlyConvexRing(points);
    if (!localRing) return;
    const ring = localRing.map(([x, y]): Point => {
      const scaledY = y * aspect;
      return [origin.x + (cosine * x - sine * scaledY), origin.y + (sine * x + cosine * scaledY)];
    });
    // Translation can collapse vertices if the coordinates greatly exceed the radius.
    const worldRing = strictlyConvexRing(ring);
    if (worldRing) outlineSubpaths.push(worldRing);
  };

  const firstCapsule = Math.max(1, startCapsuleIndex - sampleOffset + 1);
  const lastCapsule = Math.min(samples.length - 1, endCapsuleIndex - sampleOffset);
  for (let index = firstCapsule; index <= lastCapsule; index++) {
    const start = samples[index - 1];
    const end = samples[index];
    if (!isValidSample(start) || !isValidSample(end)) continue;
    const x = end.x - start.x;
    const y = end.y - start.y;
    if (index + sampleOffset > 1 && Math.hypot(x, y) <= degenerateDistance && start.radius === end.radius) continue;
    const dx = cosine * x + sine * y;
    const dy = (-sine * x + cosine * y) / aspect;
    appendRing(capsulePolygon(dx, dy, start.radius, end.radius, scale, maxStep), start);
  }
  if (!outlineSubpaths.length && startCapsuleIndex === 0) {
    const center = samples.find(isValidSample);
    if (center) appendRing(circlePolygon(0, 0, center.radius, scale), center);
  }
  return { outline: outlineSubpaths[0] ?? [], outlineSubpaths, outlineMode: 'polyline' };
}
