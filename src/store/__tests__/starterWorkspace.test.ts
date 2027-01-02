import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { createReadingNotesWorkspace } from '../blockDocuments';
import { listAllGroups } from '../dockLayout';
import { createSampleStudyWorkspace, flushLibrary } from '../library';
import { useInkStore } from '../useInkStore';
import { resolveStudyWorkspace } from '../workspaceModel';

describe('starter workspace factories', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await flushLibrary();
    await inkDb.delete();
  });

  it('creates an offline split-pane sample PDF + global canvas workspace', async () => {
    const workspace = await createSampleStudyWorkspace({ locale: 'en' });
    const state = useInkStore.getState();

    expect(workspace.title).toBe('Sample Paper');
    expect(state.activeTabId).toBe(workspace.id);

    const config = resolveStudyWorkspace(workspace, state.documents);
    const pdfResource = config.resources.find((resource) => resource.kind === 'pdf');
    const canvasResource = config.resources.find((resource) => resource.kind === 'canvas');
    expect(pdfResource).toBeDefined();
    expect(canvasResource).toBeDefined();

    const pdfDoc = state.documents.find((doc) => doc.id === pdfResource?.docId);
    expect(pdfDoc?.pageCount).toBe(12);
    expect(pdfDoc?.sourceSha256).toBeTruthy();

    const storedBlob = pdfDoc?.sourceSha256 ? await inkDb.blobs.get(pdfDoc.sourceSha256) : undefined;
    expect(storedBlob?.blob.size).toBeGreaterThan(1000);

    expect(config.dockRoot.type).toBe('split');
    const groups = listAllGroups(config.dockRoot);
    expect(groups).toHaveLength(2);
    expect(groups[0].tabs[0]?.kind).toBe('pdf');
    expect(groups[1].tabs[0]?.kind).toBe('canvas');
  });

  it('guards against concurrent rapid clicks and reuses the existing sample workspace', async () => {
    const [first, second] = await Promise.all([
      createSampleStudyWorkspace({ locale: 'zh' }),
      createSampleStudyWorkspace({ locale: 'zh' }),
    ]);

    expect(first.id).toBe(second.id);
    const topLevelWorkspaces = useInkStore.getState().documents.filter((doc) => !doc.parentWorkspaceId);
    expect(topLevelWorkspaces).toHaveLength(1);

    const reopened = await createSampleStudyWorkspace({ locale: 'zh' });
    expect(reopened.id).toBe(first.id);
    expect(useInkStore.getState().documents.filter((doc) => !doc.parentWorkspaceId)).toHaveLength(1);
  });

  it('creates a cleanly numbered copy when reuseExisting is false', async () => {
    const first = await createSampleStudyWorkspace({ locale: 'en', reuseExisting: false });
    const second = await createSampleStudyWorkspace({ locale: 'en', reuseExisting: false });

    expect(first.title).toBe('Sample Paper');
    expect(second.title).toBe('Sample Paper 2');
    expect(first.id).not.toBe(second.id);
  });

  it('creates a split-pane reading notes + canvas workspace', async () => {
    const workspace = await createReadingNotesWorkspace({ locale: 'en' });
    const state = useInkStore.getState();
    const config = resolveStudyWorkspace(workspace, state.documents);

    expect(workspace.title).toBe('Reading Notes');
    expect(state.activeTabId).toBe(workspace.id);
    const groups = listAllGroups(config.dockRoot);
    expect(groups).toHaveLength(2);
    expect(groups[0].tabs[0]?.kind).toBe('blockdoc');
    expect(groups[1].tabs[0]?.kind).toBe('canvas');
  });
});
