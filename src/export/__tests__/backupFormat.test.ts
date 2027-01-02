import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import { MAX_PDF_MARGIN_PX } from '../../pdf/margin';
import { defaultReadingState } from '../../store/libraryState';
import type { CanvasPageFrame, DocRefCard, InkDocument, InkSelection } from '../../types/ink';
import { extractInkOSPackagesFromZip, makeInkOSPackage, readInkOSPackage, type BackupReadProgress, type ZipExtractProgress } from '../backupFormat';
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
  const svg = await generateSvg(content, bounds!, undefined, 1, undefined, () => 'data:image/png;base64,iVBORw0KGgo=');
  expect(svg).toContain('Research &amp; Notes');
  expect(svg).toContain('rotate(45)');
  expect(svg).toContain('height="80" preserveAspectRatio="xMidYMid meet"');
});

it('reserves three digits for exported clip badges and expands for longer page numbers', async () => {
  async function badgeWidth(page: number) {
    const content: InkSelection = { ...emptySelection, clips: [{
      id: 'clip', targetId: 'workspace-canvas:source:appendix', sourceDocId: 'source', sourcePage: page,
      sourceRect: { minX: 0, minY: 0, maxX: 160, maxY: 60 }, imageDataUrl: 'data:image/png;base64,AAAA',
      x: 0, y: 0, width: 160, height: 60, createdAt: 1,
    }] };
    const svg = await generateSvg(content, computeContentBounds(content)!);
    expect(svg).toContain(`>P.${page}</text>`);
    return Number(svg.match(/<rect x="5" y="5" width="(\d+)"/)?.[1]);
  }
  expect(await badgeWidth(99)).toEqual(await badgeWidth(144));
  expect(await badgeWidth(1000)).toBeGreaterThan(await badgeWidth(144));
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
  const placeholder = await generateSvg(content, bounds!);
  expect(placeholder).toContain('PDF · P.3 · linked&amp;source');
  expect(placeholder).toContain('rotate(45)');
  const svg = await generateSvg(content, bounds!, undefined, 1, undefined, undefined, () => 'data:image/png;base64,iVBORw0KGgo=');
  expect(svg).toContain('width="240" height="144" preserveAspectRatio="xMidYMid meet"');
});

describe('ZIP backup extraction', () => {
  it('extracts top-level and nested backups, skips metadata and reads the extracted files with progress', async () => {
    const zip = new JSZip();
    zip.file('first.inkos', await makeBackup('pdf', defaultReadingState));
    zip.file('folder/second.INKOS', await makeBackup('docx', defaultReadingState));
    zip.file('folder/__MACOSX/ignored.inkos', 'ignored');
    zip.file('folder/._ignored.inkos', 'ignored');
    zip.file('notes.txt', 'ignored');
    const archive = await zip.generateAsync({ type: 'uint8array' }) as Uint8Array<ArrayBuffer>;
    const extraction: ZipExtractProgress[] = [];
    const backups = await extractInkOSPackagesFromZip(new Blob([archive]), {
      onProgress: (progress) => extraction.push(progress),
    });
    expect(backups.map(({ name }) => name)).toEqual(['first.inkos', 'second.INKOS']);
    expect(extraction.map(({ stage, percent }) => [stage, percent])).toEqual([
      ['reading', 10], ['unpacking', 15], ['unpacking', 55], ['unpacking', 100],
    ]);
    const reading: BackupReadProgress[] = [];
    const restored = await readInkOSPackage(backups[0], { onProgress: (progress) => reading.push(progress) });
    expect(restored.sourceBytes).toEqual(sourceBytes);
    expect(reading.map(({ stage }) => stage)).toEqual(['reading', 'reading', 'verifying', 'verifying']);
    expect(reading.at(-1)).toEqual({ stage: 'verifying', percent: 100, completed: 1, total: 1 });
  });

  it('reports the difference between a malformed ZIP and an archive with no workspace backups', async () => {
    const zip = new JSZip();
    zip.file('notes.txt', 'ignored');
    await expect(extractInkOSPackagesFromZip(await zip.generateAsync({ type: 'uint8array' })))
      .rejects.toThrow(/未包含 .inkos 工作区备份/);
    await expect(extractInkOSPackagesFromZip(new TextEncoder().encode('not a ZIP')))
      .rejects.toThrow(/无法读取 .zip 压缩包/);
  });

  it('checks the number of eligible backups before extracting them', async () => {
    const zip = new JSZip();
    zip.file('first.inkos', 'first');
    zip.file('second.inkos', 'second');
    const updates: ZipExtractProgress[] = [];
    await expect(extractInkOSPackagesFromZip(await zip.generateAsync({ type: 'uint8array' }), {
      maxEntries: 1,
      onProgress: (progress) => updates.push(progress),
    })).rejects.toThrow(/超过 1 个上限/);
    expect(updates.map(({ stage }) => stage)).toEqual(['reading']);
  });
});
