// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import RBush from 'rbush';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrokeSpatialIndex, computePointsBBox } from '../../engine/spatialIndex';
import { newDocument } from '../../store/library';
import type { TargetSpatialLink } from '../../store/spatialLinks';
import { useInkStore } from '../../store/useInkStore';
import type {
  BBox,
  CanvasImage,
  CanvasPageFrame,
  DocRefCard,
  InkSelection,
  MarkdownNote,
  PdfClipCard,
  Stroke,
} from '../../types/ink';
import { CanvasEntitySpatialIndex } from '../canvasEntitySpatialIndex';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { CanvasStrokeIndex } from '../canvasStrokeIndex';
import { boxCorners, intersectsPolygon, objectCorners, pointInPolygon, preparePolygon, type Point } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import { areaSelectionIds, areaSpatialAnchorIds, selectedElementIds, spatialAnchorSelectionId } from '../selection';

const targetId = 'board:entity-index-test' as const;

function makeNote(id: string, overrides: Partial<MarkdownNote> = {}): MarkdownNote {
  return {
    id,
    targetId,
    x: 0,
    y: 0,
    width: 100,
    height: 60,
    content: 'note',
    collapsed: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeImage(id: string, overrides: Partial<CanvasImage> = {}): CanvasImage {
  return {
    id,
    targetId,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    imageDataUrl: 'data:image/png;base64,aW5r',
    createdAt: 1,
    ...overrides,
  };
}

function makeClip(id: string, overrides: Partial<PdfClipCard> = {}): PdfClipCard {
  return {
    id,
    targetId,
    sourceDocId: 'pdf-1',
    sourcePage: 1,
    sourceRect: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
    imageDataUrl: 'data:image/png;base64,aW5r',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdAt: 1,
    ...overrides,
  };
}

function makeDocRef(id: string, overrides: Partial<DocRefCard> = {}): DocRefCard {
  return {
    id,
    targetId,
    docId: 'doc-1',
    titleSnapshot: 'Doc 1',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makePageFrame(id: string, z: number, overrides: Partial<CanvasPageFrame> = {}): CanvasPageFrame {
  return {
    id,
    targetId,
    docId: 'pdf-1',
    page: z,
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    z,
    createdAt: 1,
    ...overrides,
  };
}

function makeAnchor(id: string, bbox: BBox, elementIds?: string[]): TargetSpatialLink {
  const localAnchor = {
    docId: 'entity-index-test',
    targetId,
    bbox,
    kind: 'canvas-selection' as const,
    ...(elementIds ? { elementIds } : {}),
  };
  const remoteAnchor = {
    docId: 'other',
    targetId: 'board:other' as const,
    bbox: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    kind: 'canvas-selection' as const,
  };
  return {
    side: 'from',
    localAnchor,
    remoteAnchor,
    link: {
      id,
      workspaceId: 'ws-1',
      from: localAnchor,
      to: remoteAnchor,
      kind: 'link',
      createdAt: 1,
    },
  };
}

function makeStroke(id: string, maskReveal = false): Stroke {
  return {
    id,
    targetId,
    layerId: 'main',
    cluster_id: null,
    dirty: true,
    createdAt: 1,
    updatedAt: 1,
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
    bbox: { minX: 10, minY: 10, maxX: 60, maxY: 60 },
    points: [
      { x: 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 60, y: 60, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    ...(maskReveal
      ? {
          shape: {
            kind: 'rect' as const,
            x1: 10,
            y1: 10,
            x2: 60,
            y2: 60,
            fillMode: 'fill' as const,
            strokeColor: '#202124',
            fillColor: '#DFD5BF',
            strokeWidth: 2,
            opacity: 1,
            maskReveal: true,
            revealed: false,
          },
        }
      : {}),
  };
}

/** Reference naive implementation matching pre-optimization intersectsPolygon. */
function naiveIntersectsPolygon(path: readonly Point[], polygon: readonly Point[], closed = false): boolean {
  if (path.some((p) => pointInPolygon(p, polygon))) return true;
  if (closed && polygon.some((p) => pointInPolygon(p, path))) return true;
  const side = (a: Point, b: Point, p: Point) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  return path.some((a, i) => {
    const b = path[i + 1] ?? (closed ? path[0] : undefined);
    return Boolean(
      b &&
        polygon.some((c, j) => {
          const d = polygon[(j + 1) % polygon.length];
          return (
            side(a, b, c) * side(a, b, d) <= 0 &&
            side(c, d, a) * side(c, d, b) <= 0 &&
            Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) <= Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) &&
            Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) <= Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y))
          );
        }),
    );
  });
}

describe('CanvasEntitySpatialIndex', () => {
  afterEach(() => vi.restoreAllMocks());

  it('supports bulk initial load and incremental add, move, resize, rotate, reorder, visibility, and delete without stale boxes', () => {
    const index = new CanvasEntitySpatialIndex();
    const loadSpy = vi.spyOn(RBush.prototype, 'load');
    const insertSpy = vi.spyOn(RBush.prototype, 'insert');
    const removeSpy = vi.spyOn(RBush.prototype, 'remove');

    const noteA = makeNote('n-a', { x: 0, y: 0, width: 100, height: 50 });
    const noteB = makeNote('n-b', { x: 500, y: 500, width: 80, height: 40, rotation: Math.PI / 4 });
    const imageA = makeImage('img-a', { x: 200, y: 200 });
    const clipA = makeClip('clip-a', { x: 300, y: 300 });
    const docRefA = makeDocRef('doc-a', { x: 400, y: 400 });
    const frameA = makePageFrame('pf-a', 1, { x: 50, y: 50 });
    const anchorA = makeAnchor('anc-a', { minX: 600, minY: 600, maxX: 700, maxY: 700 }, ['stroke-1']);

    const initial = {
      notes: [noteA, noteB],
      images: [imageA],
      clips: [clipA],
      docRefs: [docRefA],
      pageFrames: [frameA],
      targetAnchors: [anchorA],
    };

    index.sync(initial);
    expect(index.size).toBe(7);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy).not.toHaveBeenCalled();

    // Re-syncing identical references is a no-op.
    index.sync(initial);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();

    // Non-geometric edit (text change) updates entity without mutating RBush.
    const editedNoteA = { ...noteA, content: 'updated text' };
    index.sync({ ...initial, notes: [editedNoteA, noteB] });
    expect(insertSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(index.queryPoint({ x: 10, y: 10 }).notes[0].content).toBe('updated text');

    // Move + rotate noteA to a new position: old box must no longer match, new box must match.
    const movedNoteA = { ...editedNoteA, x: 1000, y: 1000, rotation: Math.PI / 2 };
    index.sync({ ...initial, notes: [movedNoteA, noteB] });
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(index.queryPoint({ x: 10, y: 10 }).notes).toEqual([]);
    // Rotated by +90deg around (1000, 1000): local (100, 50) -> (950, 1100), so (975, 1050) is inside.
    expect(index.queryPoint({ x: 975, y: 1050 }).notes.map((n) => n.id)).toEqual(['n-a']);

    // Reorder notes (swap order): order preserved in query results without RBush mutation.
    insertSpy.mockClear();
    removeSpy.mockClear();
    const noteC = makeNote('n-c', { x: 950, y: 1000, width: 60, height: 100 });
    index.sync({ ...initial, notes: [movedNoteA, noteC, noteB] });
    expect(index.queryPoint({ x: 975, y: 1050 }).notes.map((n) => n.id)).toEqual(['n-a', 'n-c']);
    index.sync({ ...initial, notes: [noteC, movedNoteA, noteB] });
    expect(index.queryPoint({ x: 975, y: 1050 }).notes.map((n) => n.id)).toEqual(['n-c', 'n-a']);

    // Delete / hide visibility: removed cleanly.
    index.sync({ ...initial, notes: [noteB], images: [], targetAnchors: [] });
    expect(index.size).toBe(4);
    expect(index.queryPoint({ x: 975, y: 1050 }).notes).toEqual([]);
    expect(index.queryPoint({ x: 250, y: 250 }).images).toEqual([]);
    expect(index.queryAnchorsForSelection({ minX: 0, minY: 0, maxX: 1000, maxY: 1000 }, ['stroke-1'])).toEqual([]);
  });

  it('matches linear areaSelectionIds and areaSpatialAnchorIds across rotated notes, z-ordered pageFrames, overlapping cards, and bound anchors', () => {
    const notes = [
      makeNote('rot-note', { x: 100, y: 100, width: 120, height: 40, rotation: Math.PI / 3, skew: 0.15 }),
      makeNote('far-note', { x: 2000, y: 2000, width: 100, height: 50 }),
    ];
    // Intentionally unsorted z-order in input.
    const pageFrames = [
      makePageFrame('pf-high', 10, { x: 0, y: 0, w: 200, h: 200 }),
      makePageFrame('pf-low', 2, { x: 0, y: 0, w: 200, h: 200 }),
      makePageFrame('pf-mid', 5, { x: 0, y: 0, w: 200, h: 200 }),
    ];
    const images = [makeImage('img-1', { x: 0, y: 0, width: 200, height: 200 })];
    const clips = [makeClip('clip-1', { x: 0, y: 0, width: 200, height: 200 })];
    const docRefs = [makeDocRef('doc-1', { x: 0, y: 0, width: 200, height: 200 })];
    const anchors = [
      // Bound to rot-note, but anchor bbox is far away from the lasso!
      makeAnchor('bound-far', { minX: 4000, minY: 4000, maxX: 4100, maxY: 4100 }, ['rot-note']),
      // Bound to an unselected element, bbox inside lasso (should be excluded when elements.size > 0).
      makeAnchor('bound-other', { minX: 10, minY: 10, maxX: 50, maxY: 50 }, ['unselected-id']),
      // Unbound anchor covered >= 55%.
      makeAnchor('unbound-covered', { minX: 20, minY: 20, maxX: 80, maxY: 80 }),
      // Unbound anchor covered < 55%.
      makeAnchor('unbound-partial', { minX: 80, minY: 20, maxX: 280, maxY: 80 }),
    ];

    const objects = { notes, images, clips, docRefs, pageFrames };
    const entityIndex = new CanvasEntitySpatialIndex();
    entityIndex.sync({ ...objects, targetAnchors: anchors });

    const layerRanks: Record<string, number> = {
      'pf-high': 2,
      'pf-low': 1,
      'pf-mid': 2,
      'img-1': 1,
      'clip-1': 1,
      'doc-1': 1,
    };
    const getCardLayerRank = (card: { id: string }) => layerRanks[card.id] ?? 0;

    // 1. Grazing marquee over stacked cards (no foreground, coverage < 0.55) -> must pick pf-high (highest rank + highest z).
    const grazeRegion: BBox = { minX: 10, minY: 10, maxX: 50, maxY: 50 };
    const grazePoly = boxCorners(grazeRegion);
    const linearGraze = areaSelectionIds(grazePoly, grazeRegion, [], objects, { getCardLayerRank });
    const indexedGraze = areaSelectionIds(grazePoly, grazeRegion, [], objects, { getCardLayerRank, entityIndex, isRect: true });
    expect(indexedGraze).toEqual(['pf-high']);
    expect(indexedGraze).toEqual(linearGraze);

    // 2. Lasso hitting rotated note and >= 55% of cards.
    const lasso = [
      { x: -5, y: -5 },
      { x: 160, y: -5 },
      { x: 180, y: 210 },
      { x: -5, y: 210 },
    ];
    const lassoRegion = computePointsBBox(lasso);
    const linearLasso = areaSelectionIds(lasso, lassoRegion, [], objects, { getCardLayerRank });
    const indexedLasso = areaSelectionIds(lasso, lassoRegion, [], objects, { getCardLayerRank, entityIndex, isRect: false });
    expect(indexedLasso).toEqual(linearLasso);
    expect(indexedLasso).toContain('rot-note');
    expect(indexedLasso).toContain('pf-low');
    expect(indexedLasso).toContain('pf-mid');
    expect(indexedLasso).toContain('pf-high');

    // 3. Spatial anchors: bound-far MUST be selected via reverse map, bound-other excluded, unbound-covered included.
    const linearAnchors = areaSpatialAnchorIds(lasso, linearLasso, anchors);
    const indexedAnchors = areaSpatialAnchorIds(lasso, indexedLasso, anchors, { entityIndex, region: lassoRegion, isRect: false });
    expect(indexedAnchors).toEqual(linearAnchors);
    expect(indexedAnchors).toEqual([
      spatialAnchorSelectionId(anchors[0]),
      spatialAnchorSelectionId(anchors[2]),
    ]);

    // 4. Spatial anchors with empty elementIds: bound-other falls back to bbox coverage.
    const smallRegion: BBox = { minX: 0, minY: 0, maxX: 90, maxY: 90 };
    const smallPoly = boxCorners(smallRegion);
    const linearEmpty = areaSpatialAnchorIds(smallPoly, [], anchors);
    const indexedEmpty = areaSpatialAnchorIds(smallPoly, [], anchors, { entityIndex, region: smallRegion, isRect: true });
    expect(indexedEmpty).toEqual(linearEmpty);
    expect(indexedEmpty).toContain(spatialAnchorSelectionId(anchors[1]));
    expect(indexedEmpty).toContain(spatialAnchorSelectionId(anchors[2]));
  });
});

describe('intersectsPolygon pruning parity', () => {
  it('matches naive intersectsPolygon across rectangles, concave lassos, self-intersecting polygons, and single-point paths', () => {
    const rectPoly = boxCorners({ minX: 20, minY: 30, maxX: 120, maxY: 90 });
    const concavePoly: Point[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 70, y: 100 },
      { x: 70, y: 30 },
      { x: 30, y: 30 },
      { x: 30, y: 100 },
      { x: 0, y: 100 },
    ];
    const figureEight: Point[] = [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
    ];

    const paths: readonly (readonly Point[])[] = [
      [{ x: -50, y: -50 }, { x: -10, y: -10 }], // disjoint
      [{ x: 40, y: 50 }, { x: 60, y: 60 }], // strictly inside rect, inside concave notch
      [{ x: 10, y: 10 }, { x: 90, y: 10 }], // inside concave top bar
      [{ x: 40, y: 50 }, { x: 60, y: 80 }], // inside concave U-hole (outside concave poly!)
      [{ x: -10, y: 50 }, { x: 150, y: 50 }], // crossing left-to-right
      [{ x: 50, y: 50 }], // single point
      [{ x: 120, y: 90 }], // single point on rect boundary
      objectCorners(makeNote('big', { x: -20, y: -20, width: 200, height: 200, rotation: 0.3 })), // encloses polygon
      objectCorners(makeNote('rot', { x: 50, y: 50, width: 40, height: 20, rotation: 0.7 })),
    ];

    for (const poly of [rectPoly, concavePoly, figureEight]) {
      const prepared = preparePolygon(poly);
      for (const closed of [false, true]) {
        for (const path of paths) {
          const expected = naiveIntersectsPolygon(path, poly, closed);
          expect(intersectsPolygon(path, poly, closed)).toBe(expected);
          expect(intersectsPolygon(path, poly, closed, { prepared })).toBe(expected);
        }
      }
    }
  });
});

