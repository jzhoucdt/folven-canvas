import { describe, expect, it, vi } from 'vitest';
import { strokeBounds } from '../../../canvas/geometry';
import { cachedPreparedGeometry } from '../../../canvas/InkCanvas';
import { LiveInkLayer } from '../../../canvas/liveInk';
import { drawStroke } from '../../../canvas/strokeRenderer';
import type { BrushPreset, Stroke, StrokePoint } from '../../../types/ink';
import { performGeometryRequest } from '../../../workers/inkGeometry';
import { InkRasterCache, packRasterStrokes } from '../../../workers/inkRaster';
import { resolveGeometryVariant } from '../../lod';
import { buildDynamicsProfile } from '../dynamicsProfile';
import { buildStrokeDynamicsV2, buildStrokeOutlineV2 } from '../index';
import { canonicalizeStrokePoint, V2_BRUSH_PROFILES } from '../profiles';
import { modelStrokeV2, predictStrokeEnd, StrokeModelerV2 } from '../strokeModeler';
import type { ModeledSample, V2OutlineResult, V2OutlineSample } from '../types';

type Pen = keyof typeof V2_BRUSH_PROFILES;
type Fixture = { name: string; points: StrokePoint[]; pen: Pen; smoothing?: number };
type Position = { x: number; y: number };

const liftLimit = 0.05;
const parityLimit = 1e-6;
const penInput = { pointerType: 'pen' } as const;
const pens = ['fountain', 'gel', 'ballpoint'] as const;
const penSizes: Record<Pen, number> = { fountain: 4.5, gel: 3, ballpoint: 1.6 };

function point(x: number, y: number, timestamp: number, pressure: number): StrokePoint {
  return { x, y, timestamp, pressure, tiltX: 0, tiltY: 0 };
}

function brushFor(kind: Pen, smoothing = V2_BRUSH_PROFILES[kind].defaultSmoothing): BrushPreset {
  return { id: kind, name: kind, kind, color: '#111', size: penSizes[kind], opacity: 1, smoothing };
}

const slowFastArc: Fixture = {
  name: 'slow-to-fast long arc',
  pen: 'fountain',
  points: Array.from({ length: 39 }, (_, index) => {
    const fast = Math.max(0, index - 18);
    const angle = 0.014 * index + 0.067 * fast + 0.0007 * fast * fast;
    const time = index <= 18 ? index * 19 : 18 * 19 + fast * 5;
    return point(64 * Math.sin(angle), 64 * (1 - Math.cos(angle)), time, 0.5);
  }),
};

const fixtures: Fixture[] = [
  {
    name: 'horizontal turn and hook',
    pen: 'fountain',
    points: [
      [0, 0, 0, .38], [2.8, -.2, 8, .45], [6, -.4, 16, .55], [9.8, -.7, 24, .59],
      [14.1, -.8, 32, .62], [18.6, -.9, 40, .64], [23.5, -.7, 48, .66], [28.3, -.5, 56, .67],
      [30.7, -.2, 64, .72], [31, 2.1, 72, .77], [31.2, 5.9, 80, .81], [31.5, 10, 88, .82],
      [31.4, 14.5, 96, .83], [31.2, 18.2, 104, .85], [30.6, 20.8, 112, .82],
      [28.9, 21.8, 118, .70], [26.1, 20.6, 124, .47], [22.4, 18, 130, .22],
    ].map(([x, y, t, p]) => point(x, y, t, p)),
  },
  {
    name: 'fast falling-left flick',
    pen: 'fountain',
    points: Array.from({ length: 22 }, (_, index) => {
      const u = index / 21;
      return point(65 - 63 * u ** 2.15, 49 * u ** 1.55, index * 6, .19 + .45 * Math.sin(Math.PI * u));
    }),
  },
  {
    name: 'slow falling-right press',
    pen: 'gel',
    points: Array.from({ length: 27 }, (_, index) => {
      const u = index / 26;
      const pressure = u <= 0.68 ? 0.20 + 0.72 * u / 0.68 : 0.92 - 0.66 * (u - 0.68) / 0.32;
      return point(52 * u ** 1.5, 28 * Math.sin(Math.PI * u / 2), index * 17, pressure);
    }),
  },
  {
    name: 'short dot',
    pen: 'ballpoint',
    points: [point(0, 0, 0, .19), point(.19, .24, 8, .30), point(.34, .41, 17, .17)],
  },
  slowFastArc,
  {
    name: 'high-frequency micro-jitter at smoothing zero',
    pen: 'gel',
    smoothing: 0,
    points: Array.from({ length: 34 }, (_, index) =>
      point(index * .43 + .035 * Math.sin(index * 2.9), .22 * Math.sin(index * 2.65), index * 2, .58 + .09 * Math.sin(index * 1.9))),
  },
];

