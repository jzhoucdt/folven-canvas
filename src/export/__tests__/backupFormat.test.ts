import { describe, expect, it } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import { MAX_PDF_MARGIN_PX } from '../../pdf/margin';
import { defaultReadingState } from '../../store/libraryState';
import type { CanvasPageFrame, DocRefCard, InkDocument, InkSelection, MarkdownNote, PaperConfig, PaperTone, Stroke } from '../../types/ink';
import { makeInkOSPackage, readInkOSPackage } from '../backupFormat';
import { computeContentBounds, generateSvg } from '../vectorExport';

const sourceBytes = new TextEncoder().encode('Source document');

async function makeBackup(kind: 'pdf' | 'docx', readingState: InkDocument['readingState'], content: InkSelection = emptySelection,
  syncState: InkDocument['syncState'] = 'unsynced', coverBlobSha256?: string | null) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', sourceBytes));
  const sourceSha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const document: InkDocument = {
    id: 'source', title: 'Source', kind, sourceSha256, readingState,
    folderId: null, tags: [], starred: false, pinned: false, trashedAt: null, coverDataUrl: null, coverBlobSha256,
    pageCount: 1, syncState, createdAt: 1, updatedAt: 1, lastOpenedAt: 0,
  };
  return makeInkOSPackage({ document, content, layers: [], sourceBytes });
}

it.each(['a'.repeat(64), null, undefined])('round-trips optional cover metadata %s without requiring cover bytes', async (hash) => {
  const backup = await makeBackup('pdf', defaultReadingState, emptySelection, 'synced', hash);
  expect((await readInkOSPackage(backup)).document.coverBlobSha256).toBe(hash);
});

describe('backup reading state', () => {
  it.each(['local-only', 'cloud-only', 'pinned-offline'] as const)('round-trips a %s document', async (syncState) => {
    const restored = await readInkOSPackage(await makeBackup('pdf', defaultReadingState, emptySelection, syncState));
    expect(restored.document.syncState).toBe(syncState);
  });
  it.each([['pdf', 145], ['docx', 0], ['pdf', MAX_PDF_MARGIN_PX]] as const)(
    'round-trips a %s margin of %s pixels', async (kind, marginPx) => {
      const readingState = { ...defaultReadingState, marginPx };
      const restored = await readInkOSPackage(await makeBackup(kind, readingState));
      expect(restored.document.readingState).toEqual(readingState);
    },
  );

  it('retains the absent margin in a legacy backup', async () => {
    const restored = await readInkOSPackage(await makeBackup('pdf', defaultReadingState));
    expect(restored.document.readingState).not.toHaveProperty('marginPx');
  });

  it.each([-1, MAX_PDF_MARGIN_PX + 1, NaN])('rejects an invalid margin of %s', async (marginPx) => {
    const backup = await makeBackup('pdf', { ...defaultReadingState, marginPx });
    await expect(readInkOSPackage(backup)).rejects.toThrow('无效的 .inkos 1.0 备份');
  });
});

it('preserves a document reference on a workspace canvas through backup and SVG export', async () => {
  const card: DocRefCard = {
    id: 'reference', targetId: 'workspace-canvas:source:appendix', docId: 'referenced-doc', titleSnapshot: 'Research & Notes',
    x: 12, y: 24, width: 240, height: 144, previewMode: 'fit', previewHeight: 80, preset: 'M',
    rotation: Math.PI / 4, createdAt: 1, updatedAt: 2,
  };
  const backup = await makeBackup('pdf', defaultReadingState, { ...emptySelection, docRefs: [card] });
  const { content } = await readInkOSPackage(backup);
  expect(content.docRefs).toEqual([card]);
  const bounds = computeContentBounds(content);
  expect(bounds).not.toBeNull();
  const svg = generateSvg(content, bounds!, undefined, 1, undefined, () => 'data:image/png;base64,iVBORw0KGgo=');
  expect(svg).toContain('Research &amp; Notes');
  expect(svg).toContain('rotate(45)');
  expect(svg).toContain('height="80" preserveAspectRatio="xMidYMid meet"');
});

