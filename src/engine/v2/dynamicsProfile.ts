import type { BrushPreset } from "../../types/ink";
import { applyPressureCurve, resolveSimulatePressure } from "../pressure";
import { minimumV2DotRadius } from "./profiles";
import type {
	ModeledSample,
	V2BrushProfile,
	V2BuildOptions,
	V2OutlineSample,
} from "./types";

const clampUnit = (value: number) => Math.min(1, Math.max(0, value));
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
const smoothstep = (a: number, b: number, value: number) => {
	const u = clampUnit((value - a) / (b - a));
	return u * u * (3 - 2 * u);
};
const distance = (a: ModeledSample, b: ModeledSample) =>
	Math.hypot(a.x - b.x, a.y - b.y);
const median = (values: number[]) => {
	if (!values.length) return 0;
	values.sort((a, b) => a - b);
	const middle = Math.floor(values.length / 2);
	return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
};
const shapePressure = (curved: number, contrast: number) => {
	if (contrast <= 0.01) return curved;
	const centered = (clampUnit(curved) - 0.5) * 2;
	return 0.5 + (0.5 * Math.tanh(centered * contrast)) / Math.tanh(contrast);
};

export interface DynamicsProfile {
	samples: V2OutlineSample[];
	flickStrength: number;
	exitVelocity: number;
	taperLength: number;
	dotWeight: number;
}

/**
 * Canvas excludes pointerup by event type. Historical points have no event tag,
 * so a delayed coincident sample or a tiny move with zero release pressure is
 * the evidence available for dropping a synthetic lift.
 */
export function trimStationaryTail<T extends ModeledSample>(
	points: readonly T[],
): readonly T[] {
	let end = points.length;
	while (end > 1) {
		const point = points[end - 1];
		const previous = points[end - 2];
		if (point.isCornerPin || point.isEndCatchUp || point.timestamp <= previous.timestamp) break;
		const travel = distance(point, previous);
		const isStationary = travel === 0 && point.pressure <= previous.pressure;
		const isRelease =
			travel < 0.25 && point.pressure === 0 && previous.pressure > 0;
		if (!isStationary && !isRelease) break;
		end--;
	}
	return end === points.length ? points : points.slice(0, end);
}

function measureStroke(samples: readonly ModeledSample[]) {
	const arc = new Float64Array(samples.length);
	const time = new Float64Array(samples.length);
	for (let index = 1; index < samples.length; index++) {
		const current = samples[index];
		const previous = samples[index - 1];
		const travel = distance(current, previous);
		const dt = current.timestamp - previous.timestamp;
		arc[index] = arc[index - 1] + travel;
		// Missing or repeated timestamps are common in legacy strokes.
		time[index] =
			time[index - 1] +
			(dt > 0 && Number.isFinite(dt) ? dt : Math.max(1, travel / 0.35));
	}
	return { arc, time };
}

function smoothPressures(
	samples: readonly ModeledSample[],
	time: Float64Array,
): Float64Array {
	return Float64Array.from(samples, (_, index) => {
		let total = 0;
		let weighted = 0;
		const last = Math.min(samples.length - 1, index + 6);
		for (let neighbor = Math.max(0, index - 6); neighbor <= last; neighbor++) {
			const dt = (time[neighbor] - time[index]) / 16;
			const weight = Math.exp(-0.5 * dt * dt);
			total += weight;
			weighted += weight * samples[neighbor].pressure;
		}
		return weighted / total;
	});
}

function startVelocity(
	samples: readonly ModeledSample[],
	arc: Float64Array,
	time: Float64Array,
): number {
	if (samples.length < 2) return 0.25;
	let end = 1;
	while (end < samples.length - 1 && arc[end] < 10 && time[end] < 24) end++;
	const before = end - 1;
	const span = time[end] - time[before];
	const travel = arc[end] - arc[before];
	const fraction = Math.min(
		1,
		(24 - time[before]) / span,
		travel > 0 ? (10 - arc[before]) / travel : 1,
	);
	const x = lerp(samples[before].x, samples[end].x, fraction);
	const y = lerp(samples[before].y, samples[end].y, fraction);
	return (
		Math.hypot(x - samples[0].x, y - samples[0].y) /
		(time[before] + span * fraction)
	);
}

