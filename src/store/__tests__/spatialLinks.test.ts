// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanvasImage, DocRefCard, InkDocument, MarkdownNote, PdfClipCard, SpatialAnchor, SpatialLink, Stroke } from '../../types/ink';
import { defaultReadingState } from '../libraryState';
import {
  clipLinkId, computeSelectionAnchorBBox, createClipSpatialLink, createDocRefSpatialLink, formatSpatialAnchorLabel, getDocRefBacklinks,
  getEffectiveSpatialLinks, getSpatialLinksForTarget, hasSpatialLinkReferences, layoutSpatialBadges, linksForTarget,
  reconcileSpatialLinksAfterTargetEdit, resolveSpatialLinkJump,
} from '../spatialLinks';
import { getSpatialLinkPreviewCacheBytes, invalidateAnchorPreviewCache, MAX_PREVIEW_CACHE_BYTES, renderSpatialAnchorPreview } from '../spatialLinkPreview';
import { promoteLegacyDocumentScratchpads, resolveStudyWorkspace, switchLayoutPreset } from '../workspaceModel';

const root: InkDocument = {
  id: 'workspace', kind: 'pdf', title: 'Handout.pdf', folderId: null, tags: [], starred: false, pinned: false,
  coverDataUrl: null, sourceSha256: null, pageCount: 5, syncState: 'unsynced', trashedAt: null,
  readingState: defaultReadingState, lastOpenedAt: 0, createdAt: 0, updatedAt: 0,
};
const child: InkDocument = { ...root, id: 'child', parentWorkspaceId: root.id, title: 'Example.pdf' };
const targetId = 'pdf-scratch-doc:workspace';
const bbox = { minX: 10, minY: 20, maxX: 40, maxY: 60 };
const image: CanvasImage = { id: 'image', targetId, x: 70, y: -5, width: 20, height: 40, imageDataUrl: '', createdAt: 1 };
const clip: PdfClipCard = {
  ...image, id: 'clip', sourceDocId: child.id, sourcePage: 2, sourceRect: bbox,
};
const note: MarkdownNote = { ...image, id: 'note', x: -50, y: 50, content: 'Note', collapsed: false, updatedAt: 1 };
const stroke: Stroke = {
  id: 'stroke', targetId, layerId: 'ink', points: [], bbox, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 1, opacity: 1, smoothing: 0 },
};

