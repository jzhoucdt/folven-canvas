// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrokeSpatialIndex } from "../../engine/spatialIndex";
import { V2_BRUSH_PROFILES } from "../../engine/v2/profiles";
import { modelStrokeV2, StrokeModelerV2 } from "../../engine/v2/strokeModeler";
import { getHostMemoryBudgets } from "../../runtime/hostMemoryTier";
import { newDocument } from "../../store/library";
import { useInkStore } from "../../store/useInkStore";
import type {
	BrushPreset,
	CanvasTargetId,
	Stroke,
	StrokePoint,
} from "../../types/ink";
import { prepareStrokeGeometry } from "../../workers/inkGeometry";
import { maxCachedRasterStrokes } from "../../workers/inkRaster";
import { boardTarget } from "../canvasInteraction";
import {
	emptySelection,
	scaleAround,
	strokeBounds,
	strokeDisplayBounds,
	transformSelection,
} from "../geometry";
import { LiveInkLayer } from "../liveInk";
import {
	computeSelectionProxySpec,
	drawSelectionProxy,
	rasterizeSelectionProxy,
	shouldUseSelectionProxy,
} from "../selectionProxy";
import * as strokeRenderer from "../strokeRenderer";
import { drawStroke } from "../strokeRenderer";
import { InkTileCache } from "../tileCache";

const nativeCanvasModule = "@napi-rs/canvas";
const nativeCanvas = (await import(/* @vite-ignore */ nativeCanvasModule).catch(
	() => undefined,
)) as
	| {
			Canvas: new (
				width: number,
				height: number,
			) => HTMLCanvasElement & {
				getContext(id: "2d"): CanvasRenderingContext2D;
			};
			Path2D: typeof Path2D;
	  }
	| undefined;

const targetId = boardTarget as CanvasTargetId;
const brush: BrushPreset = {
	id: "fountain",
	name: "Fountain",
	kind: "fountain",
	color: "#172033",
	size: 4,
	opacity: 1,
	smoothing: 0.28,
};

function pointsFor(
	count: number,
	shape: "straight" | "curve" | "corner" = "curve",
): StrokePoint[] {
	return Array.from({ length: count }, (_, index) => {
		const x = index * 2;
		const y =
			shape === "straight"
				? 30
				: shape === "corner"
					? index < count / 2
						? 30
						: 30 + (index - count / 2) * 2
					: 30 + Math.sin(index / 8) * 9;
		return {
			x,
			y,
			pressure: 0.45 + (index % 9) * 0.025,
			tiltX: 0,
			tiltY: 0,
			timestamp: index * 8,
		};
	});
}

