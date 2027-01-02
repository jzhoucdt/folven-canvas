import type { BrushPreset, Stroke, StrokePoint } from "../../types/ink";
import type { GeometryVariant } from "../lod";

/** A modeled point in ink-space CSS pixels, with time in milliseconds. */
export interface ModeledSample extends StrokePoint {
	/** Velocity in ink-space px/ms, when provided by the modeler. */
	velocity?: { x: number; y: number };
	/** Confirmed contact anchor used to catch up the display-only preview tip. */
	rawX?: number;
	rawY?: number;
	/** Raw pressure at an actual contact, or null at a synthetic subdivision. */
	contactPressure?: number | null;
	isCornerPin?: boolean;
	/** True for the shared preview and finish extension after the last contact. */
	isEndCatchUp?: boolean;
}

export interface V2OutlineSample extends ModeledSample {
	/** Major semi-axis of the nib ellipse in ink-space pixels. */
	radius: number;
}

export interface V2BrushProfile {
	aspect: number;
	nibAngleDeg: number;
	baseScale: number;
	thinning: number;
	pressureContrast: number;
	minBodyRatio: number;
	velocityCoupling: number;
	simulatedVelocityGain: number;
	entrySlow: number;
	entryFast: number;
	entryWidths: number;
	entryAccent: number;
	liftFlickGain: number;
	vStop: number;
	vFlick: number;
	minExitWidths: number;
	maxExitWidths: number;
	exitVelocitySpanMs: number;
	minTipRatio: number;
	exitExponent: number;
	defaultSmoothing: number;
	cornerAngleDeg: number;
}

export interface V2OutlineResult {
	outline: number[][];
	outlineSubpaths?: number[][][];
	outlineMode: "polyline";
}

export interface V2BuildOptions {
	pointerType?: Stroke["pointerType"];
	simulatePressure?: boolean;
	isFinal?: boolean;
	geometryVariant?: GeometryVariant;
	/** A streaming snapshot, or a function that models canonical contact samples. */
	modelSamples?: readonly ModeledSample[] | ((
		points: readonly StrokePoint[],
		brush: BrushPreset,
		options: Readonly<V2BuildOptions>,
	) => readonly ModeledSample[]);
}

/** Platform-independent nib description aligned with AndroidX Ink's BrushTip. */
export interface BrushTipDescriptor {
	/** Scales relative to nominal brush size. */
	scaleX: number;
	scaleY: number;
	/** 0 is a chisel rectangle and 1 is an ellipse or stadium. */
	cornerRounding: number;
	/** Shear angle in radians between -PI/2 and PI/2. */
	slantRadians: number;
	rotationRadians: number;
	pinch: number;
	vStopMmPerSec: number;
	vFlickMmPerSec: number;
}

export interface BrushBehaviorSpec {
	source: "pressure" | "speedMmPerSec" | "tiltRadians" | "orientationRadians";
	target: "scaleX" | "scaleY" | "rotationRadians" | "opacity";
	sourceRange: readonly [number, number];
	targetRange: readonly [number, number];
}

/** Optional wet-ink presenter with no dependency on platform event types. */
export interface LowLatencyTrailPresenter {
	begin(stroke: Pick<Stroke, "id" | "brush">): void;
	append(points: readonly StrokePoint[]): void;
	end(): void;
	cancel(): void;
}
