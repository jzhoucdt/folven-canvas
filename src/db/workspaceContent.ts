import Dexie, { type Table } from 'dexie';
import { documentIdForTarget } from '../sync/syncClient';
import type { CanvasTargetId, InkDocument, Stroke } from '../types/ink';
import { inkDb, type InkOSDB } from './inkDb';
import { enqueueLegacyStrokeIdsForCleanup } from './legacyStrokeCleanup';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { normalizePageFrame } from '../store/pageFrames';
import { compactStroke, createStrokeInterner } from '../engine/compactStrokeStore';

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

export type WorkspaceContentScope = ReturnType<typeof workspaceContentScope> & {
  excludeTargets?: ReadonlySet<CanvasTargetId>;
};

export function workspaceContainsTarget(scope: WorkspaceContentScope, targetId: CanvasTargetId): boolean {
  return !scope.excludeTargets?.has(targetId) && (scope.exactTargets.has(targetId) || scope.docIds.has(documentIdForTarget(targetId)));
}

const QUERY_CONCURRENCY = 12;
const MAX_BULK_TARGET_ROWS = 512;

function visitIndexedTargetRows<T>(
  index: IDBIndex, ranges: IDBKeyRange[], accept: (row: T) => void,
): Promise<void> {
  // Issue follow-up requests in the native callbacks, before the transaction can
  // commit. Read one range at a time to limit the amount of raw ink in memory.
  return new Dexie.Promise<void>((resolve, reject) => {
    function read<R>(request: IDBRequest<R>, onSuccess: (result: R) => void) {
      request.onerror = (event) => {
        event.stopPropagation();
        event.preventDefault();
        reject(request.error);
      };
      request.onsuccess = () => {
        try {
          onSuccess(request.result);
        } catch (error) {
          reject(error);
        }
      };
    }

    let nextRange = 0;
    function openNextRange() {
      if (nextRange === ranges.length) {
        resolve();
        return;
      }
      const range = ranges[nextRange++];
      read(index.count(range), (count) => {
        if (count === 0) {
          openNextRange();
          return;
        }
        if (count > MAX_BULK_TARGET_ROWS) {
          read(index.openCursor(range), (cursor) => {
            if (cursor) {
              accept(cursor.value as T);
              cursor.continue();
            } else {
              openNextRange();
            }
          });
          return;
        }
        read(index.getAll(range), (rows: Array<T | undefined>) => {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!;
            rows[i] = undefined; // Release raw points once this row is compacted.
            accept(row);
          }
          openNextRange();
        });
      });
    }
    openNextRange();
  });
}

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
  const excludedTargetSet: ReadonlySet<string> = scope.excludeTargets ?? new Set();
  const excludedTargets = [...excludedTargetSet].sort();
  const exactTargets = [...scope.exactTargets].filter((target) =>
    !scope.excludeTargets?.has(target) && !prefixes.some((prefix) => target.startsWith(prefix)));
  if (!exactTargets.length && !prefixes.length) return;

  const activeTransaction = Dexie.currentTransaction;
  const transaction = activeTransaction?.db === table.db
    ? activeTransaction?.idbtrans
    : table.db?.backendDB?.()?.transaction([table.name], 'readonly');
  if (transaction && typeof IDBKeyRange !== 'undefined') {
    const ranges = exactTargets.sort().map((target) => IDBKeyRange.only(target));
    for (const prefix of prefixes) {
      const end = `${prefix}\uffff`;
      let start = prefix;
      for (const target of excludedTargets) {
        if (target < prefix) continue;
        if (target >= end) break;
        if (start < target) ranges.push(IDBKeyRange.bound(start, target, excludedTargetSet.has(start), true));
        start = target;
      }
      if (start < end) ranges.push(IDBKeyRange.bound(start, end, excludedTargetSet.has(start), excludedTargetSet.has(end)));
    }
    await visitIndexedTargetRows(transaction.objectStore(table.name).index('targetId'), ranges, accept);
    return;
  }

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

