/*
 * Adapted from google/ink-stroke-modeler (Copyright 2022-2023 Google LLC)
 * and google/ink (Copyright 2024 Google LLC), licensed under Apache License 2.0.
 * Modifications: pure TypeScript port with critically damped closed-form
 * integration and CJK corner apex pin-and-split behavior.
 */
import type { BrushPreset, StrokePoint } from '../../types/ink';
import { canonicalizeStrokePoint, smoothingToTauMs } from './profiles';
import type { ModeledSample, V2BrushProfile, V2BuildOptions } from './types';

const H_MS = 2;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const lerp = (a: number, b: number, amount: number) => a + (b - a) * amount;
const distance = (a: Pick<StrokePoint, 'x' | 'y'>, b: Pick<StrokePoint, 'x' | 'y'>) => Math.hypot(a.x - b.x, a.y - b.y);
const isSparseSpan = (length: number, dt: number) => length > 8 || dt > 12;

function lowerBoundArc(arc: readonly number[] | Float64Array, target: number, low: number, high: number): number {
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (arc[middle] < target) low = middle + 1;
		else high = middle;
	}
	return low;
}

export function normalizedDt(previous: StrokePoint, current: StrokePoint): number {
	const rawDt = current.timestamp - previous.timestamp;
	return rawDt > 0 ? clamp(rawDt, 1, 33) : clamp(distance(previous, current) / 0.35, 1, 33);
}

interface TimedPosition { point: StrokePoint; time: number }

export class WobbleSmoother {
	private window: TimedPosition[] = [];
	private elapsed = 0;

	constructor(private readonly smoothing: number) {}

	reset(firstPoint: StrokePoint): void {
		this.elapsed = 0;
		this.window = [{ point: firstPoint, time: 0 }];
	}

	push(point: StrokePoint, dtMs: number): StrokePoint {
		if (!this.window.length) {
			this.reset(point);
			return point;
		}
		this.elapsed += dtMs;
		const smoothNorm = clamp(this.smoothing / 0.75, 0, 1);
		const timeoutMs = lerp(12, 24, smoothNorm);
		const windowStart = this.elapsed - timeoutMs;
		this.window.push({ point, time: this.elapsed });
		while (this.window.length > 2 && this.window[1].time <= windowStart) this.window.shift();
		let weightedX = 0;
		let weightedY = 0;
		let duration = 0;
		let distanceSum = 0;
		for (let index = 1; index < this.window.length; index++) {
			const previous = this.window[index - 1];
			const entry = this.window[index];
			const segmentDuration = entry.time - previous.time;
			if (segmentDuration <= 0) continue;
			const start = Math.max(windowStart, previous.time);
			const weight = entry.time - start;
			if (weight <= 0) continue;
			const startFraction = (start - previous.time) / segmentDuration;
			const startX = lerp(previous.point.x, entry.point.x, startFraction);
			const startY = lerp(previous.point.y, entry.point.y, startFraction);
			weightedX += 0.5 * (startX + entry.point.x) * weight;
			weightedY += 0.5 * (startY + entry.point.y) * weight;
			duration += weight;
			distanceSum += Math.hypot(entry.point.x - startX, entry.point.y - startY);
		}
		if (duration <= 0) return point;
		const averageSpeed = distanceSum / duration;
		const alpha = clamp((averageSpeed - 0.045) / (0.19 - 0.045), 0, 1);
		return { ...point, x: lerp(weightedX / duration, point.x, alpha), y: lerp(weightedY / duration, point.y, alpha) };
	}

	get retainedWindowSize(): number { return this.window.length; }
}

interface SpringState { x: number; y: number; vx: number; vy: number }

interface SpeedSample { time: number; speed: number; duration: number }

interface ModelerCheckpoint {
	state: SpringState;
	segmentIndex: number;
	speedWindow: SpeedSample[];
	timestamp: number;
}

