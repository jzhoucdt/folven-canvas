import { describe, expect, it } from "vitest";
import type { BrushPreset, StrokePoint } from "../../../types/ink";
import { buildDynamicsProfile, type DynamicsCheckpoint } from "../dynamicsProfile";
import { buildEllipticalNibOutline } from "../ellipticalNibOutline";
import { PX_PER_MM, V2_BRUSH_PROFILES } from "../profiles";
import { StrokeModelerV2 } from "../strokeModeler";
import type { ModeledSample, V2BuildOptions, V2OutlineSample } from "../types";

const fountain: BrushPreset = {
	id: "fountain",
	name: "Fountain",
	kind: "fountain",
	color: "#000",
	size: 4.5,
	opacity: 1,
	smoothing: 0.28,
};

const sample = (
	x: number,
	timestamp: number,
	pressure = 0.65,
): StrokePoint => ({
	x,
	y: 0,
	pressure,
	tiltX: 0,
	tiltY: 0,
	timestamp,
});

function strokeAtSpeed(
	length: number,
	speed: number,
	spacing: number,
): StrokePoint[] {
	const steps = Math.ceil(length / spacing);
	return Array.from({ length: steps + 1 }, (_, index) => {
		const x = (length * index) / steps;
		return sample(x, x / speed);
	});
}

function build(points: readonly ModeledSample[], brush = fountain) {
	const profile =
		brush.kind === "gel" ? V2_BRUSH_PROFILES.gel : V2_BRUSH_PROFILES.fountain;
	const dynamics = buildDynamicsProfile(points, brush, profile, 1, {
		pointerType: "pen",
	});
	const { outlineSubpaths = [] } = buildEllipticalNibOutline(dynamics.samples, profile);
	return { ...dynamics, outlineSubpaths };
}

/** Vertical section of the capsule union through a horizontal stroke. */
function widthAt(outlineSubpaths: number[][][], x: number): number {
	const intersections: number[] = [];
	for (const ring of outlineSubpaths) {
		for (let index = 0; index < ring.length; index++) {
			const [x0, y0] = ring[index];
			const [x1, y1] = ring[(index + 1) % ring.length];
			if ((x0 <= x && x < x1) || (x1 <= x && x < x0)) {
				intersections.push(y0 + ((y1 - y0) * (x - x0)) / (x1 - x0));
			}
		}
	}
	expect(intersections.length).toBeGreaterThanOrEqual(2);
	return Math.max(...intersections) - Math.min(...intersections);
}