function makeStroke(
	points: StrokePoint[],
	overrides: Partial<Stroke> = {},
): Stroke {
	const value: Stroke = {
		id: "perf-stroke",
		targetId,
		layerId: "main",
		brush: { ...brush },
		points,
		engineVersion: 2,
		bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
		cluster_id: null,
		dirty: true,
		createdAt: 1,
		updatedAt: 1,
		pointerType: "pen",
		pressureGamma: 1,
		...overrides,
	};
	value.bbox = strokeBounds(value);
	return value;
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
	const canvas = new nativeCanvas!.Canvas(width, height);
	Object.defineProperty(canvas, "style", {
		value: { mixBlendMode: "" },
		writable: true,
	});
	return canvas;
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("large-canvas regression and performance coverage", () => {
	it("selects the bitmap proxy above 200 strokes and clips/supersamples large selections safely", () => {
		expect(shouldUseSelectionProxy(200, true)).toBe(false);
		expect(shouldUseSelectionProxy(201, true)).toBe(true);
		expect(shouldUseSelectionProxy(1000, false)).toBe(false);
		const visible = { minX: 0, minY: 0, maxX: 800, maxY: 600 };
		const spec = computeSelectionProxySpec(
			{ minX: -10000, minY: -10000, maxX: 10000, maxY: 10000 },
			visible,
			2,
			2,
		);
		expect(spec).not.toBeNull();
		expect(spec!.bounds).toEqual({
			minX: -800,
			minY: -600,
			maxX: 1600,
			maxY: 1200,
		});
		expect(spec!.scale).toBeLessThanOrEqual(4096 / 2400);
		expect(Math.max(spec!.width, spec!.height)).toBeLessThanOrEqual(4096);
		const uncapped = computeSelectionProxySpec(
			{ minX: 0, minY: 0, maxX: 100, maxY: 80 },
			visible,
			2,
			2,
		)!;
		expect(uncapped.scale).toBe(6);
	});

	it("returns stable display bounds and keeps the nib visibility CSS selector DOM-compatible", () => {
		const stroke = makeStroke(pointsFor(20), {
			engineVersion: 2,
			bbox: { minX: -5, minY: -5, maxX: 100, maxY: 100 },
		});
		const bounds = strokeDisplayBounds(stroke, false);
		expect(strokeDisplayBounds(stroke, false)).toBe(bounds);
		expect(bounds).toEqual({
			minX: Math.min(stroke.bbox.minX, strokeBounds(stroke).minX),
			minY: Math.min(stroke.bbox.minY, strokeBounds(stroke).minY),
			maxX: Math.max(stroke.bbox.maxX, strokeBounds(stroke).maxX),
			maxY: Math.max(stroke.bbox.maxY, strokeBounds(stroke).maxY),
		});
		const css = (
			import.meta.glob("../inkCanvas.css", {
				query: "?raw",
				import: "default",
				eager: true,
			}) as Record<string, string>
		)["../inkCanvas.css"];
		expect(css).not.toContain(":has(.ink-nib");
		expect(css).toContain('.ink-canvas[data-nib-visible="true"]');
	});

	it("keeps a 16,384-stroke compact raster cache and grows full budgets to 24,576", () => {
		expect(getHostMemoryBudgets("compact").workerStrokes).toBe(16384);
		expect(maxCachedRasterStrokes).toBe(24576);
	});

	it("commits a 1,000-stroke selection transform with exact coordinates and locked widths", () => {
		const document = newDocument(
			"board",
			"large canvas store transform",
			"default",
		);
		useInkStore.setState(
			{
				...useInkStore.getInitialState(),
				documents: [document],
				activeTabId: document.id,
			},
			true,
		);
		const id = `board:${document.id}` as CanvasTargetId;
		const strokes = Array.from({ length: 1000 }, (_, index) =>
			makeStroke(
				[
					{
						x: index,
						y: index * 2,
						pressure: 0.5,
						tiltX: 0,
						tiltY: 0,
						timestamp: 0,
					},
					{
						x: index + 3,
						y: index * 2 + 4,
						pressure: 0.5,
						tiltX: 0,
						tiltY: 0,
						timestamp: 8,
					},
				],
				{ id: `store-${index}`, targetId: id, brush: { ...brush, size: 5 } },
			),
		);
		useInkStore.setState({ strokesByTarget: { [id]: strokes } });
		const transformed = scaleAround({ x: 0, y: 0 }, 2);
		const expected = strokes.map((stroke) => ({
			x: stroke.points[0].x * 2,
			y: stroke.points[0].y * 2,
			width: stroke.brush.size,
		}));
		const selection = { ...emptySelection, strokes };
		const committed = useInkStore.getState().transformSelection;
		committed(
			id,
			transformSelection(selection, transformed, { scaleStrokeWidth: false }),
		);
		const actual = useInkStore.getState().strokesByTarget[id];
		expect(actual).toHaveLength(1000);
		actual.forEach((stroke, index) => {
			expect(stroke.points[0].x).toBe(expected[index].x);
			expect(stroke.points[0].y).toBe(expected[index].y);
			expect(stroke.brush.size).toBe(expected[index].width);
		});
	});

	it.each(["straight", "curve", "corner"] as const)(
		"matches streamed, batched, and one-shot Ink v2 modeling for %s strokes",
		(shape) => {
			const points = pointsFor(160, shape);
			const byPoint = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
			for (const point of points) byPoint.feed(point);
			const batched = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
			for (let start = 0; start < points.length; start += 4)
				batched.feedBatch(points.slice(start, start + 4));
			expect(batched.finish()).toEqual(byPoint.finish());
			expect(
				modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, {
					isFinal: true,
				}),
			).toEqual(byPoint.finish());
		},
	);

	it.skipIf(!nativeCanvas)(
		"bakes opaque and translucent Ink v2 prefixes and finalizes to committed geometry",
		() => {
			vi.stubGlobal("OffscreenCanvas", nativeCanvas!.Canvas);
			vi.stubGlobal("Path2D", nativeCanvas!.Path2D);
			const camera = { x: 0, y: 0, zoom: 1 };
			const points = pointsFor(220);
			const canvas = makeCanvas(900, 300);
			const opaqueLayer = new LiveInkLayer();
			for (let count = 4; count <= points.length; count += 4) {
				opaqueLayer.paint(
					canvas,
					makeStroke(points.slice(0, count)),
					[],
					camera,
					1,
					false,
					1,
					false,
				);
			}
			expect(opaqueLayer.getV2BakedCapsuleCount()).toBeGreaterThan(0);

			const translucentLayer = new LiveInkLayer();
			const translucentCanvas = makeCanvas(canvas.width, canvas.height);
			const translucent = makeStroke(points, {
				brush: { ...brush, opacity: 0.6 },
			});
			translucentLayer.paint(
				translucentCanvas,
				translucent,
				[],
				camera,
				1,
				false,
				1,
				false,
			);
			expect(translucentLayer.getV2BakedCapsuleCount()).toBeGreaterThan(0);
			const layerOpacity = new LiveInkLayer();
			const layerOpacityCanvas = makeCanvas(canvas.width, canvas.height);
			layerOpacity.paint(
				layerOpacityCanvas,
				makeStroke(points),
				[],
				camera,
				1,
				false,
				0.7,
				false,
			);
			expect(layerOpacity.getV2BakedCapsuleCount()).toBeGreaterThan(0);

			const finalStroke = makeStroke(points);
			opaqueLayer.paint(canvas, finalStroke, [], camera, 1, false, 1, true);
			const reference = makeCanvas(canvas.width, canvas.height);
			const referenceContext = reference.getContext("2d")!;
			referenceContext.setTransform(1, 0, 0, 1, 0, 0);
			drawStroke(
				referenceContext,
				finalStroke,
				false,
				false,
				prepareStrokeGeometry(finalStroke, 1, { isFinal: true }),
				1,
			);
			const actualPixels = canvas
				.getContext("2d")!
				.getImageData(0, 0, canvas.width, canvas.height).data;
			const expectedPixels = referenceContext.getImageData(
				0,
				0,
				reference.width,
				reference.height,
			).data;
			expect(actualPixels).toEqual(expectedPixels);
			opaqueLayer.clear(canvas);
			expect(opaqueLayer.getV2BakedCapsuleCount()).toBe(0);
			translucentLayer.clear(translucentCanvas);
			layerOpacity.clear(layerOpacityCanvas);
		},
	);

	it.skipIf(!nativeCanvas)(
		"logs measured Ink v2 feedBatch and live paint timings",
		() => {
			vi.stubGlobal("OffscreenCanvas", nativeCanvas!.Canvas);
			vi.stubGlobal("Path2D", nativeCanvas!.Path2D);
			const points = pointsFor(500);
			const samples: number[] = [];
			const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
			for (let index = 0; index < points.length; index += 4) {
				const start = performance.now();
				modeler.feedBatch(points.slice(index, index + 4));
				samples.push(performance.now() - start);
			}
			const canvas = makeCanvas(1200, 400);
			const live = new LiveInkLayer();
			const start = performance.now();
			live.paint(
				canvas,
				makeStroke(points),
				[],
				{ x: 0, y: 0, zoom: 1 },
				1,
				false,
				1,
				false,
			);
			const livePaintMs = performance.now() - start;
			console.log(
				`[PERF_BENCH] Ink v2 feedBatch 500 pts in 4-pt batches median=${median(samples).toFixed(3)}ms total=${samples.reduce((sum, n) => sum + n, 0).toFixed(3)}ms; live paint=${livePaintMs.toFixed(3)}ms`,
			);
			live.clear(canvas);
		},
	);

	it("rasterizes a large selection once and benchmarks one proxy blit against vector redraws", () => {
		const itemCount = 1000;
		const items = Array.from({ length: itemCount }, (_, index) => ({
			bounds: {
				minX: index % 50,
				minY: Math.floor(index / 50),
				maxX: (index % 50) + 4,
				maxY: Math.floor(index / 50) + 4,
			},
		}));
		const proxyBlits = vi.fn();
		const rasterDraw = vi.fn();
		const proxyContext = { setTransform: vi.fn(), drawImage: proxyBlits };
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
			proxyContext as unknown as CanvasRenderingContext2D,
		);
		const spec = computeSelectionProxySpec(
			{ minX: 0, minY: 0, maxX: 60, maxY: 40 },
			{ minX: 0, minY: 0, maxX: 800, maxY: 600 },
			1,
			1,
		)!;
		const proxy = rasterizeSelectionProxy(spec, items, () => rasterDraw());
		expect(proxy).not.toBeNull();
		expect(rasterDraw).toHaveBeenCalledTimes(itemCount);

		const proxyFrames = 30;
		const proxyStart = performance.now();
		for (let frame = 0; frame < proxyFrames; frame++)
			drawSelectionProxy(
				proxyContext as unknown as CanvasRenderingContext2D,
				proxy!,
			);
		const proxyMs = (performance.now() - proxyStart) / proxyFrames;
		const vectorDraw = vi.fn();
		const vectorStart = performance.now();
		for (let frame = 0; frame < proxyFrames; frame++) {
			for (const item of items) vectorDraw(item);
		}
		const vectorMs = (performance.now() - vectorStart) / proxyFrames;
		expect(proxyBlits).toHaveBeenCalledTimes(proxyFrames);
		expect(vectorDraw).toHaveBeenCalledTimes(itemCount * proxyFrames);
		console.log(
			`[PERF_BENCH] selection 1000 strokes proxy=${proxyMs.toFixed(3)}ms/frame draws=${proxyBlits.mock.calls.length}; vector=${vectorMs.toFixed(3)}ms/frame draws=${vectorDraw.mock.calls.length}`,
		);
		if (proxy) {
			proxy.canvas.width = 0;
			proxy.canvas.height = 0;
		}
	});

	it("benchmarks incremental and cold 500-stroke tile append paints", () => {
		class TileCanvas {
			readonly context = {
				setTransform: vi.fn(),
				resetTransform: vi.fn(),
				clearRect: vi.fn(),
			};
			constructor(
				readonly width: number,
				readonly height: number,
			) {}
			getContext() {
				return this.context;
			}
		}
		vi.stubGlobal("OffscreenCanvas", TileCanvas);
		vi.stubGlobal("Worker", undefined);
		const drawSpy = vi
			.spyOn(strokeRenderer, "drawStroke")
			.mockImplementation(() => undefined);
		const template = makeStroke(pointsFor(2));
		const strokes = Array.from({ length: 500 }, (_, index) => {
			const points = template.points.map((point) => ({
				...point,
				x: point.x + 100,
				y: point.y + 20 + (index % 4),
			}));
			const value = { ...template, id: `tile-${index}`, points };
			value.bbox = strokeBounds(value);
			return value;
		});
		const appended = {
			...strokes[0],
			id: "tile-append",
			points: strokes[0].points.map((point) => ({ ...point, x: point.x + 50 })),
		};
		appended.bbox = strokeBounds(appended);
		const makeContext = () =>
			({
				canvas: { width: 400, height: 300 },
				clearRect: vi.fn(),
				resetTransform: vi.fn(),
				save: vi.fn(),
				restore: vi.fn(),
				beginPath: vi.fn(),
				rect: vi.fn(),
				clip: vi.fn(),
				setTransform: vi.fn(),
				drawImage: vi.fn(),
			}) as unknown as CanvasRenderingContext2D;
		const install = (
			cache: InkTileCache,
			values: Stroke[],
			inserted: Stroke[] = [],
		) =>
			cache.setContent(
				{
					strokes: values,
					index: new StrokeSpatialIndex(values),
					order: new Map(values.map((stroke, index) => [stroke.id, index])),
					layers: new Set(["main"]),
					hidden: new Set<string>(),
					darkPaper: false,
				},
				{ removed: [], inserted },
			);
		const incremental = new InkTileCache();
		const incrementalContext = makeContext();
		install(incremental, strokes);
		incremental.paint(
			incrementalContext,
			{ x: 0, y: 0, zoom: 1 },
			1,
			1,
			vi.fn(),
		);
		install(incremental, [...strokes, appended], [appended]);
		drawSpy.mockClear();
		const incrementalStart = performance.now();
		incremental.paint(
			incrementalContext,
			{ x: 0, y: 0, zoom: 1 },
			1,
			1,
			vi.fn(),
		);
		const incrementalMs = performance.now() - incrementalStart;
		const incrementalDrawCount = drawSpy.mock.calls.length;

		const cold = new InkTileCache();
		const coldContext = makeContext();
		install(cold, [...strokes, appended]);
		drawSpy.mockClear();
		const coldStart = performance.now();
		cold.paint(coldContext, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
		const coldMs = performance.now() - coldStart;
		const coldDrawCount = drawSpy.mock.calls.length;
		expect(incrementalDrawCount).toBe(1);
		expect(coldDrawCount).toBe(501);
		console.log(
			`[PERF_BENCH] tile append 500+1 incremental=${incrementalMs.toFixed(3)}ms draws=${incrementalDrawCount}; cold=${coldMs.toFixed(3)}ms draws=${coldDrawCount}`,
		);
		incremental.clear();
		cold.clear();
	});
});