function springStep(state: SpringState, target: Pick<StrokePoint, 'x' | 'y'>, h: number, omega: number): SpringState {
	const dx = state.x - target.x;
	const dy = state.y - target.y;
	const tempX = (state.vx + omega * dx) * h;
	const tempY = (state.vy + omega * dy) * h;
	const x = omega * h;
	const e = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
	return {
		x: target.x + (dx + tempX) * e,
		y: target.y + (dy + tempY) * e,
		vx: (state.vx - omega * tempX) * e,
		vy: (state.vy - omega * tempY) * e,
	};
}

function modelEndSteps(
	state: SpringState,
	target: StrokePoint,
	omega: number,
	baseSample: ModeledSample,
): ModeledSample[] {
	const steps: ModeledSample[] = [];
	let current = { ...state };
	let lastEmittedX = baseSample.x;
	let lastEmittedY = baseSample.y;
	let timestamp = baseSample.timestamp;
	const initialDistance = Math.hypot(current.x - target.x, current.y - target.y);
	if (initialDistance < 0.08) return steps;
	for (let iteration = 0; iteration < 16; iteration++) {
		const before = Math.hypot(current.x - target.x, current.y - target.y);
		if (before < 0.08) break;
		let h = H_MS;
		let next = springStep(current, target, h, omega);
		const moveX = next.x - current.x;
		const moveY = next.y - current.y;
		const targetX = target.x - current.x;
		const targetY = target.y - current.y;
		const nearestT = (moveX * targetX + moveY * targetY) / Math.max(1e-12, targetX * targetX + targetY * targetY);
		if (nearestT < 1) {
			h *= 0.5;
			next = springStep(current, target, h, omega);
		}
		const stepDist = Math.hypot(next.x - current.x, next.y - current.y);
		current = next;
		timestamp += h;
		if (Math.hypot(current.x - lastEmittedX, current.y - lastEmittedY) >= 0.25) {
			steps.push({
				...baseSample,
				rawX: target.x,
				rawY: target.y,
				x: current.x,
				y: current.y,
				timestamp,
				velocity: { x: current.vx, y: current.vy },
				isCornerPin: false,
				isEndCatchUp: true,
			});
			lastEmittedX = current.x;
			lastEmittedY = current.y;
		}
		if (stepDist < 0.04) break;
	}
	if (Math.hypot(lastEmittedX - target.x, lastEmittedY - target.y) >= 0.08) {
		steps.push({
			...baseSample,
			rawX: target.x,
			rawY: target.y,
			x: target.x,
			y: target.y,
			timestamp: timestamp + H_MS,
			velocity: { x: 0, y: 0 },
			isCornerPin: false,
			isEndCatchUp: true,
		});
	}
	return steps;
}

function modelEndPoint(state: SpringState, target: StrokePoint, omega: number): SpringState {
	let current = { ...state };
	for (let iteration = 0; iteration < 16; iteration++) {
		const before = Math.hypot(current.x - target.x, current.y - target.y);
		if (before < 0.08) break;
		let h = H_MS;
		let next = springStep(current, target, h, omega);
		const moveX = next.x - current.x;
		const moveY = next.y - current.y;
		const targetX = target.x - current.x;
		const targetY = target.y - current.y;
		const nearestT = (moveX * targetX + moveY * targetY) / Math.max(1e-12, targetX * targetX + targetY * targetY);
		if (nearestT < 1) {
			h *= 0.5;
			next = springStep(current, target, h, omega);
		}
		const stepDist = Math.hypot(next.x - current.x, next.y - current.y);
		current = next;
		if (stepDist < 0.04) break;
	}
	return { x: target.x, y: target.y, vx: 0, vy: 0 };
}

