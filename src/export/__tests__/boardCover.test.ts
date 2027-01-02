// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import * as raster from '../../canvas/strokeRenderer';
import { markCameraActivity } from '../../runtime/interactionActivity';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasImage, PdfClipCard, Stroke } from '../../types/ink';
import { captureBoardCover } from '../exportEngine';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

it('bounds cover work before rendering strokes or decoding images', async () => {
  const initial = useInkStore.getInitialState();
  const board = { ...newDocument('board', 'Large board', 'large'), paper: { ...initial.boardPaper, pattern: 'blank' as const },
    artboard: { preset: 'custom' as const, width: 3200, height: 1600 } };
  const targetId = 'board:large';
  const bbox = { minX: 20, minY: 20, maxX: 40, maxY: 40 };
  const brush = { ...initial.activeBrushPreset, kind: 'gel' as const };
  const strokes: Stroke[] = Array.from({ length: 10_001 }, (_, index) => ({
    id: String(index), targetId, layerId: 'main', bbox, points: [], cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
    brush: index === 0 ? { ...brush, kind: 'highlighter' } : brush,
  }));
  const imageSource = (index: number) => `data:image/png;base64,${btoa(String(index))}`;
  const clips: PdfClipCard[] = Array.from({ length: 24 }, (_, index) => ({
    id: `clip-${index}`, targetId, x: 100, y: 100, width: 40 + index, height: 50 + index, createdAt: 0,
    sourceDocId: 'pdf', sourcePage: 1, sourceRect: bbox, imageDataUrl: imageSource(index),
  }));
  const tiny = { ...clips[0], id: 'tiny', width: 39, height: 39, imageDataUrl: imageSource(24) };
  const outside = { ...clips[0], id: 'outside', x: 4000, width: 1000, height: 1000, imageDataUrl: imageSource(25) };
  const image: CanvasImage = { id: 'image', targetId, x: 200, y: 200, width: 200, height: 200,
    createdAt: 0, imageDataUrl: imageSource(26) };
  useInkStore.setState({ documents: [board], strokesByTarget: { [targetId]: strokes },
    clipsByTarget: { [targetId]: [...clips, tiny, outside] }, imagesByTarget: { [targetId]: [image] } });

  const noop = () => undefined;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return { canvas: this, clearRect: noop, fillRect: noop, scale: noop, translate: noop, save: noop, restore: noop,
      rotate: noop, transform: noop, beginPath: noop, roundRect: noop, fill: noop, clip: noop, drawImage: noop,
      stroke: noop, measureText: () => ({ width: 10 }), fillText: noop } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
    expect([this.width, this.height]).toEqual([320, 160]);
    callback(new Blob(['cover'], { type: 'image/png' }));
  });
  const decoded = vi.fn();
  vi.stubGlobal('Image', class {
    src = '';
    decode() { decoded(this.src); return Promise.resolve(); }
  });
  const drawn = vi.fn((stroke: Stroke) => stroke.brush.kind !== 'highlighter');
  const overview = vi.spyOn(raster, 'createOverviewStrokeBatch').mockReturnValue({ add: drawn, flush: vi.fn() });
  const drawStroke = vi.spyOn(raster, 'drawStroke').mockImplementation(noop);

  await expect(captureBoardCover(board)).resolves.toMatch(/^data:image\/png;base64,/);
  expect(overview).toHaveBeenCalledExactlyOnceWith(expect.anything(), .1, expect.any(Boolean));
  expect(drawn).toHaveBeenCalledTimes(4000);
  expect(drawn.mock.calls.map(([stroke]) => stroke.id)).toEqual(expect.arrayContaining(['0', '5001', '10000']));
  expect(drawStroke).toHaveBeenCalledExactlyOnceWith(expect.anything(), strokes[0], expect.any(Boolean),
    false, undefined, expect.any(Number), false, false, undefined);
  expect(decoded.mock.calls.flat().sort()).toEqual([image.imageDataUrl, ...clips.slice(9).map((clip) => clip.imageDataUrl)].sort());

  useInkStore.setState({ strokesByTarget: {}, clipsByTarget: { [targetId]: [tiny, outside] }, imagesByTarget: {} });
  decoded.mockClear();
  await captureBoardCover(board);
  expect(decoded).not.toHaveBeenCalled();
});

it.each([3200, 1280])('uses the actual board cover scale for V2 batching with a %spx artboard', async (width) => {
  const initial = useInkStore.getInitialState();
  const targetId = 'board:v2-cover';
  const board = { ...newDocument('board', 'V2 cover', 'v2-cover'), paper: { ...initial.boardPaper, pattern: 'blank' as const },
    artboard: { preset: 'custom' as const, width, height: width / 2 } };
  const stroke: Stroke = {
    id: 'ink', targetId, layerId: 'main', engineVersion: 2,
    brush: { ...initial.activeBrushPreset, kind: 'fountain', smoothing: .5 },
    points: [{ x: 10, y: 10, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 0 },
      { x: 50, y: 30, pressure: .7, tiltX: 5, tiltY: 7, timestamp: 8 }],
    bbox: { minX: 8, minY: 8, maxX: 52, maxY: 32 },
    cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  };
  useInkStore.setState({ documents: [board], strokesByTarget: { [targetId]: [stroke] } });

  const paint = {
    clearRect: vi.fn(), fillRect: vi.fn(), scale: vi.fn(), translate: vi.fn(), save: vi.fn(), restore: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return { ...paint, canvas: this } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
    callback(new Blob(['cover'], { type: 'image/png' }));
  });
  vi.stubGlobal('Path2D', class {
    moveTo = vi.fn();
    lineTo = vi.fn();
    closePath = vi.fn();
  });

  await expect(captureBoardCover(board)).resolves.toMatch(/^data:image\/png;base64,/);
  expect(paint.scale).toHaveBeenCalledWith(320 / width, 320 / width);
  if (width > 1280) {
    expect(paint.stroke).toHaveBeenCalledOnce();
    expect(paint.moveTo).toHaveBeenCalledWith(10, 10);
    expect(paint.lineTo).toHaveBeenLastCalledWith(50, 30);
    expect(paint.fill).not.toHaveBeenCalled();
  } else {
    expect(paint.stroke).not.toHaveBeenCalled();
    expect(paint.fill).toHaveBeenCalledExactlyOnceWith(expect.any(Path2D), 'nonzero');
  }
});

it('defers board cover capture during camera motion and discards a capture interrupted by motion', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const initial = useInkStore.getInitialState();
    const board = { ...newDocument('board', 'Moving camera', 'moving'),
      paper: { ...initial.boardPaper, pattern: 'blank' as const },
      artboard: { preset: 'custom' as const, width: 1600, height: 900 } };
    useInkStore.setState({ documents: [board] });
    const noop = () => undefined;
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return { canvas: this, clearRect: noop, fillRect: noop, scale: noop, translate: noop } as unknown as CanvasRenderingContext2D;
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
      markCameraActivity();
      callback(new Blob(['cover'], { type: 'image/png' }));
    });

    markCameraActivity();
    await expect(captureBoardCover(board)).resolves.toBeNull();
    expect(context).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(250);
    await expect(captureBoardCover(board)).resolves.toBeNull();
    expect(context).toHaveBeenCalledOnce();
    expect(HTMLCanvasElement.prototype.toBlob).toHaveBeenCalledOnce();
  } finally {
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
  }
});