function CanvasHarness({ onSelection, onClipSource }: {
  onSelection: (get: () => InkSelection) => void;
  onClipSource?: (docId: string, page: number) => void;
}) {
  const { getSelection } = useCanvasInteraction();
  useEffect(() => { onSelection(() => getSelection(targetId)!); }, [getSelection, onSelection]);
  return <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} onClipSource={onClipSource} />;
}

describe('maskCount tracking and InkCanvas mask hover guard', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let selection: () => InkSelection;

  beforeEach(() => {
    const board = newDocument('board', 'Mask guard test', 'entity-index-test');
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('accurately tracks maskCount across load, insert, remove, clear, and CanvasStrokeIndex updates', () => {
    const spatial = new StrokeSpatialIndex();
    expect(spatial.maskCount).toBe(0);

    const normal = makeStroke('s1', false);
    const mask1 = makeStroke('m1', true);
    const mask2 = makeStroke('m2', true);

    spatial.load([normal, mask1]);
    expect(spatial.maskCount).toBe(1);

    spatial.insert(mask2);
    expect(spatial.maskCount).toBe(2);

    // Replacing mask1 with a non-mask decrements maskCount.
    spatial.insert({ ...mask1, shape: { ...mask1.shape!, maskReveal: false } });
    expect(spatial.maskCount).toBe(1);

    spatial.remove(mask2.id);
    expect(spatial.maskCount).toBe(0);

    spatial.load([mask1, mask2]);
    expect(spatial.maskCount).toBe(2);
    spatial.clear();
    expect(spatial.maskCount).toBe(0);

    const canvasIndex = new CanvasStrokeIndex();
    canvasIndex.setSource([normal]);
    expect(canvasIndex.maskCount).toBe(0);
    canvasIndex.setSource([normal, mask1]);
    expect(canvasIndex.maskCount).toBe(1);
    canvasIndex.setSource([normal]);
    expect(canvasIndex.maskCount).toBe(0);
  });

  it('performs zero RBush queryViewport calls on pointer move when maskCount === 0 and detects masks immediately once added', async () => {
    const normal = makeStroke('s-normal', false);
    const mask = makeStroke('s-mask', true);
    const onClipSource = vi.fn();

    useInkStore.setState({ activeTool: 'select-rect', strokesByTarget: { [targetId]: [normal] } });
    await act(() =>
      root.render(
        <CanvasInteractionProvider onOpenPdf={() => undefined}>
          <CanvasHarness onSelection={(get) => { selection = get; }} onClipSource={onClipSource} />
        </CanvasInteractionProvider>,
      ),
    );

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const querySpy = vi.spyOn(StrokeSpatialIndex.prototype, 'queryViewport');

    // Pointer move and enter on a zero-mask board must NOT query the stroke RBush.
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse', pointerId: 1, clientX: 30, clientY: 30, bubbles: true }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', pointerId: 1, clientX: 35, clientY: 35, bubbles: true }));
    });
    expect(querySpy).not.toHaveBeenCalled();
    expect(canvas.dataset.wheelZone).toBeUndefined();

    // Add a mask-reveal shape: pointer move immediately queries and activates mask-tape hover.
    await act(async () => {
      useInkStore.setState({ strokesByTarget: { [targetId]: [normal, mask] } });
    });
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', pointerId: 1, clientX: 35, clientY: 35, bubbles: true }));
    });
    expect(querySpy).toHaveBeenCalled();
    expect(canvas.dataset.wheelZone).toBe('mask-tape');

    // Click and double-click work via entityIndex for rotated notes and z-ordered page frames too.
    const rotatedNote = makeNote('rot-note', { x: 200, y: 200, width: 100, height: 40, rotation: Math.PI / 2 });
    const lowFrame = makePageFrame('pf-low', 1, { x: 400, y: 400, w: 100, h: 100 });
    const highFrame = makePageFrame('pf-high', 5, { x: 400, y: 400, w: 100, h: 100 });
    await act(async () => {
      useInkStore.setState({
        notesByTarget: { [targetId]: [rotatedNote] },
        pageFramesByTarget: { [targetId]: [highFrame, lowFrame] },
      });
    });

    Object.assign(canvas, { setPointerCapture: () => undefined, hasPointerCapture: () => true, releasePointerCapture: () => undefined });
    // Click inside rotatedNote (rotated +90deg around (200, 200): x in [160, 200], y in [200, 300]).
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 1, clientX: 180, clientY: 250, button: 0, buttons: 1, bubbles: true }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 180, clientY: 250, button: 0, buttons: 0, bubbles: true }));
    });
    expect(selectedElementIds(selection())).toEqual(['rot-note']);

    // Click inside overlapping z-ordered pageFrames -> selects pf-high.
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 1, clientX: 450, clientY: 450, button: 0, buttons: 1, bubbles: true }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 450, clientY: 450, button: 0, buttons: 0, bubbles: true }));
    });
    expect(selectedElementIds(selection())).toEqual(['pf-high']);

    // Double-click inside overlapping z-ordered pageFrames -> opens pf-high (page 5).
    act(() => {
      canvas.dispatchEvent(new MouseEvent('dblclick', { clientX: 450, clientY: 450, bubbles: true }));
    });
    expect(onClipSource).toHaveBeenCalledExactlyOnceWith(highFrame.docId, highFrame.page);
  });
});
