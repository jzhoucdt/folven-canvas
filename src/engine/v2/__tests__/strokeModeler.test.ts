import { describe, expect, it } from 'vitest';
import type { BrushPreset, StrokePoint } from '../../../types/ink';
import { modelStrokeV2, predictStrokeEnd, StrokeModelerV2 } from '../strokeModeler';
import { V2_BRUSH_PROFILES } from '../profiles';

const brush: BrushPreset = { id: 'fountain', name: 'Fountain', kind: 'fountain', color: '#111', size: 3, opacity: 1, smoothing: 0.28 };
const point = (x: number, y: number, timestamp: number): StrokePoint => ({ x, y, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp });
const interpolate = (samples: readonly { x: number; y: number; timestamp: number }[], timestamp: number) => {
	const upper = samples.findIndex((sample) => sample.timestamp >= timestamp);
	if (upper <= 0) return samples[Math.max(upper, 0)];
	const a = samples[upper - 1];
	const b = samples[upper];
	const amount = (timestamp - a.timestamp) / Math.max(1e-9, b.timestamp - a.timestamp);
	return { x: a.x + (b.x - a.x) * amount, y: a.y + (b.y - a.y) * amount };
};

describe('StrokeModelerV2', () => {
	it('keeps the same analytic curve within 0.5px across frame rates and jittered timestamps', () => {
		const sampleCurve = (intervals: number[]) => {
			let timestamp = 0;
			const points = [point(0, 0, 0)];
			for (const dt of intervals) {
				timestamp = Math.min(320, timestamp + dt);
				const t = timestamp / 320;
				points.push(point(80 * t, 12 * Math.sin(Math.PI * t), timestamp));
				if (timestamp >= 320) break;
			}
			if (timestamp < 320) points.push(point(80, 0, 320));
			return modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		};
		const schedules = [
			Array.from({ length: 20 }, () => 1000 / 60),
			Array.from({ length: 39 }, () => 1000 / 120),
			Array.from({ length: 77 }, () => 1000 / 240),
			Array.from({ length: 40 }, (_, index) => 2 + ((index * 37) % 27)),
		];
		const modeled = schedules.map(sampleCurve);
		let maxDeviation = 0;
		for (let timestamp = 0; timestamp <= 320; timestamp += 2) {
			const positions = modeled.map((samples) => interpolate(samples, timestamp));
			for (const position of positions) {
				maxDeviation = Math.max(maxDeviation, Math.hypot(position.x - positions[0].x, position.y - positions[0].y));
			}
		}
		expect(maxDeviation).toBeLessThan(0.5);
		for (const samples of modeled) {
			expect(samples.every((sample) => Number.isFinite(sample.x) && Number.isFinite(sample.y))).toBe(true);
			for (let index = 2; index < samples.length; index++) {
				const a = samples[index - 2], b = samples[index - 1], c = samples[index];
				const dtAB = Math.max(1, b.timestamp - a.timestamp);
				const dtBC = Math.max(1, c.timestamp - b.timestamp);
				const speedAB = Math.hypot(b.x - a.x, b.y - a.y) / dtAB;
				const speedBC = Math.hypot(c.x - b.x, c.y - b.y) / dtBC;
				expect(speedBC).toBeLessThan(speedAB + 0.5);
			}
		}
	});

	it.each([{ turn: 'horizontal-vertical', angle: Math.PI / 2 }, { turn: 'vertical-hook', angle: 125 * Math.PI / 180 }])('pins a noisy CJK $turn apex within 0.2px', ({ turn, angle }) => {
		const apex = { x: 24, y: 24 };
		const before = turn === 'horizontal-vertical' ? { x: 1, y: 0 } : { x: 0, y: 1 };
		const after = turn === 'horizontal-vertical' ? { x: 0, y: 1 } : { x: -Math.sin(angle), y: Math.cos(angle) };
		const points: StrokePoint[] = [];
		for (let index = -24; index <= 24; index++) {
			if (index === 0) continue;
			const direction = index < 0 ? { x: -before.x, y: -before.y } : after;
			const distance = Math.abs(index) * 0.5;
			const jitterX = (((index * 17 + 101) % 7) - 3) * 0.11;
			const jitterY = (((index * 23 + 203) % 7) - 3) * 0.11;
			points.push(point(apex.x + direction.x * distance + jitterX, apex.y + direction.y * distance + jitterY, index + 24));
		}
		points.push(point(apex.x, apex.y, 24));
		points.sort((a, b) => a.timestamp - b.timestamp);
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		const pin = result.find((sample) => sample.isCornerPin);
		expect(pin).toBeDefined();
		expect(Math.hypot(pin!.x - apex.x, pin!.y - apex.y)).toBeLessThan(0.2);
	});

	it('does not pin smooth curves or noisy straight strokes', () => {
		for (const points of [
			Array.from({ length: 81 }, (_, index) => point(index * 0.5, 8 * Math.sin(index * 0.5 / 18), index * 2)),
			Array.from({ length: 81 }, (_, index) => point(index * 0.5, (((index * 17) % 7) - 3) * 0.11, index * 2)),
		]) {
			expect(modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true }).some((sample) => sample.isCornerPin)).toBe(false);
		}
	});

	it('keeps a figure-eight crossing finite and locally continuous', () => {
		const points = Array.from({ length: 161 }, (_, index) => {
			const t = index * 2 * Math.PI / 160;
			return point(12 * Math.sin(t), 7 * Math.sin(2 * t), index * 2);
		});
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		expect(result.every((sample) => Number.isFinite(sample.x) && Number.isFinite(sample.y))).toBe(true);
		for (let index = 1; index < result.length; index++) {
			expect(Math.hypot(result[index].x - result[index - 1].x, result[index].y - result[index - 1].y)).toBeLessThan(5);
		}
	});

	it('pins a clean right-angle apex incrementally and exactly matches batch when streamed', () => {
		const points = [point(0, 0, 0), point(8, 0, 8), point(16, 0, 16), point(16, 8, 24), point(16, 16, 32)];
		const batch = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		expect(batch.some((sample) => sample.isCornerPin)).toBe(true);
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (const sample of points) modeler.feed(sample);
		// Live preview locks the corner when the 4px / 8.33ms lookahead expires.
		expect(modeler.getPreviewSamples().some((sample) => sample.isCornerPin)).toBe(true);
		const streamed = modeler.finish();
		expect(streamed).toEqual(batch);
	});

	it('subdivides sparse 27ms circle chords and follows the circle between raw vertices', () => {
		const radius = 96;
		const angleStep = 2 * Math.PI / 20;
		const points = Array.from({ length: 21 }, (_, index) => point(
			radius * Math.cos(index * angleStep), radius * Math.sin(index * angleStep), index * 27,
		));
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (const sample of points) modeler.feed(sample);
		const preview = modeler.getCommittedSamples();
		expect(preview.length).toBeLessThanOrEqual(1 + 8 * (points.length - 1));
		expect(preview.some((sample) => sample.isCornerPin)).toBe(false);
		const interior = preview.filter(({ timestamp }) => timestamp >= 54 && timestamp <= 486);
		expect(interior.length).toBeGreaterThan(5 * 16);
		const polygonError = radius * (1 - Math.cos(angleStep / 2));
		const maxRadiusError = Math.max(...interior.map(({ x, y }) => Math.abs(Math.hypot(x, y) - radius)));
		expect(maxRadiusError).toBeLessThan(0.65 * polygonError);
		for (let index = 2; index < interior.length; index++) {
			const a = interior[index - 2], b = interior[index - 1], c = interior[index];
			const inX = b.x - a.x, inY = b.y - a.y;
			const outX = c.x - b.x, outY = c.y - b.y;
			const turn = Math.atan2(inX * outY - inY * outX, inX * outX + inY * outY);
			expect(Math.abs(turn)).toBeLessThan(angleStep / 2);
		}
		expect(modeler.finish()).toEqual(modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain));
	});

	it('preserves the original contact cadence for a single sparse chord', () => {
		const points = [point(0, 0, 0), point(32, 0, 28)];
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (const sample of points) modeler.feed(sample);
		expect(modeler.getCommittedSamples().map(({ timestamp }) => timestamp)).toEqual([0, 28]);
		expect(modeler.finish()).toEqual(modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain));
	});

	it('interpolates time, pressure, and tilt linearly at a sparse stroke endpoint', () => {
		const start = { ...point(0, 0, 0), pressure: 0.2, tiltX: -20, tiltY: 5 };
		const end = { ...point(32, 0, 28), pressure: 0.8, tiltX: 20, tiltY: 15 };
		const preview = modelStrokeV2([start, end, point(64, 0, 56)], brush, V2_BRUSH_PROFILES.fountain, { isFinal: false });
		const firstSpan = preview.filter(({ timestamp }) => timestamp <= 28);
		expect(firstSpan).toHaveLength(9);
		for (const [index, sample] of firstSpan.entries()) {
			expect(sample.timestamp).toBe(index * 3.5);
			expect(sample.rawX).toBe(index * 4);
			expect(sample.y).toBe(0);
			expect(sample.pressure).toBeCloseTo(0.2 + 0.6 * sample.x / 32);
			expect(sample.tiltX).toBeCloseTo(-20 + 40 * sample.x / 32);
			expect(sample.tiltY).toBeCloseTo(5 + 10 * sample.x / 32);
		}
	});

	it.each([90, 45])('keeps a sparse %i掳 apex pinned and both legs straight', (interiorAngle) => {
		const turn = (180 - interiorAngle) * Math.PI / 180;
		const direction = { x: Math.cos(turn), y: Math.sin(turn) };
		const points = Array.from({ length: 7 }, (_, index) => {
			const offset = (index - 3) * 28;
			return point(offset <= 0 ? offset : offset * direction.x, offset <= 0 ? 0 : offset * direction.y, index * 27);
		});
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain);
		const pins = result.filter((sample) => sample.isCornerPin);
		expect(pins).toHaveLength(1);
		expect(pins[0]).toMatchObject({ x: 0, y: 0, timestamp: 81 });
		for (const { x, y, timestamp } of result) {
			if (timestamp <= 81) {
				expect(Math.abs(y)).toBeLessThan(0.02);
				expect(x).toBeLessThanOrEqual(0);
			} else {
				expect(Math.abs(x * direction.y - y * direction.x)).toBeLessThan(0.02);
				expect(x * direction.x + y * direction.y).toBeGreaterThan(0);
			}
		}
	});

	it('leaves the contact cadence unchanged at 250Hz and 1鈥?px spacing', () => {
		const points = Array.from({ length: 48 }, (_, index) => point(index * 2, 10 * Math.sin(index / 12), index * 4));
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (const sample of points) modeler.feed(sample);
		const preview = modeler.getCommittedSamples();
		expect(preview.map(({ timestamp }) => timestamp)).toEqual(points.map(({ timestamp }) => timestamp));
		expect(modeler.getPreviewSamples()).toEqual(modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: false }));
	});

	it('feedBatch updates long strokes without quadratic point feeding', () => {
		const points = Array.from({ length: 500 }, (_, index) => point(index * 0.3, Math.sin(index * 0.08) * 4, index * 4));
		const batched = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (let index = 0; index < points.length; index += 37) batched.feedBatch(points.slice(index, index + 37));
		const result = batched.finish();
		expect(result.length).toBeGreaterThanOrEqual(points.length);
		expect(result.every((sample) => Number.isFinite(sample.x) && Number.isFinite(sample.y))).toBe(true);

		const zeroSmoothing = { ...brush, smoothing: 0 };
		const direct = new StrokeModelerV2(zeroSmoothing, V2_BRUSH_PROFILES.fountain);
		direct.feedBatch(points);
		expect(direct.getCommittedSamples()).toHaveLength(points.length);
		expect(direct.getCommittedSamples().every((sample) => Number.isFinite(sample.x) && Number.isFinite(sample.y))).toBe(true);
	});

	it('suppresses high-frequency grid wobble on a slow horizontal stroke', () => {
		const points = Array.from({ length: 120 }, (_, index) => point(index * 0.3,
			(index % 2 ? 0.55 : -0.55) + ((index * 17) % 5) * 0.06, index * 1000 / 240));
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		const energy = (values: number[]) => values.slice(2).reduce((sum, value, index) =>
			sum + (value - 2 * values[index + 1] + values[index]) ** 2, 0);
		const rawEnergy = energy(points.map(({ y }) => y));
		const modeledEnergy = energy(result.map(({ y }) => y));
		expect(modeledEnergy / rawEnergy).toBeLessThan(0.15);
	});

	it('finishes by appending exactly the predicted short tail to unchanged contacts', () => {
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		modeler.feedBatch(Array.from({ length: 81 }, (_, index) => point(index * 0.5, 2 * Math.sin(index / 12), index * 2)));
		const contacts = modeler.getCommittedSamples().slice();
		const preview = predictStrokeEnd(contacts, brush);
		expect(preview.length).toBeGreaterThan(contacts.length);
		expect(modeler.finish()).toEqual(preview);
		expect(preview.slice(0, contacts.length)).toEqual(contacts);
	});

	it('keeps most of the radius of a fast 12px circle', () => {
		const points = Array.from({ length: 48 }, (_, index) => {
			const angle = index * 2 * Math.PI / 48;
			return point(6 + 6 * Math.cos(angle), 6 + 6 * Math.sin(angle), index * 4);
		});
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		const meanX = result.reduce((sum, sample) => sum + sample.x, 0) / result.length;
		const meanY = result.reduce((sum, sample) => sum + sample.y, 0) / result.length;
		const radius = result.reduce((sum, sample) => sum + Math.hypot(sample.x - meanX, sample.y - meanY), 0) / result.length;
		expect(radius / 6).toBeGreaterThan(0.88);
	});

	it.each([200, 266])('follows a tight %i Hz arc when coalesced timestamps are compressed', (hz) => {
		const radius = 12;
		const turns = Math.round(hz * .15);
		const stepAngle = 140 * Math.PI / 180 / turns;
		const modeler = new StrokeModelerV2({ ...brush, smoothing: .75 }, V2_BRUSH_PROFILES.fountain);
		const points = Array.from({ length: turns + 1 }, (_, index) => {
			const angle = index * stepAngle;
			return point(radius * Math.cos(angle), radius * Math.sin(angle), index);
		});
		for (let index = 0; index < points.length; index += 6) modeler.feedBatch(points.slice(index, index + 6));
		const preview = modeler.getCommittedSamples();
		const furthestInward = Math.min(...preview.map(({ x, y }) => Math.hypot(x, y)));
		expect(furthestInward).toBeGreaterThan(.84 * radius);
		const rawStep = 2 * radius * Math.sin(stepAngle / 2);
		for (let index = 1; index < preview.length; index++) {
			const before = preview[index - 1], after = preview[index];
			expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(rawStep);
		}
	});

	it('retains bounded sliding-window state on long strokes', () => {
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (let index = 0; index < 1500; index++) modeler.feed(point(index * 0.3, 0, index * 4));
		expect(modeler.getCommittedSamples()).toHaveLength(1500);
		expect(modeler.getCommittedSamples().every((sample) => Number.isFinite(sample.x))).toBe(true);
	});

	it.each([
		[point(3.99, 0, 1), point(4, 0, 2)],
		[point(0.1, 0, 8), point(0.2, 0, 9)],
	])('locks the prefix at either lookahead limit', (beforeLimit, afterLimit) => {
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		modeler.feedBatch([point(0, 0, 0), beforeLimit]);
		expect(modeler.getFrozenCount()).toBe(0);
		modeler.feed(afterLimit);
		expect(modeler.getFrozenCount()).toBe(1);
		const frozen = modeler.getCommittedSamples()[0];
		modeler.feed(point(afterLimit.x, 8, 17));
		expect(modeler.finish()[0]).toBe(frozen);
	});

	it('uses the full adjacent time delta for unsmoothed velocity', () => {
		const directBrush = { ...brush, smoothing: 0 };
		const points = [point(12, 9, 20), point(22, 4, 120), point(20, 7, 130)];
		const modeler = new StrokeModelerV2(directBrush, V2_BRUSH_PROFILES.fountain);
		modeler.feedBatch(points);
		const expected = [{ x: 0, y: 0 }, { x: 0.1, y: -0.05 }, { x: -0.2, y: 0.3 }];
		expect(modeler.getPreviewSamples().map(({ velocity }) => velocity)).toEqual(expected);
		expect(modeler.finish()).toEqual(modelStrokeV2(points, directBrush, V2_BRUSH_PROFILES.fountain));
	});
});
