import { describe, expect, it } from "vitest";
import type { BrushPreset, StrokePoint } from "../../../types/ink";
import { buildDynamicsProfile } from "../dynamicsProfile";
import { buildEllipticalNibOutline } from "../ellipticalNibOutline";
import { V2_BRUSH_PROFILES } from "../profiles";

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

function build(points: readonly StrokePoint[], brush = fountain) {
	const profile =
		brush.kind === "gel" ? V2_BRUSH_PROFILES.gel : V2_BRUSH_PROFILES.fountain;
	const dynamics = buildDynamicsProfile(points, brush, profile, 1, {
		pointerType: "pen",
	});
	const { outlineSubpaths = [] } = buildEllipticalNibOutline(
		dynamics.samples,
		profile,
		brush.size,
		dynamics.flickStrength,
	);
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
		"tapers a fast %s flick below 20% of body width",
		(kind) => {
			const stroke = strokeAtSpeed(42, 0.75, 1.5);
			const { outlineSubpaths, flickStrength, exitVelocity, samples } = build(stroke, {
				...fountain,
				kind,
			});
			const bodyRadius = samples[Math.floor(samples.length / 2)].radius;
			expect(exitVelocity).toBeCloseTo(0.75, 12);
			expect(flickStrength).toBeGreaterThan(0.9);
			expect(samples.at(-1)?.radius).toBeLessThan(0.2 * bodyRadius);
			expect(widthAt(outlineSubpaths, 42)).toBeLessThan(0.2 * widthAt(outlineSubpaths, 21));
		},
	);

	it.each([0, 2, 5])(
		"protects a low-pressure %ipx mark with a full dot",
		(length) => {
			const { outlineSubpaths, dotWeight, flickStrength } = build([
				sample(0, 0, 0.05),
				sample(length, 12, 0.05),
			]);
			const heights = outlineSubpaths.flat().map(([, y]) => y);
			expect(dotWeight).toBe(1);
			expect(flickStrength).toBe(0);
			expect(outlineSubpaths).toHaveLength(1);
			expect(outlineSubpaths[0]).toHaveLength(16);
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
		"ignores a delayed zero-pressure pointerup with %ipx movement",
		(movement) => {
			const points = strokeAtSpeed(42, 0.75, 1.5);
			const last = points[points.length - 1];
			const live = build(points);
			const committed = build([
				...points,
				sample(last.x + movement, last.timestamp + 20, 0),
			]);
			expect(committed.exitVelocity).toBe(live.exitVelocity);
			expect(committed.flickStrength).toBe(live.flickStrength);
			expect(committed.outlineSubpaths).toEqual(live.outlineSubpaths);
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
		expect(lift.taperLength).toBeGreaterThan(0);
		expect(lift.samples.at(-1)?.radius).toBeLessThan(0.75 * (lift.samples[Math.floor(lift.samples.length / 2)]?.radius ?? Infinity));
		expect(stop.flickStrength).toBe(0);
		expect(stop.taperLength).toBe(0);
	});
});