describe("v2 width dynamics", () => {
	it("uses the Japanese soft gold fountain nib calibration", () => {
		expect(V2_BRUSH_PROFILES.fountain).toEqual({
			aspect: 0.78,
			nibAngleDeg: -27,
			baseScale: 1.02,
			thinning: 0.50,
			pressureContrast: 1.35,
			minBodyRatio: 0.42,
			velocityCoupling: 0.12,
			simulatedVelocityGain: 0.20,
			entrySlow: 1.02,
			entryFast: 0.90,
			entryWidths: 0.9,
			entryAccent: 0.05,
			liftFlickGain: 0.25,
			vStop: (52 * PX_PER_MM) / 1000,
			vFlick: (135 * PX_PER_MM) / 1000,
			minExitWidths: 1.1,
			maxExitWidths: 2.6,
			exitVelocitySpanMs: 12,
			minTipRatio: 0.30,
			exitExponent: 0.72,
			defaultSmoothing: 0.28,
			cornerAngleDeg: 48,
		});
	});

	it.each(["fountain", "gel"] as const)(
		"keeps slow starts and stops full with a %s nib",
		(kind) => {
			const { outlineSubpaths, flickStrength, taperLength } = build(
				strokeAtSpeed(40, 0.1, 0.5),
				{ ...fountain, kind },
			);
			const bodyWidth = widthAt(outlineSubpaths, 20);
			expect(widthAt(outlineSubpaths, 1)).toBeGreaterThanOrEqual(0.75 * bodyWidth);
			expect(widthAt(outlineSubpaths, 39)).toBeGreaterThanOrEqual(0.75 * bodyWidth);
			expect(flickStrength).toBe(0);
			expect(taperLength).toBe(0);
		},
	);

	it.each(["fountain", "gel"] as const)(
		"tapers only the catch-up samples of a fast %s flick",
		(kind) => {
			const stroke = strokeAtSpeed(42, 0.75, 1.5);
			const brush = { ...fountain, kind };
			const contact = build(stroke, brush);
			const { flickStrength, exitVelocity, samples } = build([
				...stroke,
				{ ...sample(43, 58, 0.65), isEndCatchUp: true },
				{ ...sample(44, 60, 0.65), isEndCatchUp: true },
			], brush);
			const contactRadius = contact.samples.at(-1)?.radius ?? 0;
			expect(exitVelocity).toBeCloseTo(0.75, 1);
			expect(flickStrength).toBeGreaterThan(0.9);
			expect(samples.slice(0, stroke.length)).toEqual(contact.samples);
			expect(samples[stroke.length].radius).toBeLessThan(contactRadius);
			expect(samples.at(-1)?.radius).toBeLessThan(0.5 * contactRadius);
		},
	);

	it.each([0, 2, 5])(
		"keeps a full first footprint and preserves the centers of a low-pressure %ipx mark",
		(length) => {
			const points = [sample(0, 0, 0.05), sample(length, 12, 0.05)];
			const { outlineSubpaths, samples, dotWeight } = build(points);
			const heights = outlineSubpaths.flat().map(([, y]) => y);
			expect(dotWeight > 0).toBe(length < 2);
			expect(samples.map(({ x, y }) => [x, y])).toEqual([[0, 0], [length, 0]]);
			expect(samples[0]).toEqual(build(points.slice(0, 1)).samples[0]);
			expect(
				Math.max(...heights) - Math.min(...heights),
			).toBeGreaterThanOrEqual(Math.max(fountain.size * 0.72, 1.35));
		},
	);

	it("preserves the absolute 1.35px height for fine nibs", () => {
		const { outlineSubpaths } = build([sample(0, 0, 0.05)], { ...fountain, size: 1.5 });
		const heights = outlineSubpaths.flat().map(([, y]) => y);
		expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThanOrEqual(
			1.35,
		);
	});

	it.each([0, 0.2])(
		"retains a zero-pressure contact with %ipx movement without changing previous radii",
		(movement) => {
			const points = strokeAtSpeed(42, 0.75, 1.5);
			const last = points[points.length - 1];
			const live = build(points);
			const committed = build([
				...points,
				sample(last.x + movement, last.timestamp + 20, 0),
			]);
			expect(committed.samples.slice(0, points.length)).toEqual(live.samples);
			expect(committed.samples.at(-1)?.x).toBe(last.x + movement);
			expect(committed.exitVelocity).toBeLessThan(live.exitVelocity);
		},
	);

	it("keeps genuine sub-quarter-pixel motion at slow speeds", () => {
		const { samples, flickStrength } = build(strokeAtSpeed(20, 0.1, 0.2));
		expect(samples.at(-1)?.x).toBe(20);
		expect(flickStrength).toBe(0);
	});

	it("keeps a small moving lift-off graceful while a small slow stop stays full", () => {
		const smallBrush = { ...fountain, size: 1.1 };
		const moving = strokeAtSpeed(32, 0.6, 1);
		for (let index = moving.length - 4; index < moving.length; index++) {
			moving[index] = { ...moving[index], pressure: Math.max(0, 0.5 - (index - (moving.length - 4)) * 0.17) };
		}
		const lift = build(moving, smallBrush);
		const stop = build(strokeAtSpeed(16, 0.025, 0.5), smallBrush);
		expect(lift.flickStrength).toBeGreaterThan(0.25);
		expect(lift.samples.at(-1)?.radius).toBeLessThan(0.9 * lift.samples[16].radius);
		expect(stop.flickStrength).toBe(0);
		expect(stop.taperLength).toBe(0);
	});
});

describe("incremental V2 dynamics", () => {
	const inputs = [
		{ pointerType: "pen" },
		{ pointerType: "mouse" },
		{ pointerType: "pen", simulatePressure: true },
		{ pointerType: "mouse", simulatePressure: false },
	] as const satisfies readonly V2BuildOptions[];

	it.each(["fountain", "gel", "ballpoint"] as const)(
		"matches full %s dynamics exactly at repeated checkpoints, including the lift",
		(kind) => {
			const brush = { ...fountain, kind };
			const profile = V2_BRUSH_PROFILES[kind];
			const real = Array.from({ length: 68 }, (_, index) => ({
				...sample(index * 1.5 + index ** 2 * 0.005, Math.floor(index / 3) * 15,
					index < 15 ? 0.5 : index < 60 ? 0.65 + 0.2 * Math.sin(index / 7) : (67 - index) / 18),
				y: Math.sin(index / 9) * 5,
			}));
			for (const options of inputs) {
				const modeler = new StrokeModelerV2(brush, profile);
				const stable: V2OutlineSample[] = [];
				const continuation: { checkpoint?: DynamicsCheckpoint; frozenCount: number } = { frozenCount: 0 };
				const check = (modeled: readonly ModeledSample[], frozenCount: number) => {
					const from = continuation.checkpoint?.count ?? 0;
					continuation.frozenCount = frozenCount;
					const next = buildDynamicsProfile(modeled.slice(from), brush, profile, 1.27, options, continuation);
					const full = buildDynamicsProfile(modeled, brush, profile, 1.27, options);
					expect({ ...next, samples: stable.concat(next.samples) }).toStrictEqual(full);
					expect(continuation.checkpoint?.count ?? 0).toBe(frozenCount);
					stable.push(...next.samples.slice(0, frozenCount - from));
				};
				for (let index = 0; index < real.length; index++) {
					modeler.feed(real[index]);
					const frozen = Math.max(stable.length, modeler.getFrozenCount() - index % 5);
					check(modeler.getPreviewSamples(), frozen);
				}
				const final = modeler.finish();
				const contacts = modeler.getFrozenCount();
				expect(final.length).toBeGreaterThan(contacts + 1);
				check(final, contacts);
				check(final, contacts + 1);
				check(final, final.length);
				check(final, final.length);
			}
		},
	);
});
