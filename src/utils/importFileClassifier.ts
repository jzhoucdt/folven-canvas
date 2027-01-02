import { t, type MessageKey } from '../i18n';
import { mediaFileKind } from './mediaFiles';

export type DropTargetKind = 'shelf' | 'workspace' | 'workspace-resource' | 'canvas';

export type ClassifiedFileKind = 'pdf' | 'docx' | 'pptx' | 'inkos' | 'zip' | 'image' | 'video';

type ImportFile = Pick<File, 'name' | 'type'>;

export interface RejectedDropFile {
  file: File;
  reason: string;
}

interface DropFileClassification {
  accepted: { file: File; kind: ClassifiedFileKind }[];
  rejected: RejectedDropFile[];
  acceptedFormatsLabel: string;
}

const documentFormats = {
  pdf: ['.pdf', 'application/pdf'],
  docx: ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  pptx: ['.pptx', '.ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.ms-powerpoint'],
} as const;

const backupFormats = {
  inkos: ['.inkos'],
  zip: ['.zip', 'application/zip', 'application/x-zip-compressed'],
} as const;

const importFormats = Object.entries({ ...documentFormats, ...backupFormats }) as [
  keyof typeof documentFormats | keyof typeof backupFormats, readonly string[],
][];

const targetFormatKeys: Record<DropTargetKind, MessageKey> = {
  shelf: 'import.formats.shelf',
  workspace: 'import.formats.workspace',
  'workspace-resource': 'import.formats.workspaceResource',
  canvas: 'import.formats.canvas',
};

export function importPickerAccept(includeMedia: boolean): string {
  const documents = Object.values(documentFormats).flat();
  const otherFormats = includeMedia ? ['image/*', 'video/*'] : Object.values(backupFormats).flat();
  return [...documents, ...otherFormats].join(',');
}

export function detectImportFileKind(file: ImportFile): ClassifiedFileKind | undefined {
  const extension = file.name.toLowerCase().match(/\.[^.]+$/)?.[0];
  const byExtension = importFormats.find(([, formats]) => extension && formats.includes(extension));
  if (byExtension) return byExtension[0];
  // Archive MIME types are often assigned to other ZIP-based formats by the OS.
  const byMime = importFormats.find(([, formats]) => formats.includes(file.type));
  return byMime?.[0] === 'zip' ? mediaFileKind(file) ?? 'zip' : byMime?.[0] ?? mediaFileKind(file);
}

export function isInkosBackupFile(file: Pick<File, 'name'>): boolean {
  return file.name.toLowerCase().endsWith(backupFormats.inkos[0]);
}

export function isWorkspaceBackupFile(file: ImportFile): boolean {
  const kind = detectImportFileKind(file);
  return kind === 'inkos' || kind === 'zip';
}

export function isWorkspaceResourceFile(file: ImportFile): boolean {
  const kind = detectImportFileKind(file);
  return kind !== undefined && kind !== 'inkos' && kind !== 'zip';
}

function dropRejection(kind: ClassifiedFileKind | undefined, target: DropTargetKind): MessageKey | undefined {
  if (!kind) return 'import.supportedFormats';
  if (target === 'shelf' && (kind === 'image' || kind === 'video')) return 'import.dropMediaInWorkspace';
  if (target === 'workspace-resource' && (kind === 'inkos' || kind === 'zip')) return 'import.dropBackupOnShelf';
  if (target === 'canvas' && kind === 'video') return 'import.dropVideoInResource';
}

export function classifyDropFiles(files: Iterable<File>, target: DropTargetKind): DropFileClassification {
  const acceptedFormatsLabel = t(targetFormatKeys[target]);
  const accepted: DropFileClassification['accepted'] = [];
  const rejected: RejectedDropFile[] = [];
  for (const file of files) {
    const kind = detectImportFileKind(file);
    const reason = dropRejection(kind, target);
    if (reason) rejected.push({ file, reason: t(reason, { formats: acceptedFormatsLabel }) });
    else if (kind) accepted.push({ file, kind });
  }
  return { accepted, rejected, acceptedFormatsLabel };
}

export function formatSkippedDropWarning(rejected: readonly RejectedDropFile[], acceptedFormatsLabel: string): {
  message: string;
  details: string;
} {
  const names = rejected.slice(0, 2).map(({ file }) => file.name).join(t('import.fileNameSeparator'));
  const total = rejected.length;
  const preview = total > 2 ? t('import.moreFileNames', { names, count: total - 2 }) : names;
  const reasons = new Set(rejected.map(({ reason }) => reason));
  const reason = reasons.size === 1 ? rejected[0].reason : t('import.supportedFormats', { formats: acceptedFormatsLabel });
  return {
    message: t('import.skippedFiles', { names: preview, reason }),
    details: rejected.map(({ file, reason }) => `${file.name} · ${reason}`).join('\n'),
  };
}