/** Zero-phase arc-length Taubin fairing with fixed endpoints and corner pins. */
export function fairModeledSpans(
	samples: readonly ModeledSample[],
	brush: BrushPreset,
	profile: V2BrushProfile,
): ModeledSample[] {
	if (brush.smoothing <= 0 || brush.smoothing >= 0.999 || profile.fairingStrength <= 0 || samples.length < 5) return [...samples];
	let contactEnd = samples.length - 1;
	while (contactEnd >= 0 && samples[contactEnd].isEndCatchUp) contactEnd--;
	if (contactEnd < 4) return [...samples];
	const result = samples.slice();
	const normalized = Math.min(brush.smoothing, 0.75) / 0.28;
	const smoothScale = clamp(Math.pow(normalized, 0.45), 0.65, 1.35);
	const radius = profile.fairingRadiusPx * smoothScale;
	const lambda = 0.88 * profile.fairingStrength;
	const mu = 0.45 * profile.fairingStrength;
	const pins = [0];
	for (let index = 1; index < contactEnd; index++) if (samples[index].isCornerPin) pins.push(index);
	pins.push(contactEnd);

	for (let spanIndex = 0; spanIndex < pins.length - 1; spanIndex++) {
		const start = pins[spanIndex];
		const end = pins[spanIndex + 1];
		if (end - start < 2) continue;
		const arc = new Float64Array(end - start + 1);
		for (let index = start + 1; index <= end; index++) arc[index - start] = arc[index - start - 1] + distance(samples[index - 1], samples[index]);
		const spanLength = arc[arc.length - 1];
		if (spanLength <= 2.5) continue;
		const interpolate = (pts: readonly ModeledSample[], target: number, right: number) => {
			while (right < arc.length - 1 && arc[right] < target) right++;
			const left = Math.max(0, right - 1);
			const fraction = (target - arc[left]) / Math.max(1e-9, arc[right] - arc[left]);
			return {
				x: lerp(pts[left].x, pts[right].x, fraction),
				y: lerp(pts[left].y, pts[right].y, fraction),
			};
		};
		const gaussianAverage = (pts: readonly ModeledSample[]) => {
			const averaged = pts.map((sample) => ({ ...sample }));
			const offsets = [-1, -0.5, 0.5, 1];
			const weights = [0.12, 0.24, 0.24, 0.12];
			const pointers = [1, 1, 1, 1];
			for (let local = 1; local < pts.length - 1; local++) {
				const halfW = Math.min(radius, arc[local], spanLength - arc[local]);
				let totalX = pts[local].x * 0.28;
				let totalY = pts[local].y * 0.28;
				for (let tap = 0; tap < offsets.length; tap++) {
					const point = interpolate(pts, arc[local] + offsets[tap] * halfW, pointers[tap]);
					// Advance the pointer to the bracket used by this monotonically increasing target.
					while (pointers[tap] < arc.length - 1 && arc[pointers[tap]] < arc[local] + offsets[tap] * halfW) pointers[tap]++;
					totalX += point.x * weights[tap];
					totalY += point.y * weights[tap];
				}
				averaged[local].x = totalX;
				averaged[local].y = totalY;
			}
			return averaged;
		};
		let current = samples.slice(start, end + 1).map((sample) => ({ ...sample }));
		for (let round = 0; round < 2; round++) {
			const average = gaussianAverage(current);
			const next = current.map((sample, local) => ({
				...sample,
				x: local === 0 || local === current.length - 1 ? sample.x : sample.x + lambda * (average[local].x - sample.x),
				y: local === 0 || local === current.length - 1 ? sample.y : sample.y + lambda * (average[local].y - sample.y),
			}));
			const average2 = gaussianAverage(next);
			for (let local = 1; local < next.length - 1; local++) {
				next[local].x -= mu * (average2[local].x - next[local].x);
				next[local].y -= mu * (average2[local].y - next[local].y);
			}
			current = next;
		}
		for (let local = 0; local < current.length; local++) result[start + local] = current[local];
	}
	return result;
}

