import { afterEach, describe, expect, it, vi } from 'vitest';
import * as compact from '../../engine/compactStrokeStore';
import { appendStrokeContactPoint } from '../../engine/inkFilter';
import { buildStrokeOutline, resolveSimulatePressure, smoothPoints } from '../../engine/pressure';
import { shapeFromDrag, shapeStrokePoints } from '../../engine/shapeStroke';
import type { ShapeToolKind, Stroke, StrokePoint } from '../../types/ink';
import { performGeometryRequest, prepareStrokeGeometry, type PreparedStrokeGeometry } from '../../workers/inkGeometry';
import { strokeBounds } from '../geometry';
import { strokeGeometryCache } from '../strokeGeometryCache';
import { adaptStrokeColorForSurface, createOverviewStrokeBatch, drawStroke, strokeStyle, traceStroke } from '../strokeRenderer';

function makeStroke(points: StrokePoint[], kind: Stroke['brush']['kind'] = 'fountain'): Stroke {
  const stroke: Stroke = {
    id: 'ink', targetId: 'board:test', layerId: 'main', engineVersion: 1,
    brush: { id: kind, name: kind, kind, color: '#202124', size: 4, opacity: .8, smoothing: .65 },
    pointerType: 'pen', pressureGamma: .8, points,
    bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
  return { ...stroke, bbox: strokeBounds(stroke) };
}

function pathCommands(stroke: Stroke, geometry?: PreparedStrokeGeometry): (string | number)[][] {
  const commands: (string | number)[][] = [];
  traceStroke({
    moveTo: (...coords) => { commands.push(['move', ...coords]); },
    lineTo: (...coords) => { commands.push(['line', ...coords]); },
    quadraticCurveTo: (...coords) => { commands.push(['quadratic', ...coords]); },
    bezierCurveTo: (...coords) => { commands.push(['cubic', ...coords]); },
    ellipse: () => { commands.push(['ellipse']); },
    closePath: () => { commands.push(['close']); },
  }, stroke, geometry);
  return commands;
}

const samples: StrokePoint[] = Array.from({ length: 8 }, (_, i) => ({
  x: 10 + i * 6.25, y: 30 + Math.sin(i / 2) * 2.5,
  pressure: .3 + i * .06, tiltX: 5 + i * 2, tiltY: -10 + i, timestamp: i * 8,
}));

describe('live and committed stroke geometry', () => {
  it('batches compatible global-overview strokes and flushes before a special stroke', () => {
    const calls: string[] = [];
    const ctx = {
      beginPath: () => calls.push('begin'), moveTo: () => calls.push('move'), lineTo: () => calls.push('line'),
      stroke: () => calls.push('stroke'), save: () => {}, restore: () => {},
      set strokeStyle(_value: string) {}, set globalAlpha(_value: number) {}, set lineWidth(_value: number) {},
      set lineCap(_value: CanvasLineCap) {}, set lineJoin(_value: CanvasLineJoin) {},
    } as unknown as CanvasRenderingContext2D;
    const batch = createOverviewStrokeBatch(ctx, .2);
    const first = makeStroke(samples.slice(0, 2), 'engineering');
    const second = { ...makeStroke(samples.slice(2, 4), 'engineering'), id: 'second' };
    expect(batch.add(first)).toBe(true);
    expect(batch.add(second)).toBe(true);
    expect(calls.filter((call) => call === 'begin')).toHaveLength(1);
    const special = { ...makeStroke(samples, 'highlighter'), id: 'highlight' };
    expect(batch.add(special)).toBe(false);
    expect(calls.filter((call) => call === 'stroke')).toHaveLength(1);
    batch.flush();
    expect(calls.filter((call) => call === 'stroke')).toHaveLength(1);
  });

  it.each(['fountain', 'gel', 'ballpoint'] as const)('batches compact V2 %s only below normal zoom', (kind) => {
    const stroke = { ...makeStroke(samples, kind), engineVersion: 2 as const, points: compact.compactStrokePoints(samples) };
    expect(compact.isCompactStrokePoints(stroke.points)).toBe(true);
    const ctx = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), save: vi.fn(), restore: vi.fn() };
    const context = ctx as unknown as CanvasRenderingContext2D;
    const overview = createOverviewStrokeBatch(context, .249);
    expect(overview.add(stroke)).toBe(true);
    overview.flush();
    expect(ctx.moveTo).toHaveBeenCalledWith(samples[0].x, samples[0].y);
    expect(ctx.lineTo).toHaveBeenLastCalledWith(samples.at(-1)!.x, samples.at(-1)!.y);
    expect(ctx.stroke).toHaveBeenCalledOnce();

    for (const zoom of [.25, .35, 1]) {
      expect(createOverviewStrokeBatch(context, zoom).add(stroke)).toBe(false);
      const geometry = prepareStrokeGeometry(stroke, zoom);
      expect(geometry.outlineMode).toBe('polyline');
      expect(pathCommands(stroke, geometry).at(-1)).toEqual(['close']);
    }
    expect(ctx.stroke).toHaveBeenCalledOnce();
  });

  it('draws compact overview endpoints directly for short strokes and dots', () => {
    const ctx = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), save: vi.fn(), restore: vi.fn() };
    const overview = createOverviewStrokeBatch(ctx as unknown as CanvasRenderingContext2D, .1);
    const points = samples.slice(0, 4).map((point, index) => ({ ...point, x: 4 + index, y: 3 + index }));
    const short = { ...makeStroke(points), points: compact.compactStrokePoints(points), engineVersion: 2 as const };
    const dot = { ...short, points: compact.compactStrokePoints(points.slice(0, 1), 1) };
    expect(overview.add(short)).toBe(true);
    expect(overview.add(dot)).toBe(true);
    expect(ctx.moveTo.mock.calls).toEqual([[4, 3], [4, 3]]);
    expect(ctx.lineTo.mock.calls).toEqual([[7, 6], [4.001, 3]]);
  });

  it('does not materialize compact samples to style ink or replay a cached flat outline or shape', () => {
    const materialize = vi.spyOn(compact, 'materializeStrokePoints');
    try {
      const stroke = { ...makeStroke(samples), points: compact.compactStrokePoints(samples) };
      expect(strokeStyle(stroke).opacity).toBe(stroke.brush.opacity);
      const outline = new Float64Array([0, 0, 1, 1, 0, 1]);
      expect(pathCommands(stroke, { outlineSubpathsFlat: [outline], outlineMode: 'polyline' }))
        .toEqual([['move', 0, 0], ['line', 1, 1], ['line', 0, 1], ['close']]);
      expect(pathCommands(stroke, { outlineFlat: outline }).at(-1)).toEqual(['close']);
      expect(pathCommands({ ...stroke, snappedShape: { kind: 'line', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] } }))
        .toEqual([['move', 0, 0], ['line', 1, 1]]);
      expect(materialize).not.toHaveBeenCalled();
      const pencil = makeStroke(samples, 'pencil');
      expect(strokeStyle(pencil, stroke.points)).toEqual(strokeStyle(pencil));
      expect(materialize).toHaveBeenCalledOnce();
    } finally {
      materialize.mockRestore();
    }
  });

  it.each([.75, 1, 1.3])('traces the exact same outline after commit at zoom %s', (zoom) => {
    const live = makeStroke(samples);
    const committed = makeStroke([...samples]);
    const outline = buildStrokeOutline(smoothPoints(live.points, live.brush.smoothing), live.brush, live.pressureGamma!, {
      pointerType: live.pointerType, pressureSamples: live.points,
    });
    const livePath = pathCommands(live, prepareStrokeGeometry(live, zoom, { isFinal: false }));
    const geometry = prepareStrokeGeometry(committed, zoom);

    expect(outline.length).toBeGreaterThan(0);
    expect(geometry.outline).toEqual(outline);
    expect(livePath.filter(([command]) => command === 'quadratic').map(([, x, y]) => [x, y])).toEqual(outline);
    expect(pathCommands(committed, geometry)).toEqual(livePath);
  });

  it('uses the same decimated samples while drawing and after commit at low zoom', () => {
    const live = makeStroke(samples, 'engineering');
    const liveGeometry = prepareStrokeGeometry(live, .1);
    const committed = makeStroke([...samples], 'engineering');

    expect(liveGeometry.points?.length).toBeLessThan(samples.length);
    expect(pathCommands(live, liveGeometry)).toEqual(pathCommands(committed, prepareStrokeGeometry(committed, .1)));
  });

  it('preserves every raw corner and ruler pressure sample at low zoom', () => {
    const raw = makeStroke(samples, 'pencil');
    raw.brush.smoothing = 0;
    const ruler = { ...raw, brush: { ...raw.brush, smoothing: 1 } };
    const rawGeometry = prepareStrokeGeometry(raw, .1);
    const rulerGeometry = prepareStrokeGeometry(ruler, .1);

    expect(rawGeometry).toEqual(prepareStrokeGeometry(raw, 1));
    expect(rulerGeometry).toEqual(prepareStrokeGeometry(ruler, 1));
    expect(rulerGeometry.points?.map(({ pressure }) => pressure)).toEqual(samples.map(({ pressure }) => pressure));
    expect(rulerGeometry.outline).not.toEqual(rawGeometry.outline);
  });

  it('keeps the outline and pressure handling unchanged when the pen lifts', () => {
    const points: StrokePoint[] = [];
    for (const point of samples.slice(0, 5)) {
      appendStrokeContactPoint(points, { type: 'pointermove' }, () => ({ ...point, pressure: .5 }));
    }
    const live = makeStroke(points);
    const livePath = pathCommands(live);
    const lift = { ...samples[5], x: samples[5].x + 6, pressure: 0 };
    const readLift = vi.fn(() => lift);

    appendStrokeContactPoint(points, { type: 'pointerup' }, readLift);

    expect(readLift).not.toHaveBeenCalled();
    expect(points).toHaveLength(5);
    expect(resolveSimulatePressure(points, 'pen')).toBe(false);
    expect(resolveSimulatePressure([...points, lift], 'pen')).toBe(true);
    const committed = makeStroke([...points]);
    expect(pathCommands(committed, prepareStrokeGeometry(committed, 1))).toEqual(livePath);
    expect(pathCommands(makeStroke([...points, lift]))).not.toEqual(livePath);
  });

  it('keeps stationary contact samples with different timestamps', () => {
    const points: StrokePoint[] = [];
    appendStrokeContactPoint(points, { type: 'pointerdown' }, () => samples[0]);
    appendStrokeContactPoint(points, { type: 'pointermove' }, () => ({ ...samples[0], timestamp: 8 }));
    expect(points.map(({ timestamp }) => timestamp)).toEqual([0, 8]);
  });

  it.each([1, 2] as const)('preserves v%s live fountain geometry through the worker request', (engineVersion) => {
    const points = samples.slice(0, 3).map((point, index) => ({ ...point, pressure: .05, x: index, y: 0 }));
    const stroke = { ...makeStroke(points), engineVersion };
    const live = prepareStrokeGeometry(stroke, 1, { isFinal: false });
    const final = prepareStrokeGeometry(stroke, 1, { isFinal: true });
    if (engineVersion === 1) expect(live.outline).not.toEqual(final.outline);
    else expect(live).toEqual(final);
    expect(performGeometryRequest({ kind: 'prepare', strokes: [stroke], zoom: 1, options: { isFinal: false } }))
      .toEqual({ kind: 'prepare', geometry: [live] });
  });
});

