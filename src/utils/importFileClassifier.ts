import { mediaFileKind } from './mediaFiles';

export type DropTargetKind = 'shelf' | 'workspace' | 'workspace-resource' | 'canvas';

export type ClassifiedFileKind = 'pdf' | 'docx' | 'pptx' | 'inkos' | 'zip' | 'image' | 'video';

export interface AcceptedDropFile {
  file: File;
  kind: ClassifiedFileKind;
}

export interface RejectedDropFile {
  file: File;
  reason: string;
}

export interface DropFileClassification {
  accepted: AcceptedDropFile[];
  rejected: RejectedDropFile[];
  acceptedFormatsLabel: string;
}

const ACCEPTED_FORMATS_BY_TARGET: Record<DropTargetKind, string> = {
  shelf: 'PDF、DOCX、PPT/PPTX、.inkos 或 .zip 备份',
  workspace: 'PDF、DOCX、PPT/PPTX、图片、视频、.inkos 或 .zip 备份',
  'workspace-resource': 'PDF、DOCX、PPT/PPTX、图片或视频',
  canvas: '图片（PNG、JPG、WebP、GIF、SVG）或文档',
};

export function isPdfFile(file: Pick<File, 'name' | 'type'>): boolean {
  return /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
}

export function isDocxFile(file: Pick<File, 'name' | 'type'>): boolean {
  return /\.docx$/i.test(file.name)
    || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
}

export function isPptxFile(file: Pick<File, 'name' | 'type'>): boolean {
  return /\.pptx?$/i.test(file.name)
    || file.type === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    || file.type === 'application/vnd.ms-powerpoint';
}

export function isInkosBackupFile(file: Pick<File, 'name'>): boolean {
  return /\.inkos$/i.test(file.name);
}

export function isZipArchiveFile(file: Pick<File, 'name' | 'type'>): boolean {
  return /\.zip$/i.test(file.name)
    || file.type === 'application/zip'
    || file.type === 'application/x-zip-compressed';
}

export function isCanvasImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  return file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name);
}

function detectFileKind(file: File): ClassifiedFileKind | null {
  if (isPdfFile(file)) return 'pdf';
  if (isDocxFile(file)) return 'docx';
  if (isPptxFile(file)) return 'pptx';
  if (isInkosBackupFile(file)) return 'inkos';
  if (isZipArchiveFile(file)) return 'zip';
  const media = mediaFileKind(file);
  if (media) return media;
  return null;
}

export function classifyDropFiles(files: Iterable<File>, target: DropTargetKind): DropFileClassification {
  const accepted: AcceptedDropFile[] = [];
  const rejected: RejectedDropFile[] = [];
  const acceptedFormatsLabel = ACCEPTED_FORMATS_BY_TARGET[target];

  for (const file of files) {
    const kind = detectFileKind(file);
    if (target === 'shelf') {
      if (kind === 'pdf' || kind === 'docx' || kind === 'pptx' || kind === 'inkos' || kind === 'zip') {
        accepted.push({ file, kind });
      } else if (kind === 'image' || kind === 'video') {
        rejected.push({ file, reason: '图片或视频请拖入工作区内添加' });
      } else {
        rejected.push({ file, reason: `书架仅支持 ${acceptedFormatsLabel}` });
      }
      continue;
    }

    if (target === 'workspace') {
      if (kind) {
        accepted.push({ file, kind });
      } else {
        rejected.push({ file, reason: `工作区仅支持 ${acceptedFormatsLabel}` });
      }
      continue;
    }

    if (target === 'workspace-resource') {
      if (kind === 'pdf' || kind === 'docx' || kind === 'pptx' || kind === 'image' || kind === 'video') {
        accepted.push({ file, kind });
      } else if (kind === 'inkos' || kind === 'zip') {
        rejected.push({ file, reason: '.inkos / .zip 备份请拖放到书架空白处恢复' });
      } else {
        rejected.push({ file, reason: `此处仅支持 ${acceptedFormatsLabel}` });
      }
      continue;
    }

    // target === 'canvas'
    if (isCanvasImageFile(file)) {
      accepted.push({ file, kind: 'image' });
    } else if (kind === 'pdf' || kind === 'docx' || kind === 'pptx' || kind === 'inkos' || kind === 'zip') {
      accepted.push({ file, kind });
    } else if (kind === 'video') {
      rejected.push({ file, reason: '画布仅支持插入图片，视频请拖入资料栏或标签组' });
    } else {
      rejected.push({ file, reason: `画布仅支持 ${acceptedFormatsLabel}` });
    }
  }

  return { accepted, rejected, acceptedFormatsLabel };
}

export function formatSkippedDropWarning(
  rejected: readonly RejectedDropFile[],
  acceptedFormatsLabel: string,
): { message: string; details: string } {
  const names = rejected.map(({ file }) => file.name);
  const preview = names.length <= 2
    ? names.join('、')
    : `${names.slice(0, 2).join('、')} 等 ${names.length} 个文件`;
  const uniqueReasons = new Set(rejected.map(({ reason }) => reason));
  const hint = uniqueReasons.size === 1
    ? [...uniqueReasons][0]
    : `仅支持 ${acceptedFormatsLabel}`;
  const message = `已跳过不支持的文件：${preview}（${hint}）`;
  const details = rejected.map(({ file, reason }) => `${file.name} · ${reason}`).join('\n');
  return { message, details };
}