it('reserves three digits for exported clip badges and expands for longer page numbers', () => {
  function badgeWidth(page: number) {
    const content: InkSelection = { ...emptySelection, clips: [{
      id: 'clip', targetId: 'workspace-canvas:source:appendix', sourceDocId: 'source', sourcePage: page,
      sourceRect: { minX: 0, minY: 0, maxX: 160, maxY: 60 }, imageDataUrl: 'data:image/png;base64,AAAA',
      x: 0, y: 0, width: 160, height: 60, createdAt: 1,
    }] };
    const svg = generateSvg(content, computeContentBounds(content)!);
    expect(svg).toContain(`>P.${page}</text>`);
    return Number(svg.match(/<rect x="5" y="5" width="(\d+)"/)?.[1]);
  }
  expect(badgeWidth(99)).toEqual(badgeWidth(144));
  expect(badgeWidth(1000)).toBeGreaterThan(badgeWidth(144));
});

it('preserves a page frame reference and exports its geometry when its source is unavailable', async () => {
  const frame: CanvasPageFrame & { imageDataUrl: string } = {
    id: 'frame', targetId: 'workspace-canvas:source:appendix', docId: 'linked&source', page: 3,
    x: 12, y: 24, w: 240, h: 144, rotation: Math.PI / 4, z: 2, createdAt: 1, imageDataUrl: 'unneeded-copy',
  };
  const backup = await makeBackup('pdf', defaultReadingState, { ...emptySelection, pageFrames: [frame] });
  const { content } = await readInkOSPackage(backup);
  expect(content.pageFrames).toEqual([expect.objectContaining({ id: 'frame', docId: 'linked&source', page: 3, z: 2 })]);
  expect(content.pageFrames[0]).not.toHaveProperty('imageDataUrl');
  const bounds = computeContentBounds(content);
  expect(bounds).not.toBeNull();
  const placeholder = generateSvg(content, bounds!);
  expect(placeholder).toContain('PDF · P.3 · linked&amp;source');
  expect(placeholder).toContain('rotate(45)');
  const svg = generateSvg(content, bounds!, undefined, 1, undefined, undefined, () => 'data:image/png;base64,iVBORw0KGgo=');
  expect(svg).toContain('width="240" height="144" preserveAspectRatio="xMidYMid meet"');
});

describe('backup paper custom hex validation', () => {
  async function makeBackupWithPaper(paper: PaperConfig) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', sourceBytes));
    const sourceSha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const document: InkDocument = {
      id: 'source', title: 'Source', kind: 'pdf', sourceSha256, readingState: defaultReadingState,
      folderId: null, tags: [], starred: false, pinned: false, trashedAt: null, coverDataUrl: null,
      pageCount: 1, syncState: 'unsynced', createdAt: 1, updatedAt: 1, lastOpenedAt: 0,
      paper,
    };
    return makeInkOSPackage({ document, content: emptySelection, layers: [], sourceBytes, paper });
  }

  it.each([
    { customBgColor: '#112233', customLineColor: '#abc' },
    { customBgColor: '112233', customLineColor: '  #ABCDEF  ' },
    { customBgColor: '000', customLineColor: 'fff' },
  ])('round-trips valid custom paper hex colors %o', async ({ customBgColor, customLineColor }) => {
    const paper: PaperConfig = { pattern: 'grid', tone: 'kokuyo', spacing: 28, opacity: 0.8, customBgColor, customLineColor };
    const restored = await readInkOSPackage(await makeBackupWithPaper(paper));
    expect(restored.paper).toEqual(paper);
  });

  it.each([
    { customBgColor: '#1234' },
    { customBgColor: '#gggggg' },
    { customLineColor: 'not-a-hex' },
    { customBgColor: 123456 as unknown as string },
  ])('rejects invalid custom paper hex colors %o', async (patch) => {
    const paper: PaperConfig = { pattern: 'grid', tone: 'kokuyo', spacing: 28, opacity: 0.8, ...patch };
    const backup = await makeBackupWithPaper(paper);
    await expect(readInkOSPackage(backup)).rejects.toThrow('无效的 .inkos 1.0 备份');
  });
});

