import type { Stroke } from '../types/ink';

const strokeMetadataFields = ['cluster_id', 'dirty', 'transcription', 'transcriptionFingerprint', 'updatedAt'] as const;
const strokeMetadataKeys = new Set<string>(strokeMetadataFields);

export function mergeStrokeMetadata(stroke: Stroke, patch: Record<string, unknown>): Stroke {
  const metadata: Record<string, unknown> = {};
  for (const field of strokeMetadataFields) {
    if (Object.prototype.hasOwnProperty.call(patch, field)) metadata[field] = patch[field];
  }
  if (patch.transcription && typeof patch.transcription === 'object' && !Array.isArray(patch.transcription)) {
    const transcription = patch.transcription as Record<string, unknown>;
    metadata.transcription = {
      ...(stroke.transcription ?? {}),
      ...transcription,
      ...(transcription.clusterId === undefined && typeof patch.cluster_id === 'string' ? { clusterId: patch.cluster_id } : {}),
      ...(transcription.updatedAt === undefined && typeof patch.updatedAt === 'number' ? { updatedAt: patch.updatedAt } : {}),
    };
  }
  return { ...stroke, ...metadata } as Stroke;
}

export function strokeMetadataPatchValue(stroke: Stroke): Record<string, unknown> {
  const transcription = stroke.transcription;
  const compactTranscription = transcription && {
    ...transcription,
    ...(transcription.clusterId === stroke.cluster_id ? { clusterId: undefined } : {}),
    ...(transcription.updatedAt === stroke.updatedAt ? { updatedAt: undefined } : {}),
  };
  return {
    id: stroke.id,
    targetId: stroke.targetId,
    updatedAt: stroke.updatedAt,
    cluster_id: stroke.cluster_id,
    dirty: stroke.dirty,
    ...(compactTranscription !== undefined ? { transcription: compactTranscription } : {}),
    ...(stroke.transcriptionFingerprint !== undefined ? { transcriptionFingerprint: stroke.transcriptionFingerprint } : {}),
  };
}

export function isStrokeMetadataOnlyUpdate(previous: Stroke, next: Stroke): boolean {
  if (previous === next) return true;
  // Compare every other field, including optional and legacy fields, without reading points or other geometry arrays.
  for (const key of Object.keys(previous) as (keyof Stroke)[]) {
    if (!strokeMetadataKeys.has(key) && !Object.is(previous[key], next[key])) return false;
  }
  for (const key of Object.keys(next) as (keyof Stroke)[]) {
    if (!strokeMetadataKeys.has(key) && !Object.hasOwn(previous, key) && !Object.is(previous[key], next[key])) return false;
  }
  return true;
}
