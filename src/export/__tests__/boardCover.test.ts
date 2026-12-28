// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import * as raster from '../../canvas/strokeRenderer';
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
