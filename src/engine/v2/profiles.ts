import type { StrokePoint } from "../../types/ink";
import type { V2BrushProfile } from "./types";

export const PX_PER_MM = 96 / 25.4;
export const DP_PER_MM = 160 / 25.4;

const pxPerMs = (mmPerSec: number) => (mmPerSec * PX_PER_MM) / 1000;

const FOUNTAIN_PROFILE: V2BrushProfile = {
  aspect: 0.78, nibAngleDeg: -27, baseScale: 1.02, thinning: 0.50, pressureContrast: 1.35,
  minBodyRatio: 0.42, velocityCoupling: 0.12, simulatedVelocityGain: 0.20, entrySlow: 1.02,
  entryFast: 0.90, entryWidths: 0.9, entryAccent: 0.05, liftFlickGain: 0.25,
  vStop: pxPerMs(52), vFlick: pxPerMs(135),
  minExitWidths: 1.1, maxExitWidths: 2.6, exitVelocitySpanMs: 12, minTipRatio: 0.30,
  exitExponent: 0.72, defaultSmoothing: 0.28, cornerAngleDeg: 48,
};
const GEL_PROFILE: V2BrushProfile = {
  aspect: 0.88, nibAngleDeg: -25, baseScale: 1.04, thinning: 0.24, pressureContrast: 1.15,
  minBodyRatio: 0.75, velocityCoupling: 0.06, simulatedVelocityGain: 0.14, entrySlow: 1.00,
  entryFast: 0.90, entryWidths: 0.8, entryAccent: 0.02, liftFlickGain: 0.15,
  vStop: pxPerMs(60), vFlick: pxPerMs(150),
  minExitWidths: 1.0, maxExitWidths: 2.0, exitVelocitySpanMs: 8, minTipRatio: 0.38,
  exitExponent: 0.65, defaultSmoothing: 0.32, cornerAngleDeg: 50,
};
const BALLPOINT_PROFILE: V2BrushProfile = {
  aspect: 0.95, nibAngleDeg: -25, baseScale: 1.00, thinning: 0.10, pressureContrast: 0.90,
  minBodyRatio: 0.88, velocityCoupling: 0.03, simulatedVelocityGain: 0.08, entrySlow: 0.99,
  entryFast: 0.92, entryWidths: 0.5, entryAccent: 0.00, liftFlickGain: 0.00,
  vStop: pxPerMs(72), vFlick: pxPerMs(185),
  minExitWidths: 0.7, maxExitWidths: 1.2, exitVelocitySpanMs: 4, minTipRatio: 0.55,
  exitExponent: 0.60, defaultSmoothing: 0.35, cornerAngleDeg: 52,
};
export const V2_BRUSH_PROFILES = {
  fountain: FOUNTAIN_PROFILE, gel: GEL_PROFILE, ballpoint: BALLPOINT_PROFILE,
} as const satisfies Record<"fountain" | "gel" | "ballpoint", V2BrushProfile>;

export function smoothingToTauMs(smoothing: number): number {
	if (smoothing <= 0) return 0;
	const norm = Math.min(smoothing / 0.75, 1);
	return 2.5 + 22 * Math.pow(norm, 0.82);
}

export function v2CatchUpArcLimit(size: number): number {
	return Math.min(2, 0.75 * size);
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
