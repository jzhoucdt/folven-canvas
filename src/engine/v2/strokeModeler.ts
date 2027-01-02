/*
 * Adapted from google/ink-stroke-modeler (Copyright 2022-2023 Google LLC)
 * and google/ink (Copyright 2024 Google LLC), licensed under Apache License 2.0.
 * Modifications: pure TypeScript port with critically damped closed-form
 * integration and CJK corner apex pin-and-split behavior.
 */
import type { BrushPreset, StrokePoint } from '../../types/ink';
import { canonicalizeStrokePoint, smoothingToTauMs, v2CatchUpArcLimit } from './profiles';
import type { ModeledSample, V2BrushProfile, V2BuildOptions } from './types';

const H_MS = 2;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const lerp = (a: number, b: number, amount: number) => a + (b - a) * amount;
const distance = (a: Pick<StrokePoint, 'x' | 'y'>, b: Pick<StrokePoint, 'x' | 'y'>) => Math.hypot(a.x - b.x, a.y - b.y);
const isSparseSpan = (length: number, dt: number) => length > 8 || dt > 12;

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

interface ContactPosition {
	point: StrokePoint;
	arc: number;
	time: number;
}

const CORNER_ARC = 4;
const CORNER_TIME_MS = 8.33;
const cornerThresholdReached = (first: ContactPosition, last: ContactPosition) =>
	last.arc - first.arc >= CORNER_ARC || last.time - first.time >= CORNER_TIME_MS;

/** Follow the arrived polyline up to the first arc or time limit. */
function cornerProbe(contacts: readonly ContactPosition[], index: number, direction: -1 | 1, limit: ContactPosition) {
	let previous = contacts[index];
	for (let next = index + direction; next >= 0 && next < contacts.length; next += direction) {
		const current = contacts[next];
		const arc = Math.abs(current.arc - previous.arc);
		const time = Math.abs(current.time - previous.time);
		const fraction = Math.min(
			1,
			arc ? Math.abs(limit.arc - previous.arc) / arc : 1,
			time ? Math.abs(limit.time - previous.time) / time : 1,
		);
		if (fraction < 1) {
			return {
				x: lerp(previous.point.x, current.point.x, fraction),
				y: lerp(previous.point.y, current.point.y, fraction),
			};
		}
		previous = current;
		if (previous.arc === limit.arc || previous.time === limit.time) break;
	}
	return previous.point;
}

function measureTurn(contacts: readonly ContactPosition[], index: number, maxArc: number, maxTime: number) {
	const center = contacts[index];
	const before = cornerProbe(contacts, index, -1, {
		...center,
		arc: center.arc - CORNER_ARC,
		time: center.time - CORNER_TIME_MS,
	});
	const after = cornerProbe(contacts, index, 1, {
		...center,
		arc: Math.min(center.arc + CORNER_ARC, maxArc),
		time: Math.min(center.time + CORNER_TIME_MS, maxTime),
	});
	const inX = center.point.x - before.x;
	const inY = center.point.y - before.y;
	const outX = after.x - center.point.x;
	const outY = after.y - center.point.y;
	const lengthIn = Math.hypot(inX, inY);
	const lengthOut = Math.hypot(outX, outY);
	if (Math.min(lengthIn, lengthOut) < 0.75) return 1;
	return (inX * outX + inY * outY) / (lengthIn * lengthOut);
}

function findCorner(contacts: readonly ContactPosition[], index: number, lastCorner: number, threshold: number): boolean {
	if (index < 1 || index >= contacts.length - 1) return false;
	const here = contacts[index];
	if (lastCorner >= 0 && !cornerThresholdReached(contacts[lastCorner], here)) return false;
	const maxArc = here.arc + CORNER_ARC;
	const maxTime = here.time + CORNER_TIME_MS;
	const score = measureTurn(contacts, index, maxArc, maxTime);
	if (score > threshold) return false;
	// Compare local extrema inside this candidate's window, without growing a chain
	// of neighboring corners or revisiting any decision in the frozen prefix.
	for (let next = index + 1; next < contacts.length - 1; next++) {
		const contact = contacts[next];
		if (contact.arc >= maxArc || contact.time >= maxTime) break;
		// A small score difference is often just jitter around the same apex.
		if (measureTurn(contacts, next, maxArc, maxTime) < score - 0.06) return false;
	}
	return true;
}

const sampleSprings = new WeakMap<ModeledSample, SpringState>();

/** Append from the last contact's spring checkpoint, with an ink-space arc budget. */
export function predictStrokeEnd<T extends ModeledSample>(
	samples: readonly T[], brush: Pick<BrushPreset, 'size' | 'smoothing'>,
): T[] {
	return [...samples, ...predictStrokeEndTail(samples, brush)];
}