function findCornersRange(
	points: readonly StrokePoint[],
	arc: readonly number[] | Float64Array,
	profile: V2BrushProfile,
	isFinal: boolean,
	rangeStart = 1,
): number[] {
	if (points.length < 3) return [];
	const start = Math.max(1, rangeStart);
	const threshold = Math.cos((profile.cornerAngleDeg * Math.PI) / 180);
	const evalStart = Math.min(points.length - 1, Math.max(1, start - 2));
	// Corner evaluation only needs the active tail and the immediately preceding
	// sample used by the zig-zag guard. Keeping these arrays bounded avoids a
	// full-stroke allocation for every incremental preview frame.
	const arrayStart = Math.max(0, evalStart - 1);
	const cosine = new Float64Array(points.length - arrayStart).fill(1);
	const cross = new Float64Array(points.length - arrayStart);
	const cosineAt = (index: number) => cosine[index - arrayStart];
	const crossAt = (index: number) => cross[index - arrayStart];
	for (let index = evalStart; index < points.length - 1; index++) {
		const before = Math.max(0, lowerBoundArc(arc, arc[index] - 4, 0, index) - 1);
		const after = Math.min(points.length - 1, lowerBoundArc(arc, arc[index] + 4, index + 1, points.length - 1));
		const inX = points[index].x - points[before].x;
		const inY = points[index].y - points[before].y;
		const outX = points[after].x - points[index].x;
		const outY = points[after].y - points[index].y;
		const inLength = Math.hypot(inX, inY);
		const outLength = Math.hypot(outX, outY);
		if (inLength < 1 || outLength < 1) continue;
		cosine[index - arrayStart] = (inX * outX + inY * outY) / (inLength * outLength);
		cross[index - arrayStart] = inX * outY - inY * outX;
	}
	const corners: number[] = [];
	for (let index = start; index < points.length - 1; index++) {
		if (cosineAt(index) > threshold) continue;
		const zigzag = [index - 1, index, index + 1].every((candidate) => candidate > 0 && candidate < points.length - 1 && cosineAt(candidate) <= threshold) && crossAt(index - 1) * crossAt(index) < 0 && crossAt(index) * crossAt(index + 1) < 0;
		if (zigzag) continue;
		if (!isFinal && arc[points.length - 1] - arc[index] < 6 && points[points.length - 1].timestamp - points[index].timestamp < 12) continue;
		corners.push(index);
	}
	const merged: number[] = [];
	let group: number[] = [];
	const appendGroup = () => {
		const first = group[0];
		const last = group[group.length - 1];
		const targetTime = (points[first].timestamp + points[last].timestamp) / 2;
		let selected = first;
		for (let candidate = first; candidate <= last; candidate++) {
			if (Math.abs(points[candidate].timestamp - targetTime) < Math.abs(points[selected].timestamp - targetTime)) selected = candidate;
		}
		merged.push(selected);
	};
	for (const candidate of corners) {
		if (group.length && arc[candidate] - arc[group[group.length - 1]] > 8) {
			appendGroup();
			group = [];
		}
		group.push(candidate);
	}
	if (group.length) appendGroup();
	return merged;
}

function splineSpan(points: readonly StrokePoint[], index: number, linear: boolean) {
	const [before, start, end, after] = [points[index - 2], points[index - 1], points[index], points[index + 1]];
	if (linear || !before || !after) return undefined;
	// Alpha = 0.5: the knot intervals are the square roots of chord lengths.
	const left = Math.sqrt(distance(before, start));
	const middle = Math.sqrt(distance(start, end));
	const right = Math.sqrt(distance(end, after));
	if (Math.min(left, middle, right) < 1e-6) return undefined;
	const coordinate = (axis: 'x' | 'y') => {
		const delta = end[axis] - start[axis];
		const startTangent = ((start[axis] - before[axis]) / left - (end[axis] - before[axis]) / (left + middle)) * middle + delta;
		const endTangent = ((after[axis] - end[axis]) / right - (after[axis] - start[axis]) / (middle + right)) * middle + delta;
		const quadratic = 3 * delta - 2 * startTangent - endTangent;
		const cubic = startTangent + endTangent - 2 * delta;
		return (t: number) => start[axis] + t * (startTangent + t * (quadratic + t * cubic));
	};
	const x = coordinate('x');
	const y = coordinate('y');
	return (t: number) => ({ x: x(t), y: y(t) });
}

function interpolatePoint(start: StrokePoint, end: StrokePoint, t: number, curve?: (t: number) => Pick<StrokePoint, 'x' | 'y'>): StrokePoint {
	return {
		...(curve?.(t) ?? { x: lerp(start.x, end.x, t), y: lerp(start.y, end.y, t) }),
		pressure: lerp(start.pressure, end.pressure, t),
		tiltX: lerp(start.tiltX, end.tiltX, t),
		tiltY: lerp(start.tiltY, end.tiltY, t),
		timestamp: lerp(start.timestamp, end.timestamp, t),
	};
}

