import type { StrokePoint } from "../../types/ink";
import type { V2BrushProfile } from "./types";

export const PX_PER_MM = 96 / 25.4;
export const DP_PER_MM = 160 / 25.4;

const pxPerMs = (mmPerSec: number) => (mmPerSec * PX_PER_MM) / 1000;

export const V2_BRUSH_PROFILES = {
	fountain: {
		aspect: 0.40,
		nibAngleDeg: -23,
		baseScale: 1.38,
		thinning: 0.68,
		pressureContrast: 2.15,
		minBodyRatio: 0.28,
		velocityCoupling: 0.18,
		simulatedVelocityGain: 0.32,
		entrySlow: 1.06,
		entryFast: 0.64,
		entryWidths: 2.6,
		entryAccent: 0.22,
		liftFlickGain: 1.0,
		fairingStrength: 0.95,
		fairingRadiusPx: 4.0,
		vStop: pxPerMs(44),
		vFlick: pxPerMs(110),
		minExitWidths: 2.8,
		maxExitWidths: 7.6,
		exitVelocitySpanMs: 32,
		minTipRatio: 0.08,
		exitExponent: 0.78,
		defaultSmoothing: 0.28,
		cornerAngleDeg: 45,
	},
	gel: {
		aspect: 0.85,
		nibAngleDeg: -26,
		baseScale: 1.12,
		thinning: 0.26,
		pressureContrast: 1.30,
		minBodyRatio: 0.72,
		velocityCoupling: 0.08,
		simulatedVelocityGain: 0.18,
		entrySlow: 1.02,
		entryFast: 0.78,
		entryWidths: 1.5,
		entryAccent: 0.10,
		liftFlickGain: 0.65,
		fairingStrength: 1.0,
		fairingRadiusPx: 5.2,
		vStop: pxPerMs(54),
		vFlick: pxPerMs(132),
		minExitWidths: 1.8,
		maxExitWidths: 4.6,
		exitVelocitySpanMs: 20,
		minTipRatio: 0.16,
		exitExponent: 0.68,
		defaultSmoothing: 0.28,
		cornerAngleDeg: 48,
	},
	ballpoint: {
		aspect: 0.94,
		nibAngleDeg: -25,
		baseScale: 1.03,
		thinning: 0.14,
		pressureContrast: 1.0,
		minBodyRatio: 0.84,
		velocityCoupling: 0.04,
		simulatedVelocityGain: 0.08,
		entrySlow: 0.98,
		entryFast: 0.86,
		entryWidths: 0.9,
		entryAccent: 0.04,
		liftFlickGain: 0.20,
		fairingStrength: 0.85,
		fairingRadiusPx: 3.5,
		vStop: pxPerMs(68),
		vFlick: pxPerMs(175),
		minExitWidths: 1.0,
		maxExitWidths: 2.6,
		exitVelocitySpanMs: 10,
		minTipRatio: 0.28,
		exitExponent: 0.62,
		defaultSmoothing: 0.25,
		cornerAngleDeg: 50,
	},
} as const satisfies Record<"fountain" | "gel" | "ballpoint", V2BrushProfile>;

export function smoothingToTauMs(smoothing: number): number {
	if (smoothing <= 0) return 0;
	const norm = Math.min(smoothing / 0.75, 1);
	return 2.5 + 22 * Math.pow(norm, 0.82);
}

/** Match strokeCompactCodec's decoded values before modeling and persistence. */
export function canonicalizeStrokePoint(point: StrokePoint): StrokePoint {
	return {
		x: Math.round(point.x * 100) / 100,
		y: Math.round(point.y * 100) / 100,
		pressure: Math.round((point.pressure ?? 0.5) * 1000) / 1000,
		timestamp: Math.round(point.timestamp ?? 0),
		tiltX: Math.round((point.tiltX ?? 0) * 10) / 10,
		tiltY: Math.round((point.tiltY ?? 0) * 10) / 10,
	};
}

export function minimumV2DotRadius(
	size: number,
	profile: Pick<V2BrushProfile, "aspect" | "nibAngleDeg">,
): number {
	const angle = (profile.nibAngleDeg * Math.PI) / 180;
	const verticalSupport = Math.hypot(
		Math.sin(angle),
		profile.aspect * Math.cos(angle),
	);
	// The world-space height must survive nib rotation and 16-vertex ellipse sampling.
	return (
		Math.max(size * 0.72, 1.35) / (2 * verticalSupport * Math.cos(Math.PI / 16))
	);
}
