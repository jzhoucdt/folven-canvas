import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { extractInkOSPackagesFromZip, makeWorkspacePackage, readInkOSPackage, type InkOSBackup } from '../../export/backupFormat';
import { accountOwnerScope } from '../../sync/accountOwnerScope';
import { addResourceToWorkspace, createStudyWorkspace, newDocument, restoreWorkspacePackage } from '../library';
import { defaultWorkspaceSettings } from '../libraryState';
import { useInkStore } from '../useInkStore';
import { resolveStudyWorkspace } from '../workspaceModel';

const session = {
  ...defaultWorkspaceSettings,
  syncMode: 'cloud' as const,
  defaultSyncMode: 'local' as const,
  syncEnabled: true,
  serverUrl: 'https://cloud.a.test',
  authToken: 'tok-1',
  accountId: 'user-1',
};

function makeBackup(title: string): InkOSBackup {
  const doc = newDocument('board', title, 'backup-doc');
  return {
    version: 2,
    exportedAt: 1,
    document: doc,
    childDocs: [],
    spatialLinks: [],
    content: { strokes: [], notes: [], images: [], clips: [], docRefs: [], pageFrames: [] },
    sources: [],
  } as unknown as InkOSBackup;
}

beforeEach(async () => {
  await inkDb.open();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ workspaceSettings: { ...session }, hydrated: true });
});

afterEach(async () => {
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
});

it('defaults .inkos import to syncing under the active scoped account even when defaultSyncMode is local', async () => {
  const expectedOwner = accountOwnerScope(session.serverUrl, session.accountId);
  const restored = await restoreWorkspacePackage(makeBackup('Imported Cloud'));
  const stored = await inkDb.documents.get(restored.id);
  expect(stored?.syncState).not.toBe('local-only');
  expect(stored?.ownerAccountId).toBe(expectedOwner);
  const ops = await inkDb.syncOps.where('documentId').equals(restored.id).toArray();
  expect(ops.length).toBeGreaterThan(0);
  expect(ops.every((op) => op.ownerAccountId === expectedOwner)).toBe(true);
});

it('keeps .inkos import local-only when syncIntent is explicitly local', async () => {
  const restored = await restoreWorkspacePackage(makeBackup('Imported Local'), { syncIntent: 'local' });
  const stored = await inkDb.documents.get(restored.id);
  expect(stored?.syncState).toBe('local-only');
  expect(stored?.ownerAccountId).toBeUndefined();
});

it('aborts queued ZIP workspace restoration if the account changes before its transaction', async () => {
  const root = newDocument('board', 'Archive Workspace', 'archive-workspace');
  const document = { ...root, workspace: resolveStudyWorkspace(root, []) };
  const archive = await makeWorkspacePackage({ document, childDocs: [], content: emptySelection, spatialLinks: [] }, new Map());
  const zip = new JSZip();
  zip.file('folder/workspace.inkos', archive);
  const [file] = await extractInkOSPackagesFromZip(await zip.generateAsync({ type: 'uint8array' }));
  const backup = await readInkOSPackage(file);

  const restoring = restoreWorkspacePackage(backup);
  useInkStore.setState({ workspaceSettings: { ...session, accountId: 'user-2', authToken: 'tok-2' } });

  await expect(restoring).rejects.toMatchObject({ name: 'AbortError' });
  expect(await inkDb.documents.count()).toBe(0);
  expect(await inkDb.syncOps.count()).toBe(0);
});

it('aborts an attachment import when the account changes while reading the source file', async () => {
  const workspace = await createStudyWorkspace('Import target', null, { open: false });
  const attaching = addResourceToWorkspace(workspace.id, { kind: 'pdf', title: 'notes.pdf', blob: new Blob(['local source']) });
  useInkStore.setState({ workspaceSettings: { ...session, accountId: 'user-2', authToken: 'tok-2' } });

  await expect(attaching).rejects.toMatchObject({ name: 'AbortError' });
  expect(await inkDb.documents.count()).toBe(1);
  expect(await inkDb.blobs.count()).toBe(0);
});