const wave: Fixture = {
  name: 'wave',
  pen: 'fountain',
  points: Array.from({ length: 31 }, (_, index) =>
    point(index * 3.2, 6 * Math.sin(index * .8), index * 6, .56 + .29 * Math.sin(index * .7))),
};

function positionDrift(a: readonly Position[], b: readonly Position[], count = a.length): number {
  expect(a.length).toBeGreaterThanOrEqual(count);
  expect(b.length).toBeGreaterThanOrEqual(count);
  let maximum = 0;
  for (let index = 0; index < count; index++) {
    maximum = Math.max(maximum, Math.hypot(a[index].x - b[index].x, a[index].y - b[index].y));
  }
  return maximum;
}

function radiusDrift(a: readonly V2OutlineSample[], b: readonly V2OutlineSample[], count = a.length): number {
  expect(a.length).toBeGreaterThanOrEqual(count);
  expect(b.length).toBeGreaterThanOrEqual(count);
  let maximum = 0;
  for (let index = 0; index < count; index++) maximum = Math.max(maximum, Math.abs(a[index].radius - b[index].radius));
  return maximum;
}

function snapshot(samples: readonly ModeledSample[]): ModeledSample[] {
  return samples.map((sample) => ({ ...sample, velocity: sample.velocity && { ...sample.velocity } }));
}

function assertCapsules(outline: V2OutlineResult): void {
  const rings = outline.outlineSubpaths ?? [];
  expect(rings.length).toBeGreaterThan(0);
  for (const ring of rings) {
    expect(ring.length).toBeGreaterThanOrEqual(3);
    expect(ring.flat().every(Number.isFinite)).toBe(true);
    const [originX, originY] = ring[0];
    let twiceArea = 0;
    for (let index = 1; index < ring.length - 1; index++) {
      const [x, y] = ring[index];
      const [nextX, nextY] = ring[index + 1];
      twiceArea += (x - originX) * (nextY - originY) - (nextX - originX) * (y - originY);
    }
    expect(twiceArea).toBeGreaterThan(0);
  }
}

/** Bidirectional maximum nearest-vertex distance across all capsule rings. */
function vertexDrift(preview: V2OutlineResult, final: V2OutlineResult): number {
  const a = preview.outlineSubpaths?.flat() ?? [];
  const b = final.outlineSubpaths?.flat() ?? [];
  expect(a.length).toBeGreaterThan(0);
  expect(b.length).toBeGreaterThan(0);
  function directed(from: number[][], to: number[][]): number {
    let maximumSquared = 0;
    for (const [x, y] of from) {
      let nearestSquared = Infinity;
      for (const [otherX, otherY] of to) {
        const dx = x - otherX;
        const dy = y - otherY;
        nearestSquared = Math.min(nearestSquared, dx * dx + dy * dy);
        if (nearestSquared === 0) break;
      }
      maximumSquared = Math.max(maximumSquared, nearestSquared);
    }
    return Math.sqrt(maximumSquared);
  }
  return Math.max(directed(a, b), directed(b, a));
}

function buildFromModeled(points: StrokePoint[], brush: BrushPreset, modeled: readonly ModeledSample[], isFinal: boolean) {
  return buildStrokeOutlineV2(points, brush, 1, { ...penInput, isFinal, modelSamples: () => modeled });
}

class RecordedPath {
  readonly rings: number[][][] = [];

  moveTo(x: number, y: number): void { this.rings.push([[x, y]]); }
  lineTo(x: number, y: number): void { this.rings.at(-1)?.push([x, y]); }
  closePath(): void { return; }
}

function captureCanvas() {
  const noop = () => undefined;
  return {
    beginPath: noop, rect: noop, clip: noop, clearRect: noop, setTransform: noop,
    resetTransform: noop, save: noop, restore: noop,
    fill: vi.fn<(path: RecordedPath, rule: CanvasFillRule) => void>(),
  };
}