/** Return only the predicted extension so live rendering can reuse frozen contacts. */
export function predictStrokeEndTail<T extends ModeledSample>(
	samples: readonly T[], brush: Pick<BrushPreset, 'size' | 'smoothing'>,
): T[] {
	const last = samples.at(-1);
	if (!last || last.isEndCatchUp || brush.smoothing <= 0) return [];
	const target = { x: (last.rawX ?? last.x) - last.x, y: (last.rawY ?? last.y) - last.y };
	const gap = Math.hypot(target.x, target.y);
	const budget = v2CatchUpArcLimit(brush.size);
	if (gap < 0.08 || budget <= 0) return [];
	const omega = 2 / smoothingToTauMs(brush.smoothing);
	const checkpoint = sampleSprings.get(last);
	const tx = target.x / gap;
	const ty = target.y / gap;
	const vx = checkpoint?.vx ?? last.velocity?.x ?? 0;
	const vy = checkpoint?.vy ?? last.velocity?.y ?? 0;
	const speed = Math.hypot(vx, vy);
	const previous = samples.at(-2);
	const dx = previous ? last.x - previous.x : 0;
	const dy = previous ? last.y - previous.y : 0;
	const chord = Math.hypot(dx, dy);
	const tangentX = chord > 1e-6 ? dx / chord : speed > 0 ? vx / speed : tx;
	const tangentY = chord > 1e-6 ? dy / chord : speed > 0 ? vy / speed : ty;
	if (tangentX * tx + tangentY * ty <= 0) return [];
	// Projection can offset the emitted contact from the spring. Rebase its position
	// at that contact and carry its momentum along the visible contact tangent.
	const tangentSpeed = clamp(speed, 0.15 * omega * gap, omega * gap);
	let current = { x: 0, y: 0, vx: tangentSpeed * tangentX, vy: tangentSpeed * tangentY };
	let timestamp = last.timestamp;
	let traveled = 0;
	let emittedArc = 0;
	let emitted = last;
	const tail: T[] = [];
	const roundingMargin = Number.EPSILON * Math.max(1, Math.abs(last.x), Math.abs(last.y)) * 8;
	const arcLimit = Math.max(0, Math.min(budget, gap) - roundingMargin);
	for (let iteration = 0; iteration < 24 && traveled < arcLimit; iteration++) {
		const remaining = arcLimit - traveled;
		const h = Math.min(H_MS, 0.17 / Math.max(1e-6, Math.hypot(current.vx, current.vy), 0.4 * omega * distance(current, target)));
		const next = springStep(current, target, h, omega);
		const step = distance(current, next);
		if (step < 1e-6) break;
		const fraction = Math.min(1, remaining / step);
		current = {
			x: lerp(current.x, next.x, fraction),
			y: lerp(current.y, next.y, fraction),
			vx: lerp(current.vx, next.vx, fraction),
			vy: lerp(current.vy, next.vy, fraction),
		};
		timestamp += h * fraction;
		traveled += step * fraction;
		const x = last.x + current.x;
		const y = last.y + current.y;
		const travelFromEmitted = Math.hypot(x - emitted.x, y - emitted.y);
		const lastStep = fraction < 1 || distance(current, target) < 0.04 || iteration === 23;
		if (travelFromEmitted >= 0.24 || (lastStep && travelFromEmitted > 0.025)) {
			if (emittedArc + travelFromEmitted > budget) break;
			emittedArc += travelFromEmitted;
			emitted = {
				...last,
				x,
				y,
				timestamp,
				velocity: { x: current.vx, y: current.vy },
				contactPressure: undefined,
				isCornerPin: false,
				isEndCatchUp: true,
			};
			tail.push(emitted);
		}
		if (lastStep) break;
	}
	return tail;
}

