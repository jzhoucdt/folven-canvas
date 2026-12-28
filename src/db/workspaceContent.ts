import type { Table } from 'dexie';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, InkDocument, Stroke } from '../types/ink';
import { inkDb, type InkOSDB } from './inkDb';
import { enqueueLegacyStrokeIdsForCleanup } from './legacyStrokeCleanup';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { normalizePageFrame } from '../store/pageFrames';
import {
  readTargetChunkManifests,
  readViewportStrokes,
  STROKE_CHUNK_MANIFEST_PREFIX,
  streamScopeStrokes,
  type TargetChunkManifest,
  type ViewportChunkReadResult,
} from './strokeChunkStore';
import { readingStateViewport } from '../store/strokeChunkManager';

/** Read the root, indexed children, and documents explicitly referenced by the root. */
export async function readWorkspaceDocuments(workspaceId: string, db: InkOSDB): Promise<InkDocument[]> {
  const [root, children] = await Promise.all([
    db.documents.get(workspaceId),
    db.documents.where('parentWorkspaceId').equals(workspaceId).toArray(),
  ]);
  const documents = new Map(children.map((doc) => [doc.id, doc]));
  if (root) documents.set(root.id, root);
  const references = new Set((root?.workspace?.resources ?? []).map(({ docId }) => docId)
    .filter((id): id is string => typeof id === 'string' && !documents.has(id)));
  if (references.size) {
    for (const doc of await db.documents.bulkGet([...references])) if (doc) documents.set(doc.id, doc);
  }
  return [...documents.values()];
}

export function workspaceContentScope(workspaceId: string, documents: readonly InkDocument[], root = documents.find(({ id }) => id === workspaceId)) {
  const docIds = new Set([workspaceId]);
  const docKinds = new Map<string, InkDocument['kind']>();
  const exactTargets = new Set<CanvasTargetId>();
  for (const doc of documents) {
    docKinds.set(doc.id, doc.kind);
    if (doc.parentWorkspaceId === workspaceId) docIds.add(doc.id);
  }
  if (root) docKinds.set(root.id, root.kind);
  for (const resource of root?.workspace?.resources ?? []) {
    if (typeof resource.docId === 'string') docIds.add(resource.docId);
    if (resource.targetId) exactTargets.add(resource.targetId);
    if (resource.legacyTargetId) exactTargets.add(resource.legacyTargetId);
  }
  const prefixes: string[] = [];
  for (const docId of docIds) {
    const kind = docKinds.get(docId);
    if (kind !== 'board' || docId === workspaceId) exactTargets.add(`pdf-scratch-doc:${docId}`);
    switch (kind) {
      case 'board':
        exactTargets.add(`board:${docId}`);
        prefixes.push(`workspace-canvas:${docId}:`);
        break;
      case 'pdf':
      case 'docx':
        prefixes.push(`${kind}-page:${docId}:`, `pdf-scratch-page:${docId}:`);
        if (docId === workspaceId) prefixes.push(`workspace-canvas:${docId}:`);
        break;
      default:
        exactTargets.add(`board:${docId}`);
        prefixes.push(`pdf-page:${docId}:`, `docx-page:${docId}:`, `pdf-scratch-page:${docId}:`, `workspace-canvas:${docId}:`);
    }
  }
  return { docIds, exactTargets, prefixes };
}

export type WorkspaceContentScope = ReturnType<typeof workspaceContentScope>;

export function workspaceContainsTarget(scope: WorkspaceContentScope, targetId: CanvasTargetId): boolean {
  return scope.exactTargets.has(targetId) || scope.docIds.has(documentIdForTarget(targetId));
}

const QUERY_CONCURRENCY = 12;

export async function forEachTargetRow<T extends { targetId: CanvasTargetId }>(
  table: Table<T, string>, scope: WorkspaceContentScope, visit: (row: T) => void,
): Promise<void> {
  const prefixes: string[] = [];
  for (const prefix of [...scope.prefixes].sort()) {
    const previous = prefixes.at(-1);
    if (previous === undefined || !prefix.startsWith(previous)) prefixes.push(prefix);
  }
  const accept = (row: T) => {
    if (workspaceContainsTarget(scope, row.targetId)) visit(row);
  };
  const exactTargets = [...scope.exactTargets].filter((target) => !prefixes.some((prefix) => target.startsWith(prefix)));
  if (exactTargets.length) {
    await table.where('targetId').anyOf(exactTargets).each(accept);
  }
  for (let i = 0; i < prefixes.length; i += QUERY_CONCURRENCY) {
    await Promise.all(
      prefixes.slice(i, i + QUERY_CONCURRENCY).map((prefix) =>
        table.where('targetId').between(prefix, `${prefix}\uffff`, true, true).each(accept),
      ),
    );
  }
}