/** The expanded contact path exists only after encountering a sparse span. */
class SubdividedPath {
	readonly ends: number[] = [];
	readonly durations: number[] = [];

	constructor(
		readonly points: StrokePoint[],
		readonly targets: StrokePoint[],
		readonly arc: number[],
	) {}

	endOf(rawIndex: number): number {
		return this.ends[rawIndex] ?? rawIndex;
	}

	rebuildTail(
		raw: readonly StrokePoint[], targets: readonly StrokePoint[], arc: readonly number[], corners: ReadonlySet<number>, start: number,
	): number {
		const startSample = this.endOf(start - 1) + 1;
		this.points.length = this.targets.length = this.arc.length = this.durations.length = startSample;
		for (let index = start; index < raw.length; index++) {
			if (index > 0) {
				const dt = normalizedDt(raw[index - 1], raw[index]);
				const length = arc[index] - arc[index - 1];
				if (isSparseSpan(length, dt) && !corners.has(index - 1) && !corners.has(index)) {
					const steps = Math.min(8, Math.max(Math.ceil(length / 4), Math.ceil(dt / 5)));
					const linear = corners.has(index - 2) || corners.has(index + 1);
					const rawCurve = splineSpan(raw, index, linear);
					const targetCurve = splineSpan(targets, index, linear);
					for (let step = 1; step < steps; step++) {
						const t = step / steps;
						this.durations[this.points.length] = dt / steps;
						this.points.push(interpolatePoint(raw[index - 1], raw[index], t, rawCurve));
						this.targets.push(interpolatePoint(targets[index - 1], targets[index], t, targetCurve));
						this.arc.push(lerp(arc[index - 1], arc[index], t));
					}
					// Preserve the raw spring clock, including sub-ms steps and clamped raw spans.
					this.durations[this.points.length] = dt / steps;
				}
			}
			this.ends[index] = this.points.length;
			this.points.push(raw[index]);
			this.targets.push(targets[index]);
			this.arc.push(arc[index]);
		}
		return startSample;
	}
}

function project(point: Pick<StrokePoint, 'x' | 'y'>, points: readonly StrokePoint[], startIndex: number, maxSegmentIndex: number) {
	if (points.length === 1) return { index: 0, t: 0, x: points[0].x, y: points[0].y,
		pressure: points[0].pressure, tiltX: points[0].tiltX, tiltY: points[0].tiltY };
	const upper = Math.min(maxSegmentIndex, points.length - 2);
	let bestIndex = Math.min(startIndex, upper);
	let bestT = 0;
	let bestDistance = Infinity;
	for (let index = bestIndex; index <= upper; index++) {
		const a = points[index];
		const b = points[index + 1];
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const t = clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / Math.max(1e-12, dx * dx + dy * dy), 0, 1);
		const d = Math.hypot(point.x - lerp(a.x, b.x, t), point.y - lerp(a.y, b.y, t));
		if (d < bestDistance) { bestDistance = d; bestIndex = index; bestT = t; }
	}
	const a = points[bestIndex];
	const b = points[Math.min(bestIndex + 1, points.length - 1)];
	return { index: bestIndex, t: bestT, x: lerp(a.x, b.x, bestT), y: lerp(a.y, b.y, bestT),
		pressure: lerp(a.pressure, b.pressure, bestT), tiltX: lerp(a.tiltX, b.tiltX, bestT), tiltY: lerp(a.tiltY, b.tiltY, bestT) };
}