function splineSpan(points: readonly StrokePoint[], index: number, outgoing?: Pick<StrokePoint, 'x' | 'y'>) {
	const [before, start, end] = [points[index - 2], points[index - 1], points[index]];
	if (!before || !outgoing) return undefined;
	const left = distance(before, start);
	const middle = distance(start, end);
	const right = Math.hypot(outgoing.x, outgoing.y);
	if (Math.min(left, middle, right) < 1e-6) return undefined;
	const incomingWeight = 0.5 * Math.min(1, left / 0.8);
	const outgoingWeight = 0.5 * Math.min(1, right / 0.8);
	const coordinate = (axis: 'x' | 'y') => {
		const delta = end[axis] - start[axis];
		const incoming = (start[axis] - before[axis]) * (middle / left);
		const next = outgoing[axis] * (middle / right);
		const startTangent = lerp(delta, incoming, incomingWeight);
		const endTangent = lerp(delta, next, outgoingWeight);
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

function project(point: Pick<StrokePoint, 'x' | 'y'>, points: readonly StrokePoint[], startIndex: number, maxSegmentIndex: number) {
	if (maxSegmentIndex < 0) return { index: 0, t: 0, x: points[0].x, y: points[0].y,
		pressure: points[0].pressure, tiltX: points[0].tiltX, tiltY: points[0].tiltY };
	let bestIndex = startIndex;
	let bestT = 0;
	let bestDistance = Infinity;
	for (let index = bestIndex; index <= maxSegmentIndex; index++) {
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
	durations: readonly number[],
	isCorner: boolean,
	isRawContact: boolean,
	omega: number,
	checkpoint: ModelerCheckpoint,
): { sample: ModeledSample; next: ModelerCheckpoint } {
	const raw = canonical[index];
	let state = { ...checkpoint.state };
	let segmentIndex = checkpoint.segmentIndex;
	const speedWindow = checkpoint.speedWindow.slice();
	let timestamp = checkpoint.timestamp;
	let dt = 0;

	if (index > 0) {
		dt = durations[index];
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

	if (isCorner) state = { x: raw.x, y: raw.y, vx: 0, vy: 0 };

	// Never project onto an incoming span that has not reached this sample. The
	// bounded lookback follows spring lag without searching old stroke crossings.
	const maxSegmentIndex = index - 1;
	const lookbackMs = Math.min(80, Math.max(48, 6 / omega));
	let projectionStart = Math.max(0, maxSegmentIndex);
	let elapsed = dt;
	while (projectionStart > segmentIndex && projectionStart > maxSegmentIndex - 23) {
		elapsed += durations[projectionStart];
		if (elapsed > lookbackMs) break;
		projectionStart--;
	}
	const projection = project(state, canonical, projectionStart, maxSegmentIndex);
	segmentIndex = isCorner ? index : Math.max(segmentIndex, projection.index);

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

	const sample: ModeledSample = {
		...raw,
		rawX: raw.x,
		rawY: raw.y,
		x: isCorner ? raw.x : lerp(projection.x, state.x, interp),
		y: isCorner ? raw.y : lerp(projection.y, state.y, interp),
		pressure: projection.pressure,
		tiltX: projection.tiltX,
		tiltY: projection.tiltY,
		velocity: { x: state.vx, y: state.vy },
		contactPressure: isRawContact ? raw.pressure : null,
		...(isCorner ? { isCornerPin: true } : {}),
	};
	return { sample, next: { state, segmentIndex, speedWindow, timestamp } };
}

export function modelStrokeV2(points: readonly StrokePoint[], brush: BrushPreset, profile: V2BrushProfile,
	_options: V2BuildOptions = {}): ModeledSample[] {
	const modeler = new StrokeModelerV2(brush, profile);
	for (const point of points) modeler.feed(point);
	return modeler.finish().slice();
}

export class StrokeModelerV2 {
	private readonly raw: StrokePoint[] = [];
	private readonly targets: StrokePoint[] = [];
	private readonly contacts: ContactPosition[] = [];
	private readonly path: StrokePoint[] = [];
	private readonly pathTargets: StrokePoint[] = [];
	private readonly durations: number[] = [];
	private readonly rawEnds: number[] = [];
	private readonly checkpoints: ModelerCheckpoint[] = [];
	private readonly committed: ModeledSample[] = [];
	private readonly corners = new Set<number>();
	private rawFrozenCount = 0;
	private frozenCount = 0;
	private lastFrozenCorner = -1;
	private preview?: ModeledSample[];
	private finished = false;
	private readonly smoother: WobbleSmoother;
	private readonly omega: number;
	private readonly cornerThreshold: number;

	constructor(private readonly brush: BrushPreset, profile: V2BrushProfile, private readonly inputCanonical = false) {
		this.smoother = new WobbleSmoother(Math.min(brush.smoothing, 0.75));
		this.omega = brush.smoothing > 0 ? 2 / smoothingToTauMs(brush.smoothing) : 0;
		this.cornerThreshold = Math.cos((profile.cornerAngleDeg * Math.PI) / 180);
	}

	private rebuildActiveContacts(): void {
		const start = this.rawFrozenCount;
		let lastCorner = this.lastFrozenCorner;
		for (let index = start; index < this.raw.length; index++) {
			this.corners.delete(index);
			if (findCorner(this.contacts, index, lastCorner, this.cornerThreshold)) {
				this.corners.add(index);
				lastCorner = index;
			}
		}

		const from = this.frozenCount;
		this.path.length = this.pathTargets.length = this.durations.length = from;
		this.checkpoints.length = this.committed.length = from;
		let checkpoint = this.checkpoints[from - 1] ?? {
			state: { x: this.raw[0].x, y: this.raw[0].y, vx: 0, vy: 0 },
			segmentIndex: 0,
			speedWindow: [],
			timestamp: this.raw[0].timestamp,
		};
		for (let index = start; index < this.raw.length; index++) {
			const raw = this.raw[index];
			const target = this.targets[index];
			if (index > 0) {
				const previous = this.raw[index - 1];
				const dt = normalizedDt(previous, raw);
				const length = distance(previous, raw);
				const sparse = this.raw.length > 2 && isSparseSpan(length, dt);
				const count = sparse ? Math.min(8, Math.max(Math.ceil(length / 4), Math.ceil(dt / 5))) : 1;
				const linear = this.corners.has(index - 2) || this.corners.has(index - 1) || this.corners.has(index);
				const after = this.contacts[index + 1];
				const contact = this.contacts[index];
				// The outgoing control uses only the chord within the corner window.
				let outgoing: Pick<StrokePoint, 'x' | 'y'> | undefined;
				if (sparse && !linear && after) {
					const fraction = Math.min(1, CORNER_ARC / (after.arc - contact.arc), CORNER_TIME_MS / (after.time - contact.time));
					outgoing = { x: (after.point.x - raw.x) * fraction, y: (after.point.y - raw.y) * fraction };
				}
				const rawCurve = splineSpan(this.raw, index, outgoing);
				const targetCurve = splineSpan(this.targets, index, outgoing);
				for (let step = 1; step < count; step++) {
					const t = step / count;
					this.path.push(interpolatePoint(previous, raw, t, rawCurve));
					this.pathTargets.push(interpolatePoint(this.targets[index - 1], target, t, targetCurve));
					this.durations.push(dt / count);
				}
				this.durations.push(dt / count);
			} else {
				this.durations.push(0);
			}
			this.rawEnds[index] = this.path.length;
			this.path.push(raw);
			this.pathTargets.push(target);
			for (let sampleIndex = this.committed.length; sampleIndex < this.path.length; sampleIndex++) {
				const isRaw = sampleIndex === this.rawEnds[index];
				const step = advanceSample(sampleIndex, this.path, this.pathTargets, this.durations,
					isRaw && this.corners.has(index), isRaw, this.omega, checkpoint);
				this.committed.push(step.sample);
				this.checkpoints.push(step.next);
				sampleSprings.set(step.sample, step.next.state);
				checkpoint = step.next;
			}
		}

		const lastRaw = this.raw.length - 1;
		while (this.rawFrozenCount < lastRaw &&
			cornerThresholdReached(this.contacts[this.rawFrozenCount], this.contacts[lastRaw])) {
			if (this.corners.has(this.rawFrozenCount)) this.lastFrozenCorner = this.rawFrozenCount;
			this.frozenCount = this.rawEnds[this.rawFrozenCount] + 1;
			this.rawFrozenCount++;
		}
	}

	feed(point: StrokePoint): void {
		if (this.finished) throw new Error('Cannot feed a finished stroke modeler');
		const raw = this.inputCanonical ? point : canonicalizeStrokePoint(point);
		const previous = this.raw.at(-1);
		const dt = previous ? normalizedDt(previous, raw) : 0;
		const rawDt = previous ? raw.timestamp - previous.timestamp : 0;
		this.raw.push(raw);
		this.preview = undefined;
		if (this.omega === 0) {
			const elapsed = rawDt > 0 ? rawDt : dt;
			const x = previous ? (raw.x - previous.x) / elapsed : 0;
			const y = previous ? (raw.y - previous.y) / elapsed : 0;
			this.committed.push({ ...raw, rawX: raw.x, rawY: raw.y, contactPressure: raw.pressure, velocity: { x, y } });
			this.frozenCount++;
			return;
		}

		const last = this.contacts.at(-1);
		this.contacts.push({
			point: raw,
			arc: last ? last.arc + distance(last.point, raw) : 0,
			time: last ? last.time + (rawDt > 0 ? rawDt : dt) : 0,
		});
		this.targets.push(this.smoother.push(raw, dt));
		this.rebuildActiveContacts();
	}

	/** Process coalesced points in exactly the same order as standalone events. */
	feedBatch(points: readonly StrokePoint[]): void {
		if (this.finished) throw new Error('Cannot feed a finished stroke modeler');
		for (const point of points) this.feed(point);
	}

	getCommittedSamples(): readonly ModeledSample[] { return this.committed; }

	/** All contact samples below this index retain their geometry and dynamics. */
	getFrozenCount(): number { return this.frozenCount; }

	getPreviewSamples(): readonly ModeledSample[] {
		this.preview ??= predictStrokeEnd(this.committed, this.brush);
		return this.preview;
	}

	finish(): readonly ModeledSample[] {
		this.finished = true;
		this.frozenCount = this.committed.length;
		return this.getPreviewSamples();
	}
}