export async function readTargetStrokes(db: InkOSDB, scope: WorkspaceContentScope): Promise<Stroke[]> {
  const rows = new Map<string, Stroke>();
  const interner = createStrokeInterner();
  const legacyIds: string[] = [];
  await forEachTargetRow(db.strokes, scope, (stroke) => {
    if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
    rows.set(stroke.id, compactStroke(stripLegacyTranscriptionStrokeIds(stroke), interner));
  });
  if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(db, legacyIds);
  return [...rows.values()];
}

/** Count from the target index without deserializing any stroke geometry. */
export async function countTargetStrokes(db: InkOSDB, scope: WorkspaceContentScope,
  include: (row: { targetId: CanvasTargetId }) => boolean): Promise<number> {
  const counts = await Promise.all([...scope.exactTargets].map(async (targetId) => {
    if (scope.prefixes.some((prefix) => targetId.startsWith(prefix))
      || !workspaceContainsTarget(scope, targetId) || !include({ targetId })) return 0;
    return db.strokes.where('targetId').equals(targetId).count();
  }));
  let total = counts.reduce((sum, count) => sum + count, 0);
  const prefixes = scope.prefixes.filter((prefix, i) => !scope.prefixes.some((other, j) => j !== i
    && prefix.startsWith(other) && (prefix !== other || j < i)));
  for (const prefix of prefixes) {
    await db.strokes.where('targetId').startsWith(prefix).eachKey((key) => {
      const targetId = key as CanvasTargetId;
      if (workspaceContainsTarget(scope, targetId) && include({ targetId })) total++;
    });
  }
  return total;
}

function readContent(scope: WorkspaceContentScope, db: typeof inkDb, excludedStrokeTargets?: ReadonlySet<CanvasTargetId>) {
  return Promise.all([
    readTargetStrokes(db, excludedStrokeTargets ? { ...scope, excludeTargets: excludedStrokeTargets } : scope),
    readTargetRows(db.notes, scope),
    readTargetRows(db.clips, scope),
    readTargetRows(db.images, scope),
    readTargetRows(db.docRefs, scope),
    readTargetRows(db.pageFrames, scope).then((rows) => rows.map(normalizePageFrame)),
  ]);
}

export async function readWorkspaceContent(workspaceId: string, db = inkDb, knownDocuments?: readonly InkDocument[],
  excludedStrokeTargets?: ReadonlySet<CanvasTargetId>) {
  const contentTables = [db.strokes, db.notes, db.clips, db.images, db.docRefs, db.pageFrames, db.spatialLinks];
  async function readScopedContent(scope: WorkspaceContentScope) {
    const [[strokes, notes, clips, images, docRefs, pageFrames], spatialLinks] = await Promise.all([
      readContent(scope, db, excludedStrokeTargets),
      db.spatialLinks.where('workspaceId').equals(workspaceId).toArray(),
    ]);
    return { scope, strokes, notes, clips, images, docRefs, pageFrames, spatialLinks };
  }

  if (knownDocuments?.some((doc) => doc.id === workspaceId)) {
    const scope = workspaceContentScope(workspaceId, knownDocuments);
    return db.transaction('r', contentTables, () => readScopedContent(scope));
  }

  return db.transaction('r', [db.documents, ...contentTables], async () => {
    const documents = await readWorkspaceDocuments(workspaceId, db);
    return readScopedContent(workspaceContentScope(workspaceId, documents));
  });
}

export function readDocumentContent(documentId: string, db = inkDb, excludedStrokeTargets?: ReadonlySet<CanvasTargetId>) {
  return db.transaction('r', [db.documents, db.strokes, db.notes, db.clips, db.images, db.docRefs, db.pageFrames], async () => {
    const root = await db.documents.get(documentId);
    const scope = workspaceContentScope(documentId, [], root);
    const [strokes, notes, clips, images, docRefs, pageFrames] = await readContent(scope, db, excludedStrokeTargets);
    return { scope, strokes, notes, clips, images, docRefs, pageFrames };
  });
}
