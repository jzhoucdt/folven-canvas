import type { V2BrushProfile, V2OutlineResult } from './types';

type Point = { x: number; y: number };
type Circle = Point & { radius: number };
type NibSample = Circle & { isCornerPin?: boolean };

const maxArcStep = Math.PI / 10;
const fullTurn = 2 * Math.PI;
const circleVertexCount = 16;

function toT(point: Point, origin: Point, cosine: number, sine: number, aspect: number): Point {
  const x = point.x - origin.x;
  const y = point.y - origin.y;
  return { x: cosine * x + sine * y, y: (-sine * x + cosine * y) / aspect };
}

function fromT(point: Point, origin: Point, cosine: number, sine: number, aspect: number): number[] {
  const scaledY = point.y * aspect;
  return [origin.x + cosine * point.x - sine * scaledY, origin.y + sine * point.x + cosine * scaledY];
}

function atAngle(circle: Circle, angle: number): Point {
  return { x: circle.x + circle.radius * Math.cos(angle), y: circle.y + circle.radius * Math.sin(angle) };
}

function circlePolygon(circle: Circle): Point[] {
  return Array.from({ length: circleVertexCount }, (_, index) => atAngle(circle, fullTurn * index / circleVertexCount));
}

/** Append only the interior samples. The tangent endpoints are shared with the rails. */
function appendArc(points: Point[], circle: Circle, startAngle: number, sweep: number): void {
  const steps = Math.ceil(sweep / maxArcStep);
  for (let index = 1; index < steps; index++) {
    points.push(atAngle(circle, startAngle + sweep * index / steps));
  }
}

function capsulePolygon(start: Circle, end: Circle, pointed: boolean): Point[] {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.hypot(dx, dy);
  const radiusDelta = start.radius - end.radius;
  if (distance <= Math.abs(radiusDelta)) {
    return circlePolygon(radiusDelta >= 0 ? start : end);
  }

  const direction = Math.atan2(dy, dx);
  // The shared tangent normals make this angle with the centerline direction.
  const halfEndCap = Math.acos(radiusDelta / distance);
  const right = direction - halfEndCap;
  const left = direction + halfEndCap;
  const points = [atAngle(start, right), atAngle(end, right)];
  if (pointed) points.push(atAngle(end, direction));
  else appendArc(points, end, right, 2 * halfEndCap);
  points.push(atAngle(end, left), atAngle(start, left));
  appendArc(points, start, left, fullTurn - 2 * halfEndCap);
  return points;
}

function turn(a: number[], b: number[], c: number[]): number {
  return (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
}

function halfHull(points: readonly number[][]): number[][] {
  const hull: number[][] = [];
  for (const point of points) {
    while (hull.length >= 2 && !(turn(hull[hull.length - 2], hull[hull.length - 1], point) > 0)) {
      hull.pop();
    }
    hull.push(point);
  }
  hull.pop();
  return hull;
}

function isStrictlyConvex(points: readonly number[][]): boolean {
  return points.length >= 3 && points.every((point, index) =>
    Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
    turn(point, points[(index + 1) % points.length], points[(index + 2) % points.length]) > 0);
}

/** Keep the same positive winding after roundoff at nearly coincident tangencies. */
function strictlyConvexRing(points: number[][]): number[][] | undefined {
  if (isStrictlyConvex(points)) return points;

  // Rounding can collapse a corner in world space. Only this local capsule's
  // samples participate in the cleanup, so it cannot bridge a centerline turn.
  const finite = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  finite.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const hull = halfHull(finite).concat(halfHull(finite.reverse()));
  return isStrictlyConvex(hull) ? hull : undefined;
}

export function buildEllipticalNibOutline(
  samples: readonly NibSample[],
  profile: Pick<V2BrushProfile, 'aspect' | 'nibAngleDeg'>,
  brushSize: number,
  flickStrength: number,
	startCapsuleIndex = 0,
	endCapsuleIndex?: number,
): V2OutlineResult {
  const valid = samples.filter(({ x, y, radius }) =>
    Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(radius) && radius > 0);
  const origin = valid[0];
  const outlineSubpaths: number[][][] = [];
  const aspect = profile.aspect;
  const phi = profile.nibAngleDeg * Math.PI / 180;
  if (!origin || !Number.isFinite(phi) || !Number.isFinite(aspect) || aspect <= 0) {
    return { outline: [], outlineSubpaths, outlineMode: 'polyline' };
  }

  const cosine = Math.cos(phi);
  const sine = Math.sin(phi);
  const circles = valid.map((sample) => ({ ...toT(sample, origin, cosine, sine, aspect), radius: sample.radius }));
  const appendRing = (points: Point[]) => {
    const ring = strictlyConvexRing(points.map((point) => fromT(point, origin, cosine, sine, aspect)));
    if (ring) outlineSubpaths.push(ring);
  };

  if (valid.every(({ x, y }) => x === origin.x && y === origin.y)) {
    const largest = circles.reduce((a, b) => b.radius > a.radius ? b : a);
    appendRing(circlePolygon(largest));
	} else {
		const firstCapsule = Math.max(1, startCapsuleIndex + 1);
		const lastCapsule = Math.min(circles.length - 1, endCapsuleIndex ?? (circles.length - 1));
		for (let index = firstCapsule; index <= lastCapsule; index++) {
      const end = circles[index];
		const pointed = index === circles.length - 1 && flickStrength > 0.45 && end.radius < 0.45 * brushSize;
      appendRing(capsulePolygon(circles[index - 1], end, pointed));
    }
  }
  return { outline: outlineSubpaths[0] ?? [], outlineSubpaths, outlineMode: 'polyline' };
}