export async function readTargetRows<T extends { id: string; targetId: CanvasTargetId }>(
  table: Table<T, string>, scope: WorkspaceContentScope,
): Promise<T[]> {
  const rows = new Map<string, T>();
  await forEachTargetRow(table, scope, (row) => { rows.set(row.id, row); });
  return [...rows.values()];
}

export interface ReadWorkspaceContentOptions {
  viewportOnly?: boolean;
  viewport?: BBox;
  viewportWidth?: number;
  viewportHeight?: number;
  ringChunks?: number;
}

export interface WorkspaceChunkHydrationInfo {
  viewport: BBox;
  migratedTargets: Map<CanvasTargetId, ViewportChunkReadResult>;
  unmigratedTargets: Set<CanvasTargetId>;
}

export async function readTargetStrokes(db: InkOSDB, scope: WorkspaceContentScope): Promise<Stroke[]> {
  const rows = new Map<string, Stroke>();
  await streamScopeStrokes(db, scope, (stroke) => {
    rows.set(stroke.id, stroke);
  });
  return [...rows.values()];
}

async function readScopeManifests(db: InkOSDB, scope: WorkspaceContentScope): Promise<Map<CanvasTargetId, TargetChunkManifest>> {
  const manifests = await readTargetChunkManifests(db, [...scope.exactTargets]);
  const prefixes: string[] = [];
  for (const prefix of [...scope.prefixes].sort()) {
    const previous = prefixes.at(-1);
    if (previous === undefined || !prefix.startsWith(previous)) prefixes.push(prefix);
  }
  for (let i = 0; i < prefixes.length; i += QUERY_CONCURRENCY) {
    await Promise.all(
      prefixes.slice(i, i + QUERY_CONCURRENCY).map((prefix) => {
        const start = `${STROKE_CHUNK_MANIFEST_PREFIX}${prefix}`;
        return db.kv.where('key').between(start, `${start}\uffff`, true, true).each((row) => {
          const val = row.value as Partial<TargetChunkManifest> | undefined;
          if (val?.version === 1 && typeof val.targetId === 'string' && workspaceContainsTarget(scope, val.targetId)) {
            manifests.set(val.targetId, val as TargetChunkManifest);
          }
        });
      }),
    );
  }
  return manifests;
}

async function readViewportScopedStrokes(
  db: InkOSDB,
  scope: WorkspaceContentScope,
  viewport: BBox,
  ringChunks = 0,
): Promise<{ strokes: Stroke[]; chunkHydration: WorkspaceChunkHydrationInfo }> {
  const manifests = await readScopeManifests(db, scope);
  const migratedTargets = new Map<CanvasTargetId, ViewportChunkReadResult>();
  const unmigratedTargets = new Set<CanvasTargetId>();
  const strokeMap = new Map<string, Stroke>();

  const migratedIds: CanvasTargetId[] = [];
  for (const [targetId, manifest] of manifests) {
    if (manifest.migrated) migratedIds.push(targetId);
  }

  if (migratedIds.length) {
    const results = await Promise.all(
      migratedIds.map((targetId) => readViewportStrokes(db, targetId, viewport, { ringChunks })),
    );
    for (const result of results) {
      migratedTargets.set(result.targetId, result);
      for (let i = 0; i < result.strokes.length; i++) {
        strokeMap.set(result.strokes[i].id, result.strokes[i]);
      }
    }
  }

  // Transparent dual-read for any targets in scope not yet migrated to stroke_chunks.
  const migratedSet = new Set(migratedIds);
  const hasUnmigratedExact = [...scope.exactTargets].some((t) => !migratedSet.has(t));
  const needsLegacyCheck = hasUnmigratedExact || scope.prefixes.length > 0;
  if (needsLegacyCheck) {
    const legacyIds: string[] = [];
    await forEachTargetRow(db.strokes, scope, (stroke) => {
      if (migratedSet.has(stroke.targetId)) return;
      unmigratedTargets.add(stroke.targetId);
      if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
      if (!strokeMap.has(stroke.id)) {
        strokeMap.set(stroke.id, stripLegacyTranscriptionStrokeIds(stroke));
      }
    });
    if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(db, legacyIds);

    // Also include any chunks already written to unmigrated targets (chunk takes precedence).
    const partialUnmigrated = [...manifests.values()].filter((m) => !m.migrated);
    if (partialUnmigrated.length) {
      for (const m of partialUnmigrated) unmigratedTargets.add(m.targetId);
      const partialScope: WorkspaceContentScope = {
        docIds: scope.docIds,
        exactTargets: new Set(partialUnmigrated.map((m) => m.targetId)),
        prefixes: [],
      };
      await streamScopeStrokes(db, partialScope, (stroke) => {
        strokeMap.set(stroke.id, stroke);
      });
    }
  }

  return {
    strokes: [...strokeMap.values()],
    chunkHydration: { viewport, migratedTargets, unmigratedTargets },
  };
}

