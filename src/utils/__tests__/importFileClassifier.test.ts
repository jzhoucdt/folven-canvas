import { describe, expect, it } from 'vitest';
import { useI18nStore } from '../../i18n';
import { classifyDropFiles, detectImportFileKind, formatSkippedDropWarning, importPickerAccept } from '../importFileClassifier';

const pdf = new File([], 'paper.pdf');
const docx = new File([], 'notes', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
const ppt = new File([], 'lecture.PPT');
const backup = new File([], 'study.inkos', { type: 'application/zip' });
const zip = new File([], 'backups.zip');
const image = new File([], 'sketch.png');
const video = new File([], 'lecture.mp4');
const text = new File([], 'readme.txt');
const files = [pdf, docx, ppt, backup, zip, image, video, text];

describe('classifyDropFiles', () => {
  it.each([
    ['shelf', ['pdf', 'docx', 'pptx', 'inkos', 'zip'], [image, video, text]],
    ['workspace', ['pdf', 'docx', 'pptx', 'inkos', 'zip', 'image', 'video'], [text]],
    ['workspace-resource', ['pdf', 'docx', 'pptx', 'image', 'video'], [backup, zip, text]],
    ['canvas', ['pdf', 'docx', 'pptx', 'inkos', 'zip', 'image'], [video, text]],
  ] as const)('classifies a mixed drop on %s without losing the original files', (target, acceptedKinds, rejectedFiles) => {
    const result = classifyDropFiles(files, target);
    expect(result.accepted.map(({ kind }) => kind)).toEqual(acceptedKinds);
    expect(result.rejected.map(({ file }) => file)).toEqual(rejectedFiles);
  });

  it('keeps identifiable documents, media and .inkos backups distinct from generic ZIP MIME types', () => {
    expect(detectImportFileKind(new File([], 'notes.DOCX', { type: 'application/zip' }))).toBe('docx');
    expect(detectImportFileKind(new File([], 'sketch.png', { type: 'application/x-zip-compressed' }))).toBe('image');
    expect(detectImportFileKind(backup)).toBe('inkos');
    expect(detectImportFileKind(new File([], 'bundle', { type: 'application/x-zip-compressed' }))).toBe('zip');
  });

  it('limits the file picker to applicable documents, backups or media', () => {
    const shelf = importPickerAccept(false).split(',');
    const resource = importPickerAccept(true).split(',');
    expect(shelf).toEqual(expect.arrayContaining(['.pdf', '.docx', '.ppt', '.pptx', '.inkos', '.zip', 'application/zip']));
    expect(resource).toEqual(expect.arrayContaining(['.pdf', '.docx', '.ppt', '.pptx', 'image/*', 'video/*']));
    expect(resource).not.toContain('.zip');
  });

  it('provides localized guidance and includes every skipped file in the details', () => {
    const { preference, setLanguage } = useI18nStore.getState();
    try {
      setLanguage('en-US');
      const single = classifyDropFiles([backup], 'workspace-resource');
      expect(single.rejected[0].reason).toContain('library shelf');
      const mixed = classifyDropFiles([backup, zip, text], 'workspace-resource');
      const warning = formatSkippedDropWarning(mixed.rejected, mixed.acceptedFormatsLabel);
      expect(warning.message).toContain('study.inkos, backups.zip and 1 more');
      expect(warning.details).toContain('readme.txt');

      setLanguage('zh-CN');
      const localized = classifyDropFiles([backup], 'workspace-resource');
      expect(localized.rejected[0].reason).toContain('书架');
      expect(formatSkippedDropWarning(localized.rejected, localized.acceptedFormatsLabel).message).toContain('study.inkos');
    } finally {
      setLanguage(preference);
    }
  });
});