function advanceSample(
	index: number,
	canonical: readonly StrokePoint[],
	targets: readonly StrokePoint[],
	cumulativeArc: readonly number[] | Float64Array,
	cornerSet: ReadonlySet<number>,
	brush: BrushPreset,
	omega: number,
	checkpoint: ModelerCheckpoint,
	durations?: readonly number[],
): { sample: ModeledSample; next: ModelerCheckpoint } {
	const raw = canonical[index];
	let state = { ...checkpoint.state };
	let segmentIndex = checkpoint.segmentIndex;
	const speedWindow = checkpoint.speedWindow.slice();
	let timestamp = checkpoint.timestamp;
	let dt = 0;

	if (index > 0) {
		dt = durations?.[index] ?? normalizedDt(canonical[index - 1], raw);
		timestamp += dt;
		const steps = Math.max(1, Math.min(16, Math.ceil(dt / H_MS)));
		for (let step = 1; step <= steps; step++) {
			const u = step / steps;
			const target = {
				x: lerp(targets[index - 1].x, targets[index].x, u),
				y: lerp(targets[index - 1].y, targets[index].y, u),
			};
			state = springStep(state, target, dt / steps, omega);
		}
	}

	const isCorner = cornerSet.has(index);
	if (isCorner) {
		state = modelEndPoint(state, raw, omega);
		segmentIndex = index;
	}

	const maxSegmentIndex = Math.min(index, Math.max(0, canonical.length - 2));
	const lookbackMs = Math.max(48, 6 / omega);
	let projectionStart = maxSegmentIndex;
	let elapsed = projectionStart < index ? dt : 0;
	while (projectionStart > segmentIndex) {
		// Match the spring clock, including its distance-based fallback for identical timestamps.
		elapsed += durations?.[projectionStart] ?? normalizedDt(canonical[projectionStart - 1], canonical[projectionStart]);
		if (elapsed > lookbackMs) break;
		projectionStart--;
	}
	const projection = project(state, canonical, projectionStart, maxSegmentIndex);
	segmentIndex = Math.max(segmentIndex, projection.index);

	if (index > 0) {
		const speed = distance(raw, canonical[index - 1]) / dt;
		speedWindow.push({ time: timestamp, speed, duration: dt });
		while (speedWindow.length > 1 && speedWindow[1].time < timestamp - 20) speedWindow.shift();
	}
	let weightedSpeed = 0;
	let speedDuration = 0;
	for (const entry of speedWindow) {
		const start = Math.max(timestamp - 20, entry.time - entry.duration);
		const weight = Math.max(0, entry.time - start);
		weightedSpeed += entry.speed * weight;
		speedDuration += weight;
	}
	const averageSpeed = speedDuration > 0 ? weightedSpeed / speedDuration : 0;
	const interp = averageSpeed <= 0.25 ? 1 : averageSpeed >= 0.85 ? 0.45 : lerp(1, 0.45, (averageSpeed - 0.25) / 0.6);

	let x = isCorner ? raw.x : lerp(projection.x, state.x, interp);
	let y = isCorner ? raw.y : lerp(projection.y, state.y, interp);
	if (brush.smoothing > 0.75 && brush.smoothing < 0.999 && !isCorner) {
		const amount = (brush.smoothing - 0.75) / 0.25;
		const blend = amount * amount * (3 - 2 * amount);
		const totalArc = cumulativeArc[cumulativeArc.length - 1];
		const fraction = totalArc === 0 ? index / Math.max(1, canonical.length - 1) : cumulativeArc[index] / totalArc;
		x = lerp(x, lerp(canonical[0].x, canonical.at(-1)!.x, fraction), blend);
		y = lerp(y, lerp(canonical[0].y, canonical.at(-1)!.y, fraction), blend);
	}

	const sample: ModeledSample = {
		...raw,
		rawX: raw.x,
		rawY: raw.y,
		x,
		y,
		pressure: projection.pressure,
		tiltX: projection.tiltX,
		tiltY: projection.tiltY,
		velocity: { x: state.vx, y: state.vy },
		...(isCorner ? { isCornerPin: true } : {}),
	};
	return { sample, next: { state, segmentIndex, speedWindow, timestamp } };
}

export function modelStrokeV2(points: readonly StrokePoint[], brush: BrushPreset, profile: V2BrushProfile,
	options: V2BuildOptions = {}): ModeledSample[] {
	if (brush.smoothing === 0) return points.map(canonicalizeStrokePoint);
	return StrokeModelerV2.modelBatch(points, brush, profile, options.isFinal !== false);
}