class TestPath {
  moveTo = vi.fn();
  lineTo = vi.fn();
  quadraticCurveTo = vi.fn();
  bezierCurveTo = vi.fn();
  ellipse = vi.fn();
  closePath = vi.fn();
}

function render(stroke: Stroke, dark = false, opacity = 1, dimmed = false) {
  vi.stubGlobal('Path2D', TestPath);
  const strokes: { blur: number; width: number; color: string; opacity: number; blend: string }[] = [];
  const fills: { color: string; opacity: number }[] = [];
  const context = {
    save: vi.fn(), restore: vi.fn(), getTransform: () => ({ a: 2, b: 0 }),
    globalAlpha: 1, shadowBlur: 0, strokeStyle: '', fillStyle: '',
    lineWidth: 0, globalCompositeOperation: 'source-over', setLineDash: vi.fn(),
    stroke() {
      strokes.push({ blur: this.shadowBlur, width: this.lineWidth, color: this.strokeStyle,
        opacity: this.globalAlpha, blend: this.globalCompositeOperation });
    },
    fill() { fills.push({ color: this.fillStyle, opacity: this.globalAlpha }); },
  };
  drawStroke(context as unknown as CanvasRenderingContext2D, stroke, dark, false, undefined, opacity, dimmed);
  return { strokes, fills, context };
}