describe('zero-lift-pop causal modeling', () => {
  for (const fixture of fixtures) {
    it.each(pens)(`preserves ${fixture.name} with %s at the origin and at (100000, 100000)`, (pen) => {
      const brush = brushFor(pen, fixture.smoothing);
      const profile = V2_BRUSH_PROFILES[pen];
      for (const offset of [0, 100_000]) {
        const points = fixture.points.map((sample) => ({ ...sample, x: sample.x + offset, y: sample.y + offset }));
        const modeler = new StrokeModelerV2(brush, profile);
        let frozen: ModeledSample[] = [];
        let frozenWidths: number[] = [];
        for (const sample of points) {
          modeler.feed(sample);
          const confirmed = modeler.getCommittedSamples();
          const widths = buildDynamicsProfile(modeler.getPreviewSamples(), brush, profile, 1, penInput).samples;
          const frozenCount = modeler.getFrozenCount();
          expect(frozenCount).toBeGreaterThanOrEqual(frozen.length);
          expect(frozenCount).toBeLessThanOrEqual(confirmed.length);
          expect(confirmed.slice(0, frozen.length)).toEqual(frozen);
          expect(widths.slice(0, frozen.length).map(({ radius }) => radius)).toEqual(frozenWidths);
          frozen = snapshot(confirmed.slice(0, frozenCount));
          frozenWidths = widths.slice(0, frozenCount).map(({ radius }) => radius);
        }

        const frozenCount = modeler.getFrozenCount();
        expect(frozenCount).toBeGreaterThan(0);
        const confirmed = snapshot(modeler.getCommittedSamples());
        const previewModel = snapshot(modeler.getPreviewSamples());
        const preview = buildDynamicsProfile(previewModel, brush, profile, 1, penInput).samples;
        const beforeLift = buildFromModeled(points, brush, previewModel, false);
        const finalModel = modeler.finish();
        const final = buildDynamicsProfile(finalModel, brush, profile, 1, penInput).samples;
        const afterLift = buildFromModeled(points, brush, finalModel, true);

        expect(positionDrift(preview, final, frozenCount)).toBeLessThan(liftLimit);
        expect(radiusDrift(preview, final, frozenCount)).toBeLessThan(liftLimit);
        expect(finalModel.slice(0, frozenCount)).toEqual(frozen);
        expect(final.slice(0, frozenCount).map(({ radius }) => radius)).toEqual(frozenWidths);
        expect(finalModel).toEqual(previewModel);
        expect(afterLift).toEqual(beforeLift);
        assertCapsules(afterLift);

        // The budget is polyline arc length, including the segment from the last contact.
        expect(previewModel.slice(0, confirmed.length)).toEqual(confirmed);
        expect(predictStrokeEnd(confirmed, brush)).toEqual(previewModel);
        let catchUpLength = 0;
        for (let index = confirmed.length; index < previewModel.length; index++) {
          const current = previewModel[index];
          const previous = previewModel[index - 1];
          expect(current.isEndCatchUp).toBe(true);
          catchUpLength += Math.hypot(current.x - previous.x, current.y - previous.y);
        }
        expect(catchUpLength).toBeLessThanOrEqual(Math.min(2, .75 * brush.size));
        if (fixture === slowFastArc) {
          expect(catchUpLength).toBeGreaterThan(.1);
          const firstTail = previewModel[confirmed.length];
          const lastContact = confirmed.at(-1)!;
          const velocity = lastContact.velocity!;
          const forwardMotion = (firstTail.x - lastContact.x) * velocity.x + (firstTail.y - lastContact.y) * velocity.y;
          expect(forwardMotion).toBeGreaterThan(0);
          expect(final.slice(confirmed.length).every(({ radius }) => radius <= final[confirmed.length - 1].radius)).toBe(true);
        }

        const batch = modelStrokeV2(points, brush, profile, { isFinal: true });
        const offline = buildStrokeDynamicsV2(points, brush, 1, { ...penInput, isFinal: true }).samples;
        expect(batch).toHaveLength(finalModel.length);
        expect(offline).toHaveLength(final.length);
        expect(positionDrift(finalModel, batch)).toBeLessThan(parityLimit);
        expect(positionDrift(final, offline)).toBeLessThan(parityLimit);
        expect(radiusDrift(final, offline)).toBeLessThan(parityLimit);
        expect(buildStrokeOutlineV2(points, brush, 1, { ...penInput, isFinal: true })).toEqual(afterLift);
        expect(buildStrokeOutlineV2(points, brush, 1, { ...penInput, isFinal: false })).toEqual(beforeLift);
        expect(final.every(({ x, y, radius }) => Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(radius) && radius > 0)).toBe(true);

        if (brush.smoothing === 0) {
          expect(finalModel).toEqual(batch);
          expect(finalModel).toHaveLength(points.length);
          for (let index = 1; index < points.length; index++) {
            const current = canonicalizeStrokePoint(points[index]);
            const previous = canonicalizeStrokePoint(points[index - 1]);
            const dt = current.timestamp - previous.timestamp;
            expect(finalModel[index].velocity).toEqual({ x: (current.x - previous.x) / dt, y: (current.y - previous.y) / dt });
          }
        }
      }
    });
  }

  it('begins pen placeholder pressure simulation smoothly at the sixth sample', () => {
    const brush = brushFor('fountain', 0);
    const points = Array.from({ length: 18 }, (_, index) => point(index * 2, 0, index * 2, .5));
    function widths(input: StrokePoint[], simulatePressure?: boolean): number[] {
      return buildStrokeDynamicsV2(input, brush, 1, { ...penInput, simulatePressure }).samples.map(({ radius }) => radius);
    }
    const firstFive = widths(points.slice(0, 5));
    const inferred = widths(points);
    const real = widths(points, false);
    const simulated = widths(points, true);
    expect(inferred.slice(0, 5)).toEqual(firstFive);
    expect(inferred.slice(0, 5)).toEqual(real.slice(0, 5));
    const progress = (index: number) => (inferred[index] - real[index]) / (simulated[index] - real[index]);
    expect(Math.abs(simulated[5] - real[5])).toBeGreaterThan(0.01);
    expect(progress(5)).toBeGreaterThan(0);
    expect(progress(5)).toBeLessThan(.25);
    expect(progress(15)).toBeGreaterThan(progress(5));
    expect(progress(15)).toBeLessThan(1);
  });

  it('gives canonical stationary contacts identical geometry through streaming and direct inputs', () => {
    const points = [point(.002, .002, 0, .6262), point(2.0367, 1.5234, 8.2, .7459),
      point(7.4793, 2.2345, 17, .8499), point(7.4794, 2.2349, 27.8, .4282),
      point(7.4795, 2.2348, 38.3, .3094)];
    const brush = brushFor('fountain', 0);
    const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
    for (const sample of points) modeler.feed(sample);
    const streamed = modeler.finish();
    expect(streamed).toHaveLength(points.length);
    expect(streamed.at(-1)?.pressure).toBe(canonicalizeStrokePoint(points.at(-1)!).pressure);
    const direct = buildStrokeOutlineV2(points, brush, 1, { ...penInput, isFinal: true });
    const viaCallback = buildStrokeOutlineV2(points, brush, 1, {
      ...penInput,
      isFinal: true,
      modelSamples: (canonical) => {
        expect(canonical).toEqual(points.map(canonicalizeStrokePoint));
        return streamed;
      },
    });
    expect(viaCallback).toEqual(direct);
    expect(buildStrokeOutlineV2(points, brush, 1, { ...penInput, modelSamples: streamed })).toEqual(direct);
    assertCapsules(direct);
  });

  it('uses identical live, foreground, geometry worker, and raster worker paths at zoom 0.35', () => {
    const zoom = .35;
    const offset = 100_000;
    const rasterContext = captureCanvas();
    const foregroundContext = captureCanvas();
    const liveContext = captureCanvas();
    class RasterCanvas {
      getContext() { return rasterContext; }
      transferToImageBitmap() { return {}; }
    }
    expect(resolveGeometryVariant(zoom)).toBe('compactCapsules');
    expect(resolveGeometryVariant(.5)).toBe('capsules');
    vi.stubGlobal('Path2D', RecordedPath);
    vi.stubGlobal('OffscreenCanvas', RasterCanvas);
    try {
      const strokes = fixtures.flatMap((fixture, index) => pens.map((pen): Stroke => {
        const brush = brushFor(pen, fixture.smoothing);
        const points = fixture.points.map((sample) => ({ ...sample, x: sample.x + offset, y: sample.y + offset }));
        const engineVersion = 2;
        return {
          id: `zero-pop-${index}-${pen}`, targetId: 'board:zero-pop', layerId: 'main',
          brush, points, engineVersion, ...penInput, pressureGamma: 1,
          bbox: strokeBounds({ brush, points, engineVersion }), cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
        };
      }));
      const response = performGeometryRequest({ kind: 'prepare', strokes, zoom });
      expect(response.kind).toBe('prepare');
      if (response.kind !== 'prepare') throw new Error('Missing worker geometry');
      const canvas = { width: 128, height: 128, style: {}, getContext: () => liveContext } as unknown as HTMLCanvasElement;
      const bounds = { minX: offset - 20, minY: offset - 20, maxX: offset + 160, maxY: offset + 160 };
      const tile = { width: canvas.width, height: canvas.height, scale: zoom, zoom, darkPaper: false,
        translateX: -bounds.minX * zoom, translateY: -bounds.minY * zoom, bounds };
      const camera = { x: tile.translateX, y: tile.translateY, zoom };
      const raster = new InkRasterCache();
      const tileResult = raster.render({ kind: 'render', id: 1, tile, strokeIds: strokes.map(({ id }) => id),
        delta: packRasterStrokes(strokes) });
      expect(tileResult.kind).toBe('bitmap');
      expect(rasterContext.fill).toHaveBeenCalledTimes(strokes.length);

      for (const [index, stroke] of strokes.entries()) {
        const geometry = response.geometry[index];
        const expected = geometry.outlineSubpaths ?? [];
        expect(expected.length).toBeGreaterThan(0);
        expect(expected.flat(2).every(Number.isFinite)).toBe(true);
        const foreground = cachedPreparedGeometry(stroke, zoom, false);
        drawStroke(foregroundContext as unknown as CanvasRenderingContext2D, stroke, false, false, foreground, .75);
        expect(new LiveInkLayer().paint(canvas, stroke, [], camera, 1, false, .75, false)).toBe(true);
        const renderers = { foreground: foregroundContext, live: liveContext, raster: rasterContext };
        for (const [renderer, context] of Object.entries(renderers)) {
          const [path, rule] = context.fill.mock.calls[index];
          expect(rule).toBe('nonzero');
          expect(path.rings, `${renderer} ${stroke.id}`).toEqual(expected);
        }
      }
      expect(liveContext.fill).toHaveBeenCalledTimes(strokes.length);
      expect(foregroundContext.fill).toHaveBeenCalledTimes(strokes.length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('measures causal V2 drift from the last contact frame through lift', () => {
    const rows = [...fixtures, wave].map(({ name, points, pen, smoothing }) => {
      const brush = brushFor(pen, smoothing);
      const profile = V2_BRUSH_PROFILES[pen];
      const modeler = new StrokeModelerV2(brush, profile);
      for (const sample of points) modeler.feed(sample);
      const frozenCount = modeler.getFrozenCount();
      const previewModel = snapshot(modeler.getPreviewSamples());
      const preview = buildDynamicsProfile(previewModel, brush, profile, 1, penInput).samples;
      const beforeLift = buildFromModeled(points, brush, previewModel, false);
      const finalModel = modeler.finish();
      const final = buildDynamicsProfile(finalModel, brush, profile, 1, penInput).samples;
      const afterLift = buildFromModeled(points, brush, finalModel, true);
      return {
        trajectory: name,
        frozen: frozenCount,
        causalVertices: vertexDrift(beforeLift, afterLift),
        causalCenterline: positionDrift(preview, final, frozenCount),
        causalRadius: radiusDrift(preview, final, frozenCount),
      };
    });
    console.table(rows.map((row) => ({
      trajectory: row.trajectory,
      frozen: row.frozen,
      'causal vertices (px)': row.causalVertices.toFixed(6),
      'causal centerline (px)': row.causalCenterline.toFixed(6),
      'causal radius (px)': row.causalRadius.toFixed(6),
    })));
    for (const row of rows) {
      expect(row.causalVertices, row.trajectory).toBeLessThan(liftLimit);
      expect(row.causalCenterline, row.trajectory).toBeLessThan(liftLimit);
      expect(row.causalRadius, row.trajectory).toBeLessThan(liftLimit);
    }
  });
});