/** Display-only tail extension. It is applied after pressure and exit-speed analysis. */
export function predictStrokeEnd<T extends ModeledSample>(samples: readonly T[], smoothing: number): T[] {
	if (!samples.length || smoothing <= 0) return [...samples];
	const last = samples.at(-1)!;
	const tauMs = smoothingToTauMs(Math.min(smoothing, 0.75));
	const velocity = last.velocity ?? { x: 0, y: 0 };
	const target: StrokePoint = { ...last, x: last.rawX ?? last.x, y: last.rawY ?? last.y };
	const extra = modelEndSteps({ x: last.x, y: last.y, vx: velocity.x, vy: velocity.y }, target, 2 / tauMs, last);
	if (!extra.length) return [...samples];
	return [...samples, ...extra.map((step) => ({ ...last, ...step }))];
}

export class StrokeModelerV2 {
	private points: StrokePoint[] = [];
	private targets: StrokePoint[] = [];
	private cumulativeArc: number[] = [];
	private checkpoints: ModelerCheckpoint[] = [];
	private committed: ModeledSample[] = [];
	private frozenCorners = new Set<number>();
	private frozenCount = 0;
	private hasSparseSpan = false;
	private subdividedPath?: SubdividedPath;
	private finished = false;
	private readonly smoother: WobbleSmoother;
	private readonly omega: number;
	private readonly dirtyTailArc: number;

	constructor(private readonly brush: BrushPreset, private readonly profile: V2BrushProfile) {
		this.smoother = new WobbleSmoother(Math.min(brush.smoothing, 0.75));
		this.omega = brush.smoothing > 0 ? 2 / smoothingToTauMs(Math.min(brush.smoothing, 0.75)) : 0;
		this.dirtyTailArc = Math.max(brush.size * 5.5 + 16, 40);
	}

	static modelBatch(points: readonly StrokePoint[], brush: BrushPreset, profile: V2BrushProfile, isFinal: boolean): ModeledSample[] {
		const modeler = new StrokeModelerV2(brush, profile);
		modeler.appendPoints(points);
		modeler.recomputeTail(isFinal, false);
		return modeler.committed;
	}