afterEach(() => {
  strokeGeometryCache.clear();
  vi.unstubAllGlobals();
});

describe('neon glow', () => {
  const stroke = makeStroke(samples.map((point) => ({ ...point, y: 30 })), 'neon');
  stroke.brush.color = '#00A8FF';

  it.each([false, true])('paints the halo, solid tube, and luminous core with isDarkSurface=%s', (dark) => {
    const { strokes, fills, context } = render(stroke, dark);
    expect(fills).toHaveLength(0);
    expect(strokes).toHaveLength(dark ? 3 : 4);
    expect(strokes[0]).toMatchObject({ color: '#00A8FF', blend: dark ? 'lighter' : 'source-over' });
    expect(strokes[0].width).toBeGreaterThan(stroke.brush.size * 2);
    expect(strokes[0].blur).toBeCloseTo(stroke.brush.size * (dark ? 2.8 : 2.2) * 2);
    expect(strokes.at(-2)).toMatchObject({ color: '#00A8FF', opacity: .76 });
    expect(strokes.at(-1)).toMatchObject({ color: dark ? '#FFFFFF' : '#ade3ff', blur: 0 });
    expect(strokes.at(-1)!.width).toBeLessThan(stroke.brush.size / 2);
    expect(stroke.bbox.maxY - 30).toBeGreaterThan(strokes[0].blur / 2 + strokes[0].width / 2);
    expect(context.restore).toHaveBeenCalledOnce();
  });
});

