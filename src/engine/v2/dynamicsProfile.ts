import type { BrushPreset } from "../../types/ink";
import { applyPressureCurve } from "../pressure";
import { minimumV2DotRadius, v2CatchUpArcLimit } from "./profiles";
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
const response = (dt: number, tau: number) => -Math.expm1(-dt / tau);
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

const noExit = { flickStrength: 0, exitVelocity: 0, taperLength: 0 };

export interface DynamicsCheckpoint {
	count: number;
	previous: ModeledSample | undefined;
	lastSample: ModeledSample;
	arc: number;
	contactArc: number;
	contactCount: number;
	dotWeight: number;
	hasRealPressure: boolean;
	simulatedWeight: number;
	pressure: number;
	pressureBaseline: number;
	speedEma: number;
	startSpeed: number | undefined;
	exitVelocity: number;
	releaseRate: number;
	tailArc: number;
	lastContactRadius: number;
	exit: typeof noExit | undefined;
}

interface DynamicsContinuation {
	checkpoint?: DynamicsCheckpoint;
	frozenCount: number;
}

/**
 * With a continuation, input and output cover the suffix after checkpoint.count.
 * Advance the continuation only through the immutable prefix ending at frozenCount.
 */
export function buildDynamicsProfile(
	input: readonly ModeledSample[],
	brush: BrushPreset,
	profile: V2BrushProfile,
	pressureGamma: number,
	options: Pick<V2BuildOptions, "pointerType" | "simulatePressure"> = {},
	continuation?: DynamicsContinuation,
): DynamicsProfile {
	const samples: V2OutlineSample[] = [];
	const checkpoint = continuation?.checkpoint;
	if (!input.length && !checkpoint) return { samples, ...noExit, dotWeight: 0 };

	const size = brush.size;
	const sizeFactor = Math.min(1.8, Math.max(0.42, (size / 2.8) ** 0.72));
	const vStop = profile.vStop * sizeFactor;
	const vFlick = profile.vFlick * sizeFactor;
	const entryLength = Math.min(8, Math.max(2.2, size * profile.entryWidths));
	const minimumBodyDiameter = Math.max(size * profile.minBodyRatio, 0.85);
	const dotRadius = minimumV2DotRadius(size, profile);
	const simulate = options.simulatePressure ??
		(options.pointerType === "mouse" ? true : undefined);

	let {
		previous, arc, contactArc, contactCount, dotWeight, hasRealPressure,
		simulatedWeight, pressure, pressureBaseline, speedEma, startSpeed,
		exitVelocity, releaseRate, tailArc, lastContactRadius, exit,
	} = checkpoint ?? {
		previous: undefined,
		arc: 0,
		contactArc: 0,
		contactCount: 0,
		dotWeight: 0,
		hasRealPressure: false,
		simulatedWeight: 0,
		pressure: input[0].contactPressure ?? input[0].pressure,
		pressureBaseline: input[0].contactPressure ?? input[0].pressure,
		speedEma: vStop,
		startSpeed: undefined,
		exitVelocity: 0,
		releaseRate: 0,
		tailArc: 0,
		lastContactRadius: 0,
		exit: undefined,
	};

	const from = checkpoint?.count ?? 0;
	const checkpointAt = continuation ? continuation.frozenCount - from : 0;
	function saveCheckpoint(index: number) {
		continuation!.checkpoint = {
			count: from + index, previous, lastSample: input[index - 1], arc, contactArc,
			contactCount, dotWeight, hasRealPressure, simulatedWeight, pressure, pressureBaseline,
			speedEma, startSpeed, exitVelocity, releaseRate, tailArc, lastContactRadius, exit,
		};
	}

	function measureExit() {
		const relativeExit = exitVelocity / (speedEma + 1e-6);
		const motion = smoothstep(0.42, 0.90, relativeExit) *
			smoothstep(0.042 * sizeFactor, 0.11 * sizeFactor, exitVelocity);
		const lift = profile.liftFlickGain * (1 - simulatedWeight) * motion * Math.max(
			smoothstep(0.0035, 0.012, -releaseRate),
			smoothstep(0.14, 0.40, pressureBaseline - pressure),
		);
		const effectiveExit = exitVelocity * (1 + 0.55 * lift);
		const flickStrength = Math.max(lift, smoothstep(vStop, vFlick, effectiveExit)) *
			(1 - dotWeight);
		const taperLength = flickStrength * Math.min(
			v2CatchUpArcLimit(size),
			arc * 0.40,
			Math.max(size * profile.minExitWidths, Math.min(
				size * profile.maxExitWidths,
				effectiveExit * profile.exitVelocitySpanMs,
			)),
		);
		return { flickStrength, exitVelocity, taperLength };
	}

	for (let index = 0; index < input.length; index++) {
		if (index > 0 && index === checkpointAt) saveCheckpoint(index);
		const sample = input[index];
		if (sample.isEndCatchUp && previous) {
			exit ??= measureExit();
			tailArc += distance(samples[samples.length - 1] ?? checkpoint?.lastSample ?? previous, sample);
			const u = exit.taperLength > 0
				? smoothstep(0, exit.taperLength, tailArc) ** profile.exitExponent
				: 0;
			// The extension shares the last contact radius at its base.
			const radius = lastContactRadius * lerp(1, profile.minTipRatio, u * exit.flickStrength);
			samples.push({ ...sample, radius });
			continue;
		}

		const travel = previous ? distance(previous, sample) : 0;
		const contactTravel = previous ? Math.hypot(
			(sample.rawX ?? sample.x) - (previous.rawX ?? previous.x),
			(sample.rawY ?? sample.y) - (previous.rawY ?? previous.y),
		) : 0;
		const elapsed = previous ? sample.timestamp - previous.timestamp : 0;
		// Older strokes can have missing or repeated timestamps.
		const dt = elapsed > 0 && Number.isFinite(elapsed)
			? elapsed
			: Math.max(1, contactTravel / 0.35);
		const contactSpeed = contactTravel / dt;
		const rawPressure = sample.contactPressure ?? sample.pressure;
		const speed = previous ? (
			sample.velocity ? Math.hypot(sample.velocity.x, sample.velocity.y) : contactSpeed
		) : speedEma;
		if (previous) {
			const priorPressure = pressure;
			pressure = lerp(pressure, rawPressure, response(dt, 14));
			pressureBaseline = lerp(pressureBaseline, pressure, response(dt, 80));
			releaseRate = lerp(releaseRate, (pressure - priorPressure) / dt, response(dt, 18));
			exitVelocity = lerp(exitVelocity, contactSpeed, response(dt, 20));
			speedEma = lerp(speedEma, speed, response(dt, 65));
			if (contactTravel > 0) startSpeed ??= contactSpeed;
		}

		arc += travel;
		contactArc += contactTravel;
		if (sample.contactPressure !== null) {
			hasRealPressure ||= rawPressure !== 0 && rawPressure !== 0.5;
			contactCount++;
		}
		const simulated = simulate ?? (!hasRealPressure &&
			(options.pointerType !== "pen" || contactCount >= 6));
		simulatedWeight = previous
			? lerp(simulatedWeight, Number(simulated), response(dt, 20))
			: Number(simulated);

		const speedBias = (speedEma - speed) / (speedEma + speed + 1e-6);
		const shaped = shapePressure(applyPressureCurve(pressure, pressureGamma), profile.pressureContrast);
		const measured = shaped + speedBias * profile.velocityCoupling * 4 * shaped * (1 - shaped);
		const synthetic = 0.52 + speedBias * profile.simulatedVelocityGain;
		const effectivePressure = clampUnit(lerp(measured, synthetic, simulatedWeight));
		const bodyDiameter = size * profile.baseScale * (1 + profile.thinning * (2 * effectivePressure - 1));
		const entryU = clampUnit(arc / entryLength);
		const slowness = 1 - smoothstep(0.06, 0.32, (startSpeed ?? vStop) / Math.max(0.5, sizeFactor));
		const entryRatio = lerp(profile.entryFast, profile.entrySlow, slowness);
		const swell = profile.entryAccent * slowness * Math.sin(Math.PI * entryU);
		const attack = lerp(entryRatio, 1, 1 - (1 - entryU) ** 2) * (1 + swell);
		const bodyRadius = Math.max(bodyDiameter, minimumBodyDiameter) * attack / 2;

		// A small mark gets a round first footprint. Fade its radius floor forward
		// over the first few contacts and two pixels without relocating any center.
		dotWeight = (1 - smoothstep(0, 2, contactArc)) *
			(1 - smoothstep(1, 4, contactCount));
		const radius = lerp(bodyRadius, Math.max(bodyRadius, dotRadius), dotWeight);
		samples.push({ ...sample, radius });
		lastContactRadius = radius;
		previous = sample;
	}

	if (checkpointAt > 0 && checkpointAt === input.length) saveCheckpoint(input.length);
	return { samples, ...(exit ?? { ...measureExit(), taperLength: 0 }), dotWeight };
}