describe('spatial links', () => {
  it('indexes a document reference at its canvas card and document endpoint', () => {
    const card: DocRefCard = {
      id: 'ref', targetId, docId: child.id, titleSnapshot: 'Old title', x: 10, y: 20, width: 160, height: 96,
      createdAt: 1, updatedAt: 1,
    };
    const link = createDocRefSpatialLink(root.id, card);
    const links = [link];
    const docs = [root, child];
    const config = resolveStudyWorkspace(root, docs);
    expect(link.to).toMatchObject({ kind: 'document', targetId: 'doc:child', docId: child.id });
    expect(link.from).toMatchObject({ targetId, bbox: { minX: 10, minY: 20, maxX: 170, maxY: 116 }, elementIds: [card.id] });
    expect(linksForTarget(links, targetId)).toEqual(links);
    expect(linksForTarget(links, 'doc:child')).toEqual(links);
    expect(getDocRefBacklinks(links, child.id)).toEqual([
      { link, side: 'to', localAnchor: link.to, remoteAnchor: link.from },
    ]);
    expect(getDocRefBacklinks(links, root.id)).toEqual([]);
    expect(formatSpatialAnchorLabel(link.to, config.resources, docs)).toBe(child.title);
    expect(resolveSpatialLinkJump(config, link.to, 'p0', docs)).toMatchObject({ targetId: 'doc:child', switchResourceId: child.id });

    const moved = { ...card, x: -25, width: 240 };
    const { updated } = reconcileSpatialLinksAfterTargetEdit(links, targetId, { docRefsByTarget: { [targetId]: [moved] } });
    expect(updated[0].from.bbox).toEqual({ minX: -25, minY: 20, maxX: 215, maxY: 116 });
    expect(updated[0].to).toBe(link.to);
    expect(reconcileSpatialLinksAfterTargetEdit(links, targetId, { docRefsByTarget: {} }).deletedIds).toEqual([link.id]);
  });

  it('creates directional clip anchors and reads both sides', () => {
    const link = createClipSpatialLink(root.id, clip, root.id, 'Example');
    expect(link).toEqual({
      id: clipLinkId(clip.id), workspaceId: root.id, label: 'Example', createdAt: clip.createdAt, kind: 'clip',
      updatedAt: clip.createdAt,
      from: { docId: child.id, targetId: 'pdf-page:child:2', bbox, kind: 'pdf-region', pageNumber: 2 },
      to: { docId: root.id, targetId, bbox: { minX: 70, minY: -5, maxX: 90, maxY: 35 }, kind: 'clip', elementIds: [clip.id] },
    });
    expect(getSpatialLinksForTarget([link], link.from.targetId)).toEqual([
      { link, side: 'from', localAnchor: link.from, remoteAnchor: link.to },
    ]);
    expect(getSpatialLinksForTarget([link], link.to.targetId)[0]).toMatchObject({ side: 'to', remoteAnchor: link.from });
  });

  it('merges stored and legacy links without duplicates or foreign workspace content', () => {
    const stored = createClipSpatialLink(root.id, clip, root.id, 'Stored');
    const legacy: PdfClipCard = { ...clip, id: 'legacy', targetId: 'workspace-canvas:workspace:one' };
    const childLegacy: PdfClipCard = { ...clip, id: 'child-legacy', targetId: 'pdf-scratch-page:child:3' };
    const outside: PdfClipCard = { ...clip, id: 'outside', targetId: 'board:elsewhere' };
    const docs = [root, child];
    const links = getEffectiveSpatialLinks(root.id, [stored, stored, { ...stored, id: 'foreign', workspaceId: 'elsewhere' }], {
      [targetId]: [clip, clip], [legacy.targetId]: [legacy], [childLegacy.targetId]: [childLegacy], [outside.targetId]: [outside],
    }, docs, resolveStudyWorkspace(root, docs).resources);

    expect(links.map(({ id, label }) => [id, label])).toEqual([
      ['clip-link:clip', 'Stored'], ['clip-link:legacy', 'Example'], ['clip-link:child-legacy', 'Example'],
    ]);
    expect(links[2].to.docId).toBe(child.id);
  });

  it('reconciles surviving mixed selections and deletes removed clip links', () => {
    const clipLink = createClipSpatialLink(root.id, clip, root.id);
    const selection: SpatialLink = {
      ...clipLink, id: 'selection', kind: 'link', to: { ...clipLink.to, kind: 'canvas-selection', elementIds: ['note', 'image', 'stroke', 'missing'] },
    };
    const collections = { notesByTarget: { [targetId]: [note] }, imagesByTarget: { [targetId]: [image] }, strokesByTarget: { [targetId]: [stroke] } };
    expect(computeSelectionAnchorBBox(targetId, selection.to.elementIds!, collections)).toEqual({ minX: -50, minY: -5, maxX: 90, maxY: 90 });
    expect(computeSelectionAnchorBBox(targetId, ['missing'], collections)).toBeNull();
    const { nextLinks, updated, deletedIds } = reconcileSpatialLinksAfterTargetEdit([clipLink, selection], targetId, collections);
    expect(deletedIds).toEqual([clipLink.id]);
    expect(updated).toEqual(nextLinks);
    expect(nextLinks[0].to.bbox).toEqual({ minX: -50, minY: -5, maxX: 90, maxY: 90 });
    expect(reconcileSpatialLinksAfterTargetEdit(nextLinks, targetId, collections).updated).toEqual([]);
    const moved = { ...clip, x: -100 };
    const movedResult = reconcileSpatialLinksAfterTargetEdit([clipLink], targetId, { clipsByTarget: { [targetId]: [moved] } });
    expect(movedResult.updated[0].to.bbox.minX).toBe(-100);
  });

  it('indexes 5,075 strokes once for 100 clip links and skips all reconciliation for unrelated appends', () => {
    const readStrokeId = vi.fn((id: string) => id);
    const strokes = Array.from({ length: 5075 }, (_, index) => ({
      ...stroke,
      get id() { return readStrokeId(`stroke-${index}`); },
    }));
    const clips = Array.from({ length: 100 }, (_, index) => ({ ...clip, id: `clip-${index}` }));
    const readAnchor = vi.fn((anchor: SpatialAnchor) => anchor);
    const links = clips.map((card, index) => {
      const link = createClipSpatialLink(root.id, card, root.id);
      const anchor = { ...link.to, elementIds: [card.id, `stroke-${index}`] };
      return { ...link, get to() { return readAnchor(anchor); } };
    });
    const collections = { clipsByTarget: { [targetId]: clips }, strokesByTarget: { [targetId]: strokes } };
    expect(reconcileSpatialLinksAfterTargetEdit(links, targetId, collections).updated).toHaveLength(100);
    expect(readStrokeId).toHaveBeenCalledTimes(5075);

    expect(linksForTarget(links, targetId)).toEqual(links);
    readAnchor.mockClear();
    readStrokeId.mockClear();
    const appendedIds = new Set(['new-stroke']);
    const iterations = 2000;
    let checked = 0;
    const started = performance.now();
    for (let index = 0; index < iterations; index++) {
      if (!hasSpatialLinkReferences(links, targetId, appendedIds)) checked++;
    }
    const averageMs = (performance.now() - started) / iterations;
    expect(checked).toBe(iterations);
    expect(averageMs).toBeLessThan(1);
    expect(reconcileSpatialLinksAfterTargetEdit(links, targetId, collections, appendedIds).nextLinks).toBe(links);
    expect(readAnchor).not.toHaveBeenCalled();
    expect(readStrokeId).not.toHaveBeenCalled();

    const movedClips = [{ ...clips[0], x: -100 }, ...clips.slice(1, -1)];
    const changedIds = new Set([clips[0].id, clips[99].id]);
    const result = reconcileSpatialLinksAfterTargetEdit(links, targetId, {
      ...collections, clipsByTarget: { [targetId]: movedClips },
    }, changedIds);
    expect(result.updated).toHaveLength(1);
    expect(result.updated[0].to.bbox.minX).toBe(-100);
    expect(result.deletedIds).toEqual([links[99].id]);
    expect(result.nextLinks[1]).toBe(links[1]);
  });

  it('matches managed clip and document-reference IDs even when their anchors lack element IDs', () => {
    const clipLink = createClipSpatialLink(root.id, clip, root.id);
    delete clipLink.to.elementIds;
    const card: DocRefCard = {
      id: 'ref', targetId, docId: child.id, titleSnapshot: child.title, x: 10, y: 20, width: 160, height: 96,
      createdAt: 1, updatedAt: 1,
    };
    const docLink = createDocRefSpatialLink(root.id, card);
    delete docLink.from.elementIds;
    const links = [clipLink, docLink];
    const collections = { docRefsByTarget: { [targetId]: [{ ...card, docId: 'new-document' }] } };
    const result = reconcileSpatialLinksAfterTargetEdit(links, targetId, collections, new Set([clip.id, card.id]));
    expect(result.deletedIds).toEqual([clipLink.id]);
    expect(result.updated).toMatchObject([{ id: docLink.id, to: { docId: 'new-document', targetId: 'doc:new-document' } }]);
    expect(reconcileSpatialLinksAfterTargetEdit(result.nextLinks, targetId, { docRefsByTarget: {} }, new Set([card.id])).deletedIds)
      .toEqual([docLink.id]);
  });

  it('moves and deletes clip links without accessing the target strokes', () => {
    const clipLink = createClipSpatialLink(root.id, clip, root.id);
    const getStrokes = vi.fn(() => [stroke]);
    const collections = {
      strokesByTarget: { get [targetId]() { return getStrokes(); } },
      clipsByTarget: { [targetId]: [{ ...clip, x: -100 }] },
    };
    const changedIds = new Set([clip.id]);
    const moved = reconcileSpatialLinksAfterTargetEdit([clipLink], targetId, collections, changedIds);
    expect(moved.updated[0].to.bbox.minX).toBe(-100);
    const deleted = reconcileSpatialLinksAfterTargetEdit(moved.nextLinks, targetId, {
      ...collections, clipsByTarget: { [targetId]: [] },
    }, changedIds);
    expect(deleted.deletedIds).toEqual([clipLink.id]);
    expect(getStrokes).not.toHaveBeenCalled();
  });

  it('routes across panes and labels virtual pages by display order', () => {
    const virtualDoc = { ...child, virtualPages: [{ id: 100, afterPage: 1, paper: 'blank' as const }] };
    const docs = [root, virtualDoc];
    const config = resolveStudyWorkspace(root, docs);
    const rootAnchor: SpatialAnchor = { docId: root.id, targetId: 'pdf-page:workspace:3', bbox, kind: 'pdf-region' };
    const childAnchor: SpatialAnchor = { ...rootAnchor, docId: child.id, targetId: 'pdf-page:child:100', pageNumber: 100 };
    expect(formatSpatialAnchorLabel(childAnchor, config.resources, docs)).toBe('Example · P.2');
    expect(resolveSpatialLinkJump(config, rootAnchor, 'p0', docs)).toEqual({ paneId: 'p0', pageNumber: 3, bbox, targetId: rootAnchor.targetId });
    expect(resolveSpatialLinkJump(config, childAnchor, 'p0', docs)).toEqual({
      paneId: 'p1', nextLayout: 'split-2', switchResourceId: child.id, pageNumber: 2, bbox, targetId: childAnchor.targetId,
    });
    const promoted = promoteLegacyDocumentScratchpads(config, root, [virtualDoc], new Set([targetId]));
    const split = switchLayoutPreset(promoted, 'split-2');
    expect(resolveSpatialLinkJump(split, childAnchor, 'p0', docs)).toMatchObject({ paneId: 'p1', switchResourceId: child.id });
    const canvasAnchor: SpatialAnchor = { docId: root.id, targetId, bbox, kind: 'clip' };
    const canvas = { paneId: 'p1', resourceId: 'canvas:workspace' };
    expect(resolveSpatialLinkJump({ ...split, panes: [split.panes[0], canvas] }, canvasAnchor, 'p0', docs))
      .toEqual({ paneId: 'p1', bbox, targetId });
    expect(formatSpatialAnchorLabel(canvasAnchor, promoted.resources, docs)).toBe('全局画布');
  });

  it('stacks overlapping badges even when they were assigned different sides', () => {
    const [a, b] = layoutSpatialBadges([bbox, { ...bbox, minX: 48, maxX: 90 }], {
      zoom: 1, margin: 0, frameWidth: 100, badgeWidth: 50, badgeHeight: 20,
    });
    expect(a.side).toBe('right');
    expect(b.side).toBe('left');
    expect(b.top).toBe(a.top + 22);
  });
});