describe('generateSvg dark-paper parity', () => {
  const stroke: Stroke = {
    id: 'hl-1',
    targetId: 'board:test',
    layerId: 'layer-1',
    brush: { id: 'hl', name: 'Highlighter', kind: 'highlighter', color: '#ffee00', size: 12, opacity: 0.5, smoothing: 0.2 },
    points: [
      { x: 10, y: 20, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 80, y: 20, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    bbox: { minX: 4, minY: 14, maxX: 86, maxY: 26 },
    cluster_id: null,
    dirty: false,
    createdAt: 1,
    updatedAt: 1,
  };
  const note: MarkdownNote = {
    id: 'note-1', targetId: 'board:test', x: 10, y: 40, width: 180, height: 90,
    content: 'Hello dark paper', collapsed: false, createdAt: 1, updatedAt: 1,
  };
  const card: DocRefCard = {
    id: 'card-1', targetId: 'board:test', docId: 'doc-1', titleSnapshot: 'Ref',
    x: 200, y: 40, width: 160, height: 100, previewMode: 'fit', previewHeight: 60, preset: 'M',
    createdAt: 1, updatedAt: 1,
  };
  const content: InkSelection = { ...emptySelection, strokes: [stroke], notes: [note], docRefs: [card] };
  const bounds = { minX: 0, minY: 0, maxX: 400, maxY: 200 };
  const basePaper: PaperConfig = { pattern: 'ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 };

  function expectSvgTheme(svg: string, dark: boolean) {
    expect(svg).toContain(`mix-blend-mode:${dark ? 'screen' : 'multiply'}`);
    expect(svg).toContain(`fill="${dark ? '#ecedef' : '#16171a'}"`);
    expect(svg).toContain(`fill="${dark ? '#17181b' : '#fff'}"`);
    expect(svg).toContain(`fill="${dark ? '#24262d' : '#f0f1f5'}"`);
  }

  it.each([
    ['dark preset', { ...basePaper, tone: 'dark' as PaperTone }, true],
    ['chalkboard preset', { ...basePaper, tone: 'chalkboard' as PaperTone }, true],
    ['blueprint preset', { ...basePaper, tone: 'blueprint' as PaperTone }, true],
    ['kokuyo preset', { ...basePaper, tone: 'kokuyo' as PaperTone }, false],
    ['white preset', { ...basePaper, tone: 'white' as PaperTone }, false],
    ['auto preset', { ...basePaper, tone: 'auto' as PaperTone }, false],
    ['#-prefixed 6-digit dark custom hex on light tone', { ...basePaper, tone: 'white' as PaperTone, customBgColor: '#112233' }, true],
    ['#-prefixed 3-digit dark custom hex with whitespace', { ...basePaper, tone: 'white' as PaperTone, customBgColor: '  #123  ' }, true],
    ['#-prefixed light custom hex on dark tone', { ...basePaper, tone: 'dark' as PaperTone, customBgColor: '#FAF8F0' }, false],
    ['hash-less dark customBgColor ignored on light tone', { ...basePaper, tone: 'kokuyo' as PaperTone, customBgColor: '112233' }, false],
    ['hash-less light customBgColor ignored on dark tone', { ...basePaper, tone: 'dark' as PaperTone, customBgColor: 'ffffff' }, true],
    ['unknown paper tone falls back to light', { ...basePaper, tone: 'unknown-tone' as PaperTone }, false],
  ])('matches dark-paper styling for %s', (_label, paper, expectedDark) => {
    const svg = generateSvg(content, bounds, paper);
    expectSvgTheme(svg, expectedDark);
  });

  it('defaults to light-paper styling when paper is omitted', () => {
    const svg = generateSvg(content, bounds);
    expectSvgTheme(svg, false);
  });
});