	private recomputeTail(isFinal: boolean, incremental = true): void {
		const totalPoints = this.points.length;
		if (!totalPoints || this.brush.smoothing === 0) return;

		const highSmoothingBlend = this.brush.smoothing > 0.75 && this.brush.smoothing < 0.999;
		const rawStart = highSmoothingBlend ? 0 : this.frozenCount;
		const cornerScanStart = Math.max(1, rawStart);
		const tailCorners = findCornersRange(this.points, this.cumulativeArc, this.profile, isFinal, cornerScanStart);
		const activeCorners = new Set<number>();
		if (!highSmoothingBlend) {
			for (const c of this.frozenCorners) if (c < rawStart) activeCorners.add(c);
		}
		for (const c of tailCorners) activeCorners.add(c);
		// A single chord has no curve context. Keep its established contact cadence and nib dynamics.
		if (totalPoints > 2 && this.hasSparseSpan) {
			this.subdividedPath ??= new SubdividedPath(
				this.points.slice(0, rawStart),
				this.targets.slice(0, rawStart),
				this.cumulativeArc.slice(0, rawStart),
			);
		}
		const path = this.subdividedPath;
		const startFrom = path?.rebuildTail(this.points, this.targets, this.cumulativeArc, activeCorners, rawStart) ?? rawStart;
		const points = path?.points ?? this.points;
		const targets = path?.targets ?? this.targets;
		const arc = path?.arc ?? this.cumulativeArc;
		const sampleCorners = path ? new Set([...activeCorners].map((corner) => path.endOf(corner))) : activeCorners;

		let checkpoint: ModelerCheckpoint = startFrom === 0
			? {
				state: { x: this.targets[0].x, y: this.targets[0].y, vx: 0, vy: 0 },
				segmentIndex: 0,
				speedWindow: [],
				timestamp: this.points[0].timestamp,
			}
			: {
				state: { ...this.checkpoints[startFrom - 1].state },
				segmentIndex: this.checkpoints[startFrom - 1].segmentIndex,
				speedWindow: this.checkpoints[startFrom - 1].speedWindow.slice(),
				timestamp: this.checkpoints[startFrom - 1].timestamp,
			};

		this.committed.length = startFrom;
		this.checkpoints.length = startFrom;
		const checkpoints = incremental ? this.checkpoints : undefined;
		for (let index = startFrom; index < points.length; index++) {
			const step = advanceSample(
				index,
				points,
				targets,
				arc,
				sampleCorners,
				this.brush,
				this.omega,
				checkpoint,
				path?.durations,
			);
			this.committed.push(step.sample);
			checkpoints?.push(step.next);
			checkpoint = step.next;
		}

		if (incremental && !isFinal && !highSmoothingBlend) {
			const totalArc = this.cumulativeArc[totalPoints - 1];
			const freezeArcLimit = totalArc - (this.dirtyTailArc + 16);
			while (this.frozenCount < totalPoints - 2 && this.cumulativeArc[this.frozenCount] < freezeArcLimit) {
				// A spline also depends on whether its next control point becomes a corner.
				if (path && this.cumulativeArc[this.frozenCount + 1] > totalArc - 16) break;
				if (activeCorners.has(this.frozenCount)) this.frozenCorners.add(this.frozenCount);
				this.frozenCount++;
			}
		}

		if (isFinal && this.committed.length) {
			const catchUp = modelEndSteps(checkpoint.state, this.points.at(-1)!, this.omega, this.committed.at(-1)!);
			for (const extra of catchUp) this.committed.push(extra);
			this.committed = fairModeledSpans(this.committed, this.brush, this.profile);
		}
	}

	feed(point: StrokePoint): void {
		this.feedBatch([point]);
	}

	/** Feed a coalesced pointer batch and rebuild the mutable tail once. */
	feedBatch(points: readonly StrokePoint[]): void {
		if (this.finished) throw new Error('Cannot feed a finished stroke modeler');
		if (!points.length) return;
		this.appendPoints(points);
		if (this.brush.smoothing > 0) {
			// Re-evaluate the mutable tail once per coalesced batch while retaining
			// the already frozen prefix.
			this.recomputeTail(false);
		}
	}

	private appendPoints(points: readonly StrokePoint[]): void {
		for (const point of points) {
			const raw = canonicalizeStrokePoint(point);
			if (!this.points.length) {
				this.points.push(raw);
				this.cumulativeArc.push(0);
				this.smoother.reset(raw);
				this.targets.push(raw);
				if (this.brush.smoothing === 0) this.committed.push({ ...raw, velocity: { x: 0, y: 0 } });
				continue;
			}
			const previous = this.points[this.points.length - 1];
			const dt = normalizedDt(previous, raw);
			const spanDistance = distance(previous, raw);
			this.points.push(raw);
			this.cumulativeArc.push(this.cumulativeArc[this.cumulativeArc.length - 1] + spanDistance);
			if (this.brush.smoothing === 0) {
				this.targets.push(raw);
				this.committed.push({ ...raw, velocity: { x: 0, y: 0 } });
			} else {
				this.targets.push(this.smoother.push(raw, dt));
				this.hasSparseSpan ||= isSparseSpan(spanDistance, dt);
			}
		}
	}

	getCommittedSamples(): readonly ModeledSample[] { return this.committed; }

	/** Number of contact samples that can no longer change during preview. */
	getFrozenCount(): number { return (this.subdividedPath?.endOf(this.frozenCount - 1) ?? this.frozenCount - 1) + 1; }

	getPreviewSamples(): readonly ModeledSample[] {
		return this.committed;
	}

	finish(): readonly ModeledSample[] {
		if (this.finished) return this.committed;
		this.finished = true;
		if (this.brush.smoothing === 0) return this.committed;
		this.recomputeTail(true);
		return this.committed;
	}
}