describe('cached static paths', () => {
  it.each([false, true])('releases outlines and reuses the compiled path with primary geometry=%s', (primary) => {
    vi.stubGlobal('Path2D', TestPath);
    const stroke = makeStroke(samples);
    const prepared = prepareStrokeGeometry(stroke, .5, { previewLegacyWithV2: true });
    const geometry = primary ? strokeGeometryCache.setGeometry(stroke, .5, prepared, true) : prepared;
    const pathCalls: Path2D[] = [];
    const context = {
      save: vi.fn(), restore: vi.fn(), globalAlpha: 1, fillStyle: '', strokeStyle: '',
      globalCompositeOperation: 'source-over', fill: vi.fn((path: Path2D) => pathCalls.push(path)),
      stroke: vi.fn(), setLineDash: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    drawStroke(context, stroke, false, true, geometry, 1, false, false, false, true);
    expect(geometry.outline).toBeUndefined();
    expect(geometry.outlineFlat).toBeUndefined();
    expect(geometry.outlineSubpaths).toBeUndefined();
    drawStroke(context, stroke, false, true, geometry, 1, false, false, false, true);

    expect(pathCalls).toHaveLength(2);
    expect(pathCalls[1]).toBe(pathCalls[0]);
    expect(strokeGeometryCache.getPath(stroke, .5, true)).toBe(primary ? pathCalls[0] : undefined);
    expect(strokeGeometryCache.getCustomGeometryPath(geometry)).toBe(primary ? undefined : pathCalls[0]);
    expect(strokeGeometryCache.stats().pathEntries).toBe(1);
  });
});

const shapeKinds: ShapeToolKind[] = ['rect', 'rounded-rect', 'ellipse', 'line', 'arrow', 'triangle'];
const shapeStroke = (shapeKind: ShapeToolKind) => {
  const shape = shapeFromDrag({ shapeKind, fillMode: 'both', color: '#AA0011', fillColor: '#EFDEBF',
    strokeWidth: 3, opacity: .6 }, { x: 10, y: 10 }, { x: 90, y: 60 }, false);
  return { ...makeStroke(shapeStrokePoints(shape, 1), 'gel'), shape };
};

describe('shape rendering', () => {
  it.each(shapeKinds)('renders the %s path', (kind) => {
    const stroke = shapeStroke(kind);
    const open = kind === 'line' || kind === 'arrow';
    const traced = pathCommands(stroke);
    expect(traced[0][0]).toBe(kind === 'ellipse' ? 'ellipse' : 'move');
    expect(traced.filter(([operation]) => operation === 'move')).toHaveLength(kind === 'ellipse' ? 0 : kind === 'arrow' ? 2 : 1);
    const { fills, strokes } = render(stroke);
    expect(fills).toEqual(open ? [] : [{ color: '#EFDEBF', opacity: .6 }]);
    expect(strokes).toMatchObject([{ color: '#AA0011', width: 3, opacity: .6 }]);
  });

  it.each(['stroke', 'fill', 'both'] as const)('applies the %s paint mode to a closed shape', (fillMode) => {
    const stroke = shapeStroke('rect');
    stroke.shape.fillMode = fillMode;
    const { fills, strokes } = render(stroke);
    expect(fills).toHaveLength(fillMode === 'stroke' ? 0 : 1);
    expect(strokes).toHaveLength(fillMode === 'fill' ? 0 : 1);
  });

  it('keeps masking tape opaque while dimmed and paints a dashed guide on reveal', () => {
    const stroke = shapeStroke('rect');
    stroke.shape.maskReveal = true;
    const covered = render(stroke, false, .3, true);
    expect(covered.fills[0]).toEqual({ color: '#EFDEBF', opacity: 1 });
    expect(covered.strokes.some(({ width }) => width === .7)).toBe(true);
    expect(covered.context.setLineDash).not.toHaveBeenCalledWith([5, 4]);

    stroke.shape.revealed = true;
    const revealed = render(stroke);
    expect(revealed.fills[0]).toEqual({ color: '#EFDEBF', opacity: .14 });
    expect(revealed.context.setLineDash).toHaveBeenCalledWith([5, 4]);
    expect(revealed.strokes.some(({ width }) => width === .7)).toBe(false);
  });
});

describe('dark-paper monochrome ink adaptation', () => {
  it('lifts near-black neutral ink to crisp chalk-white on dark paper while preserving colors and light paper', () => {
    expect(adaptStrokeColorForSurface('#1c1c1e', false, 'gel')).toBe('#1c1c1e');
    expect(adaptStrokeColorForSurface('#1c1c1e', true, 'gel')).toBe('#e8eaed');
    expect(adaptStrokeColorForSurface('#000000', true, 'fountain')).toBe('#f2f4f7');
    expect(adaptStrokeColorForSurface('#2563EB', true, 'gel')).toBe('#2563EB');
    expect(adaptStrokeColorForSurface('#1c1c1e', true, 'highlighter')).toBe('#1c1c1e');
  });
});
