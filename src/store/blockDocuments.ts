import { createBlock, createEmptyBlockDoc, type BlockDocData } from '../blocknote/blockModel';
import type { InkDocument, WorkspaceResource } from '../types/ink';
import { randomUuid } from '../utils/randomUuid';
import { canEditWorkspaceContent, useCollabStore } from './collabStore';
import { createStudyWorkspace, dropDockResource, focusOrOpenDockResource, openTab, updateWorkspaceConfig } from './library';
import { useInkStore } from './useInkStore';
import { addResourceToConfig, promoteQuickPdf, resolveStudyWorkspace } from './workspaceModel';

export function blockWorkspace(workspaceId: string) {
  const { documents } = useInkStore.getState();
  const root = documents.find((doc) => doc.id === workspaceId && doc.trashedAt === null);
  if (!root) throw new Error('工作区不可用');
  return resolveStudyWorkspace(root, documents);
}

function requireEditor(workspaceId: string) {
  if (!canEditWorkspaceContent() || useCollabStore.getState().mode === 'guest'
    || useInkStore.getState().timeMachinePreview?.workspaceId === workspaceId) {
    throw new Error('当前工作区为只读模式');
  }
}

export async function addBlockDocument(workspaceId: string, title?: string, data = createEmptyBlockDoc()) {
  requireEditor(workspaceId);
  const { resources } = blockWorkspace(workspaceId);
  const names = new Set(resources.map(({ label }) => label));
  let label = title?.trim() || '块文档';
  for (let index = 2; !title?.trim() && names.has(label); index++) label = '块文档 ' + index;
  const resource: WorkspaceResource = { id: randomUuid(), kind: 'blockdoc', label, createdAt: Date.now(), blockDoc: data };
  await updateWorkspaceConfig(workspaceId, (config) =>
    addResourceToConfig(promoteQuickPdf(config, workspaceId), resource), { recordHistory: true });
  return resource;
}

export async function createAndOpenBlockDocument(workspaceId: string, title?: string) {
  const resource = await addBlockDocument(workspaceId, title);
  await focusOrOpenDockResource(workspaceId, resource.id);
}

export async function changeBlockDocument(workspaceId: string, id: string, change: (doc: BlockDocData) => BlockDocData) {
  requireEditor(workspaceId);
  await updateWorkspaceConfig(workspaceId, (config) => {
    const source = config.resources.find((item) => item.id === id && item.kind === 'blockdoc');
    if (!source?.blockDoc) throw new Error('块文档不可用');
    const blockDoc = change(source.blockDoc);
    if (blockDoc === source.blockDoc) return config;
    return { ...config, resources: config.resources.map((item) => item === source ? { ...item, blockDoc } : item) };
  }, { recordHistory: true });
}

let pendingReadingNotesWorkspace: Promise<InkDocument> | null = null;

export function createReadingNotesWorkspace(options?: {
  folderId?: string | null;
  locale?: 'zh' | 'en';
  open?: boolean;
}): Promise<InkDocument> {
  if (pendingReadingNotesWorkspace) return pendingReadingNotesWorkspace;
  const run = (async () => {
    const english = options?.locale === 'en';
    const shouldOpen = options?.open !== false;
    const title = english ? 'Reading Notes' : '结构化阅读笔记';
    const description = english
      ? 'Block notes paired with an infinite canvas'
      : '块文档与无限画布联动整理要点';
    const noteTitle = english ? 'Reading Notes' : '阅读笔记';
    const starterDoc: BlockDocData = {
      quoteCards: [],
      blocks: english ? [
        createBlock('heading1', 'Reading Notes'),
        createBlock('bulletList', 'Key claims & takeaways'),
        createBlock('bulletList', 'Open questions to verify on the canvas'),
        createBlock('todo', 'Link supporting excerpts from your sources'),
      ] : [
        createBlock('heading1', '阅读笔记'),
        createBlock('bulletList', '核心观点与关键推导'),
        createBlock('bulletList', '待验证的问题与假设'),
        createBlock('todo', '在右侧画布补充草图或引用原文摘录'),
      ],
    };

    const workspace = await createStudyWorkspace(title, options?.folderId ?? null, { description, open: false });
    const noteResource = await addBlockDocument(workspace.id, noteTitle, starterDoc);
    const latestDocuments = useInkStore.getState().documents;
    const latestWorkspace = latestDocuments.find(({ id }) => id === workspace.id) ?? workspace;
    const resolved = resolveStudyWorkspace(latestWorkspace, latestDocuments);
    await dropDockResource(workspace.id, resolved.activeGroupId, 'left', noteResource.id);
    if (shouldOpen) openTab(workspace.id);
    return useInkStore.getState().documents.find(({ id }) => id === workspace.id) ?? latestWorkspace;
  })();

  const pending = run.finally(() => {
    if (pendingReadingNotesWorkspace === pending) pendingReadingNotesWorkspace = null;
  });
  pendingReadingNotesWorkspace = pending;
  return pending;
}