function exitMotion(
	samples: readonly ModeledSample[],
	arc: Float64Array,
	time: Float64Array,
	pressure: Float64Array,
) {
	let end = samples.length - 1;
	while (end > 0 && samples[end].isEndCatchUp) end--;
	const lastContactIdx = end;
	let index = end;
	// Skip coincident samples for the point budget while retaining genuine elapsed time.
	let distinctSamples = 1;
	while (
		index > 0 &&
		distinctSamples < 12 &&
		arc[end] - arc[index] < 32 &&
		(distinctSamples < 3 || time[end] - time[index] < 36)
	) {
		if (arc[index] > arc[index - 1]) distinctSamples++;
		index--;
	}
	if (index === end) return { velocity: 0, dpDt: 0, rawDpDt: 0, lastContactIdx };

	const next = index + 1;
	const span = time[next] - time[index];
	const travel = arc[next] - arc[index];
	// Interpolate an endpoint at the arc limit. Time is relaxed for sparse inputs
	// so two or three contact samples can still describe their direction of motion.
	const arcFraction = travel > 0 ? (arc[end] - arc[index] - 32) / travel : 0;
	const timeFraction =
		distinctSamples > 3 ? (time[end] - time[index] - 36) / span : 0;
	const fraction = clampUnit(Math.max(arcFraction, timeFraction));
	const duration = time[end] - lerp(time[index], time[next], fraction);
	if (duration <= 0) return { velocity: 0, dpDt: 0, rawDpDt: 0, lastContactIdx };

	const startX = lerp(samples[index].x, samples[next].x, fraction);
	const startY = lerp(samples[index].y, samples[next].y, fraction);
	const chord = Math.hypot(samples[end].x - startX, samples[end].y - startY);
	const path = arc[end] - lerp(arc[index], arc[next], fraction);
	return {
		velocity: (0.7 * chord + 0.3 * path) / duration,
		dpDt:
			(pressure[end] - lerp(pressure[index], pressure[next], fraction)) /
			duration,
		rawDpDt:
			(samples[end].pressure - lerp(samples[index].pressure, samples[next].pressure, fraction)) /
			duration,
		lastContactIdx,
	};
}

function pressureDiameter(
	size: number,
	profile: V2BrushProfile,
	pressure: number,
): number {
	return (
		size *
		profile.baseScale *
		(1 + profile.thinning * (2 * pressure - 1))
	);
}