describe('spatial anchor previews', () => {
  const anchor = createClipSpatialLink(root.id, { ...clip, sourceDocId: root.id }, root.id).from;
  afterEach(() => {
    document.body.replaceChildren();
    invalidateAnchorPreviewCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns null when canvas is unavailable', async () => {
    expect(await renderSpatialAnchorPreview(anchor)).toBeNull();
  });

  it('crops the mounted 2x PDF raster and invalidates or evicts cached results', async () => {
    const drawImage = vi.fn();
    vi.stubGlobal('CanvasRenderingContext2D', function () {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
    const frame = document.createElement('section');
    Object.assign(frame.dataset, { pdfDocId: root.id, pdfPageId: '2', pdfPageWidth: '200', pdfPageHeight: '300' });
    const raster = document.createElement('canvas');
    raster.className = 'pdf-page-raster';
    raster.width = 400;
    raster.height = 600;
    frame.append(raster);
    document.body.append(frame);
    const options = { documents: [root], padding: 4 };
    const first = renderSpatialAnchorPreview(anchor, options);
    expect(await first).toEqual({ dataUrl: 'data:image/png;base64,AA==', width: 76, height: 96 });
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(raster, 12, 32, 76, 96, 0, 0, 76, 96);
    expect(renderSpatialAnchorPreview(anchor, options)).toBe(first);
    invalidateAnchorPreviewCache('board:other');
    expect(renderSpatialAnchorPreview(anchor, options)).toBe(first);
    invalidateAnchorPreviewCache(anchor.targetId);
    const second = renderSpatialAnchorPreview(anchor, options);
    expect(second).not.toBe(first);
    await second;
    for (let index = 0; index < 40; index++) await renderSpatialAnchorPreview(anchor, { ...options, padding: 5 + index });
    expect(renderSpatialAnchorPreview(anchor, options)).not.toBe(second);
  });

  it('evicts least recently used raster previews until cached PNG bytes fit the 24 MiB limit', async () => {
    vi.stubGlobal('CanvasRenderingContext2D', function () {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const payload = btoa('x'.repeat(1536 * 1024));
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(`data:image/png;base64,${payload}`);
    const frame = document.createElement('section');
    Object.assign(frame.dataset, { pdfDocId: root.id, pdfPageId: '2', pdfPageWidth: '200', pdfPageHeight: '300' });
    const raster = document.createElement('canvas');
    raster.className = 'pdf-page-raster';
    raster.width = 400;
    raster.height = 600;
    frame.append(raster);
    document.body.append(frame);
    const firstOptions = { documents: [root], padding: 4 };
    const first = renderSpatialAnchorPreview(anchor, firstOptions);
    await first;
    for (let index = 0; index < 30; index++) {
      await renderSpatialAnchorPreview(anchor, { documents: [root], padding: 10 + index });
    }
    expect(getSpatialLinkPreviewCacheBytes()).toBeLessThanOrEqual(MAX_PREVIEW_CACHE_BYTES);
    expect(renderSpatialAnchorPreview(anchor, firstOptions)).not.toBe(first);
    invalidateAnchorPreviewCache();
    expect(getSpatialLinkPreviewCacheBytes()).toBe(0);
  });

  it('revokes blob URLs when cache entries are invalidated', async () => {
    vi.stubGlobal('CanvasRenderingContext2D', function () {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const frame = document.createElement('section');
    Object.assign(frame.dataset, { pdfDocId: root.id, pdfPageId: '2', pdfPageWidth: '200', pdfPageHeight: '300' });
    const raster = document.createElement('canvas');
    raster.className = 'pdf-page-raster';
    raster.width = 400;
    raster.height = 600;
    frame.append(raster);
    document.body.append(frame);
    await renderSpatialAnchorPreview(anchor, { documents: [root] });
    invalidateAnchorPreviewCache(anchor.targetId);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  });
});