function readContent(scope: WorkspaceContentScope, db: typeof inkDb) {
  return Promise.all([
    readTargetStrokes(db, scope),
    readTargetRows(db.notes, scope),
    readTargetRows(db.clips, scope),
    readTargetRows(db.images, scope),
    readTargetRows(db.docRefs, scope),
    readTargetRows(db.pageFrames, scope).then((rows) => rows.map(normalizePageFrame)),
  ]);
}

export async function readWorkspaceContent(
  workspaceId: string,
  db = inkDb,
  knownDocuments?: readonly InkDocument[],
  options?: ReadWorkspaceContentOptions,
) {
  const contentTables = [db.strokes, db.stroke_chunks, db.kv, db.notes, db.clips, db.images, db.docRefs, db.pageFrames, db.spatialLinks];

  async function readScopedContent(scope: WorkspaceContentScope, rootDoc?: InkDocument) {
    if (options?.viewportOnly) {
      const viewport = options.viewport ?? readingStateViewport(rootDoc, options.viewportWidth, options.viewportHeight);
      const [strokeResult, notes, clips, images, docRefs, pageFrames, spatialLinks] = await Promise.all([
        readViewportScopedStrokes(db, scope, viewport, options.ringChunks ?? 0),
        readTargetRows(db.notes, scope),
        readTargetRows(db.clips, scope),
        readTargetRows(db.images, scope),
        readTargetRows(db.docRefs, scope),
        readTargetRows(db.pageFrames, scope).then((rows) => rows.map(normalizePageFrame)),
        db.spatialLinks.where('workspaceId').equals(workspaceId).toArray(),
      ]);
      return {
        scope,
        strokes: strokeResult.strokes,
        notes,
        clips,
        images,
        docRefs,
        pageFrames,
        spatialLinks,
        chunkHydration: strokeResult.chunkHydration,
      };
    }

    const [[strokes, notes, clips, images, docRefs, pageFrames], spatialLinks] = await Promise.all([
      readContent(scope, db),
      db.spatialLinks.where('workspaceId').equals(workspaceId).toArray(),
    ]);
    return {
      scope,
      strokes,
      notes,
      clips,
      images,
      docRefs,
      pageFrames,
      spatialLinks,
      chunkHydration: undefined as WorkspaceChunkHydrationInfo | undefined,
    };
  }

  if (knownDocuments && knownDocuments.some((doc) => doc.id === workspaceId)) {
    const rootDoc = knownDocuments.find((doc) => doc.id === workspaceId);
    const scope = workspaceContentScope(workspaceId, knownDocuments, rootDoc);
    return db.transaction('r', contentTables, () => readScopedContent(scope, rootDoc));
  }

  return db.transaction('r', [db.documents, ...contentTables], async () => {
    const documents = await readWorkspaceDocuments(workspaceId, db);
    const rootDoc = documents.find((doc) => doc.id === workspaceId);
    return readScopedContent(workspaceContentScope(workspaceId, documents, rootDoc), rootDoc);
  });
}

export function readDocumentContent(documentId: string, db = inkDb) {
  return db.transaction('r', [db.documents, db.strokes, db.stroke_chunks, db.kv, db.notes, db.clips, db.images, db.docRefs, db.pageFrames], async () => {
    const root = await db.documents.get(documentId);
    const scope = workspaceContentScope(documentId, [], root);
    const [strokes, notes, clips, images, docRefs, pageFrames] = await readContent(scope, db);
    return { scope, strokes, notes, clips, images, docRefs, pageFrames };
  });
}
