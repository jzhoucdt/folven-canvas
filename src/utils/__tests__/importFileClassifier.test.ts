import { describe, expect, it } from 'vitest';
import { classifyDropFiles, formatSkippedDropWarning } from '../importFileClassifier';

describe('classifyDropFiles', () => {
  it('classifies mixed batches on the library shelf and rejects images and unsupported files with target-aware reasons', () => {
    const pdf = new File(['pdf'], 'paper.pdf', { type: 'application/pdf' });
    const docx = new File(['docx'], 'notes.docx');
    const pptx = new File(['pptx'], 'slides.pptx');
    const backup = new File(['inkos'], 'study.inkos');
    const zip = new File(['zip'], 'all-backups.zip', { type: 'application/zip' });
    const png = new File(['png'], 'diagram.png', { type: 'image/png' });
    const txt = new File(['txt'], 'readme.txt', { type: 'text/plain' });

    const result = classifyDropFiles([pdf, docx, pptx, backup, zip, png, txt], 'shelf');
    expect(result.accepted.map(({ file, kind }) => [file.name, kind])).toEqual([
      ['paper.pdf', 'pdf'],
      ['notes.docx', 'docx'],
      ['slides.pptx', 'pptx'],
      ['study.inkos', 'inkos'],
      ['all-backups.zip', 'zip'],
    ]);
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected[0].file.name).toBe('diagram.png');
    expect(result.rejected[0].reason).toContain('工作区');
    expect(result.rejected[1].file.name).toBe('readme.txt');
    expect(result.rejected[1].reason).toContain('PDF');
  });

  it('accepts documents, media, and backups on an open workspace window while rejecting unknown types', () => {
    const pdf = new File(['pdf'], 'chapter.pdf');
    const png = new File(['png'], 'figure.png', { type: 'image/png' });
    const mp4 = new File(['mp4'], 'lecture.mp4', { type: 'video/mp4' });
    const zip = new File(['zip'], 'bulk.zip');
    const md = new File(['md'], 'todo.md');

    const result = classifyDropFiles([pdf, png, mp4, zip, md], 'workspace');
    expect(result.accepted.map(({ kind }) => kind)).toEqual(['pdf', 'image', 'video', 'zip']);
    expect(result.rejected.map(({ file }) => file.name)).toEqual(['todo.md']);
  });

  it('rejects .inkos and .zip on workspace-resource targets with shelf-restore guidance', () => {
    const pdf = new File(['pdf'], 'reading.pdf');
    const backup = new File(['inkos'], 'archive.inkos');
    const zip = new File(['zip'], 'bulk.zip');
    const txt = new File(['txt'], 'scratch.txt');

    const result = classifyDropFiles([pdf, backup, zip, txt], 'workspace-resource');
    expect(result.accepted.map(({ file }) => file.name)).toEqual(['reading.pdf']);
    expect(result.rejected.map(({ file }) => file.name)).toEqual(['archive.inkos', 'bulk.zip', 'scratch.txt']);
    expect(result.rejected[0].reason).toContain('书架');
    expect(result.rejected[1].reason).toContain('书架');
  });

  it('classifies canvas drops by accepting images and documents while rejecting video and unknown files', () => {
    const png = new File(['png'], 'sketch.png', { type: 'image/png' });
    const pdf = new File(['pdf'], 'ref.pdf');
    const mp4 = new File(['mp4'], 'demo.mp4', { type: 'video/mp4' });
    const txt = new File(['txt'], 'notes.txt');

    const result = classifyDropFiles([png, pdf, mp4, txt], 'canvas');
    expect(result.accepted.map(({ file, kind }) => [file.name, kind])).toEqual([
      ['sketch.png', 'image'],
      ['ref.pdf', 'pdf'],
    ]);
    expect(result.rejected.map(({ file }) => file.name)).toEqual(['demo.mp4', 'notes.txt']);
    expect(result.rejected[0].reason).toContain('图片');
  });

  it('formats concise skipped-file warnings naming skipped files and accepted formats', () => {
    const single = classifyDropFiles([new File(['x'], 'notes.txt')], 'shelf');
    const singleWarning = formatSkippedDropWarning(single.rejected, single.acceptedFormatsLabel);
    expect(singleWarning.message).toContain('notes.txt');
    expect(singleWarning.message).toContain('PDF');

    const many = classifyDropFiles(
      [new File(['a'], 'a.txt'), new File(['b'], 'b.md'), new File(['c'], 'c.key')],
      'workspace-resource',
    );
    const manyWarning = formatSkippedDropWarning(many.rejected, many.acceptedFormatsLabel);
    expect(manyWarning.message).toContain('a.txt、b.md 等 3 个文件');
    expect(manyWarning.details).toContain('c.key');
  });
});