export function buildDynamicsProfile(
	input: readonly ModeledSample[],
	brush: BrushPreset,
	profile: V2BrushProfile,
	pressureGamma: number,
	options: Pick<V2BuildOptions, "pointerType" | "simulatePressure"> = {},
): DynamicsProfile {
	const samples = trimStationaryTail(input);
	if (!samples.length) {
		return {
			samples: [],
			flickStrength: 0,
			exitVelocity: 0,
			taperLength: 0,
			dotWeight: 0,
		};
	}

	const { arc, time } = measureStroke(samples);
	const size = brush.size;
	const dotLength = Math.max(3, 1.6 * size);
	const blendLength = Math.max(4.8, 2.6 * size);
	const length = arc[arc.length - 1];
	const dotWeight = 1 - smoothstep(dotLength, blendLength, length);
	const first = samples[0];
	let dot = first;
	let dotRadius = 0;
	if (dotWeight > 0) {
		const last = samples[samples.length - 1];
		let peak = 0.48;
		for (const sample of samples) peak = Math.max(peak, sample.pressure);
		dotRadius = Math.max(
			minimumV2DotRadius(size, profile),
			pressureDiameter(size, profile, applyPressureCurve(peak, pressureGamma)) /
				2,
		);
		dot = { ...first, x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
	}

	const pressure = smoothPressures(samples, time);
	const speedSegments: number[] = [];
	for (let index = 1; index < samples.length; index++) {
		const midpointArc = (arc[index] + arc[index - 1]) / 2;
		if (midpointArc >= length * 0.2 && midpointArc <= length * 0.8) {
		speedSegments.push((arc[index] - arc[index - 1]) / Math.max(1e-6, time[index] - time[index - 1]));
		}
	}
	const medianSpeed = Math.min(0.45, Math.max(0.06, median(speedSegments)));
	const simulate =
		options.simulatePressure ??
		resolveSimulatePressure(samples, options.pointerType);
	const { velocity: exitVelocity, rawDpDt, lastContactIdx } = exitMotion(
		samples,
		arc,
		time,
		pressure,
	);
	if (dotWeight === 1) {
		return {
			samples: [{ ...dot, radius: dotRadius }],
			flickStrength: 0,
			exitVelocity,
			taperLength: 0,
			dotWeight,
		};
	}

	const sizeFactor = Math.min(1.8, Math.max(0.42, Math.pow(size / 2.8, 0.72)));
	const vStopScaled = profile.vStop * sizeFactor;
	const vFlickScaled = profile.vFlick * sizeFactor;
	const contactLength = arc[lastContactIdx];
	const midPressure = median(samples
		.filter((_, index) => index <= lastContactIdx && arc[index] >= contactLength * 0.25 && arc[index] <= contactLength * 0.75)
		.map((sample) => sample.pressure));
	const rawEndPressure = samples[lastContactIdx].pressure;
	const rawPDrop = Math.max(0, midPressure - rawEndPressure);
	const relExit = medianSpeed > 0.02 ? exitVelocity / medianSpeed : 1;
	const deadStop = relExit < 0.42 || exitVelocity < 0.042 * sizeFactor;
	const releaseEvidence = !simulate && !deadStop && (rawDpDt < -0.0035 || rawPDrop > 0.14);
	const pressureLift = smoothstep(0.0035, 0.012, -rawDpDt);
	const dropLift = smoothstep(0.14, 0.40, rawPDrop);
	const motionLift = smoothstep(0.42, 0.90, relExit) *
		smoothstep(0.042 * sizeFactor, 0.11 * sizeFactor, exitVelocity);
	const liftFlick = releaseEvidence
		? profile.liftFlickGain * Math.max(pressureLift, dropLift) * motionLift
		: 0;
	const releaseAssist = releaseEvidence ? 1 + 0.55 * liftFlick : 1;
	const effectiveExit = exitVelocity * releaseAssist;
	const speedFlick = smoothstep(vStopScaled, vFlickScaled, effectiveExit);
	const flickStrength = clampUnit(Math.max(speedFlick, liftFlick)) * (1 - dotWeight);
	const taperLength =
		flickStrength *
		Math.min(
			length * 0.40,
			Math.max(
				size * profile.minExitWidths,
				Math.min(
					size * profile.maxExitWidths,
					effectiveExit * profile.exitVelocitySpanMs,
				),
			),
		);
	const tipRatio = lerp(1, profile.minTipRatio, flickStrength);

	const initialSpeed = startVelocity(samples, arc, time);
	const initialRelativeSpeed = initialSpeed / Math.max(0.5, sizeFactor);
	const slowness = 1 - smoothstep(0.06, 0.32, initialRelativeSpeed);
	const entryRatio = lerp(profile.entryFast, profile.entrySlow, slowness);
	const entryLength = Math.min(8, Math.max(2.2, size * profile.entryWidths));
	const entryArcLimit = Math.min(length * 0.30, Math.max(8, size * 4));
	const entryAnchorPressure = Math.max(0.08, ...Array.from(pressure).filter((_, index) => arc[index] <= entryArcLimit));
	const entryPressureEnabled = !simulate && entryAnchorPressure > 0.24;
	const swellGain = profile.entryAccent * slowness * (1 - dotWeight) * smoothstep(0.22, 0.52, entryAnchorPressure);
	const minimumBodyDiameter = Math.max(size * profile.minBodyRatio, 0.85);

	const outlinedSamples = samples.map((sample, index): V2OutlineSample => {
		const speed = sample.velocity
			? Math.hypot(sample.velocity.x, sample.velocity.y)
			: index === 0
				? initialSpeed
				: (arc[index] - arc[index - 1]) / (time[index] - time[index - 1]);
		const speedBias = (medianSpeed - speed) / (medianSpeed + speed + 1e-6);
		const curved = simulate
			? 0
			: applyPressureCurve(pressure[index], pressureGamma);
		const shaped = shapePressure(curved, profile.pressureContrast);
		let effectivePressure = clampUnit(
			simulate
				? 0.52 + speedBias * profile.simulatedVelocityGain
				: shaped +
						speedBias * profile.velocityCoupling * 4 * shaped * (1 - shaped),
		);
		const entryU = clampUnit(arc[index] / entryLength);
		if (entryPressureEnabled && arc[index] <= entryLength) {
			const recovery = 1 - (1 - entryU) * (1 - entryU);
			const anchoredPressure = entryAnchorPressure * lerp(0.86, 1, recovery);
			effectivePressure = lerp(effectivePressure, anchoredPressure, 1 - recovery);
		}
		const bodyRadius =
			Math.max(
				pressureDiameter(size, profile, effectivePressure),
				minimumBodyDiameter,
			) / 2;

		const u = entryU;
		const swell = swellGain * Math.sin(Math.PI * u);
		const attackScale =
			lerp(entryRatio, 1, 1 - (1 - u) * (1 - u)) * (1 + swell);
		const remaining = length - arc[index];
		const releaseScale =
			remaining < taperLength
				? lerp(
						tipRatio,
						1,
						Math.pow(remaining / taperLength, profile.exitExponent),
					)
				: 1;
		return {
			...sample,
			x: lerp(sample.x, dot.x, dotWeight),
			y: lerp(sample.y, dot.y, dotWeight),
			radius: lerp(
				bodyRadius * attackScale * releaseScale,
				dotRadius,
				dotWeight,
			),
		};
	});
	return {
		samples: outlinedSamples,
		flickStrength,
		exitVelocity,
		taperLength,
		dotWeight,
	};
}
