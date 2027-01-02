// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { indexFtsEntries, isSearchableFtsQuery, type FtsEntry } from '../../db/ftsIndex';
import * as pdfTextIndex from '../../db/pdfTextIndex';
import { inkDb } from '../../db/inkDb';
import { findGroup } from '../../store/dockLayout';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { addResourceToConfig, resolveStudyWorkspace } from '../../store/workspaceModel';
import { CommandPalette } from '../CommandPalette';
import { resetWorkspaceOcrProgressForTest, setWorkspaceOcrProgress } from '../../engine/ocrProgress';

const noop = () => undefined;

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
});

afterEach(async () => {
  cleanup();
  resetWorkspaceOcrProgressForTest();
  vi.restoreAllMocks();
  await flushLibrary();
  await inkDb.delete();
  vi.unstubAllGlobals();
});

it('keeps focus on the search input while navigating and running a result', () => {
  const runFirst = vi.fn();
  const runSecond = vi.fn();
  render(<CommandPalette
    actions={[{ label: 'First action', run: runFirst }, { label: 'Second action', run: runSecond }]}
    onFilter={noop} onJump={noop} onClose={noop}
  />);

  const search = screen.getByRole('combobox');
  const list = screen.getByRole('listbox', { name: '结果' });
  const [first, second] = within(list).getAllByRole('option');
  expect(search.getAttribute('aria-controls')).toBe(list.id);
  expect(search.getAttribute('aria-expanded')).toBe('true');
  expect(search.getAttribute('aria-activedescendant')).toBe(first.id);
  expect(list.querySelector('button, a, input, [tabindex]')).toBeNull();

  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(search);
  expect(search.getAttribute('aria-activedescendant')).toBe(second.id);
  expect(second.getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(runFirst).not.toHaveBeenCalled();
  expect(runSecond).toHaveBeenCalledOnce();

  fireEvent.change(search, { target: { value: 'no-matches' } });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(search.getAttribute('aria-expanded')).toBe('false');
  expect(search.hasAttribute('aria-activedescendant')).toBe(false);
});

it('wraps Tab between the tabbable controls when the dialog has no results', () => {
  const rect = new DOMRect(0, 0, 24, 24);
  vi.spyOn(Element.prototype, 'getClientRects')
    .mockReturnValue(Object.assign([rect], { item: (index: number) => index === 0 ? rect : null }));
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={noop} />);

  const search = screen.getByRole('combobox');
  const source = screen.getByRole('radio', { checked: true });
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(source);
  fireEvent.keyDown(source, { key: 'Tab' });
  expect(document.activeElement).toBe(search);
});

it('keeps recent actions outside the listbox and on the same document after pinning', async () => {
  const first = newDocument('board', 'First recent', 'first');
  const second = newDocument('board', 'Second recent', 'second');
  await inkDb.documents.bulkPut([first, second]);
  useInkStore.setState({ documents: [first, second], recentIds: [first.id, second.id] });

  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={noop} />);
  const search = screen.getByRole('combobox');
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  const list = screen.getByRole('listbox');
  const actions = screen.getByRole('group', { name: 'Second recent 的最近打开操作' });
  expect(list.contains(actions)).toBe(false);

  fireEvent.click(within(actions).getByRole('button', { name: '固定' }));
  expect(within(actions).getByRole('button', { name: '取消固定' })).toBeTruthy();
  const selected = within(list).getByRole('option', { selected: true });
  expect(selected.textContent).toContain(second.title);
  expect(search.getAttribute('aria-activedescendant')).toBe(selected.id);

  const remove = within(actions).getByRole('button', { name: '移出最近打开' });
  remove.focus();
  fireEvent.click(remove);
  expect(useInkStore.getState().recentIds).toEqual([first.id]);
  expect(document.activeElement).toBe(search);
});

it('shows live OCR indexing hint only for an active multi-cluster run', async () => {
  document.documentElement.lang = 'zh-CN';
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ocrProvider: 'rapidocr' } });
  setWorkspaceOcrProgress({ active: true, completed: 1, total: 3, targetId: 'board:test' });
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={noop} />);
  expect(screen.getByText('后台正在识别手写笔迹 (1/3)，结果将实时更新')).toBeTruthy();

  setWorkspaceOcrProgress({ active: true, completed: 1, total: 1, targetId: 'board:test' });
  await waitFor(() => expect(screen.queryByText(/后台正在识别手写笔迹/)).toBeNull());
  setWorkspaceOcrProgress({ active: false, completed: 0, total: 0, targetId: null });
  await waitFor(() => expect(screen.queryByText(/后台正在识别手写笔迹/)).toBeNull());
});

it('uses the English live OCR indexing hint when the document locale is English', async () => {
  document.documentElement.lang = 'en-US';
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ocrProvider: 'rapidocr' } });
  setWorkspaceOcrProgress({ active: true, completed: 2, total: 4, targetId: 'board:test' });
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={noop} />);
  expect(screen.getByText('Indexing handwriting in background (2/4); results update live')).toBeTruthy();
  useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ocrProvider: 'disabled' } });
  await waitFor(() => expect(screen.queryByText(/Indexing handwriting in background/)).toBeNull());
});

it('opens the child PDF from a title search using its dock resource ID', async () => {
  const root = newDocument('board', 'Research workspace', 'research');
  const child = { ...newDocument('pdf', 'Spectral analysis.pdf', 'spectral'), parentWorkspaceId: root.id };
  const workspace = {
    ...root,
    workspace: addResourceToConfig(resolveStudyWorkspace(root, []), {
      id: 'spectral-resource', docId: child.id, kind: 'pdf', sourceType: 'pdf', label: 'Spectral analysis', createdAt: child.createdAt,
    }),
  };
  await inkDb.documents.bulkPut([workspace, child]);
  useInkStore.setState({ documents: [workspace, child] });

  const onClose = vi.fn();
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={onClose} />);
  const search = screen.getByRole('combobox', { name: '搜索文档和内容' });
  fireEvent.change(search, { target: { value: child.title } });
  fireEvent.keyDown(search, { key: 'Enter' });

  const state = useInkStore.getState();
  expect(state.activeTabId).toBe(root.id);
  expect(state.openTabIds).toEqual([root.id]);
  const saved = state.documents.find(({ id }) => id === root.id)!;
  const config = resolveStudyWorkspace(saved, state.documents);
  const group = findGroup(config.dockRoot, config.activeGroupId);
  expect(group?.tabs.find(({ id }) => id === group.activeTabId)).toMatchObject({ kind: 'pdf', docId: child.id });
  expect(onClose).toHaveBeenCalledOnce();
});

it('keeps indexed hits for a live child and omits title and content hits for unavailable parents', async () => {
  const root = newDocument('board', 'Research workspace', 'research');
  const trashed = { ...newDocument('board', 'Archive workspace', 'archive'), trashedAt: 1 };
  const live = { ...newDocument('pdf', 'Spectral live.pdf', 'live'), parentWorkspaceId: root.id };
  const archived = { ...newDocument('pdf', 'Spectral archived.pdf', 'archived'), parentWorkspaceId: trashed.id };
  const orphaned = { ...newDocument('pdf', 'Spectral orphaned.pdf', 'orphaned'), parentWorkspaceId: 'missing' };
  useInkStore.setState({ documents: [root, trashed, live, archived, orphaned] });
  const makeEntry = (docId: string): FtsEntry => ({
    id: `entry:${docId}`, docId, targetId: `pdf-page:${docId}:2`, source: 'pdf-text', text: 'spectral domain', updatedAt: 1,
  });
  const entry = makeEntry(live.id);
  await indexFtsEntries([entry, makeEntry(archived.id), makeEntry(orphaned.id)]);

  const onJump = vi.fn();
  render(<CommandPalette actions={[]} onFilter={noop} onJump={onJump} onClose={noop} />);
  const search = screen.getByRole('combobox', { name: '搜索文档和内容' });
  fireEvent.change(search, { target: { value: 'spectral' } });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2));
  expect(screen.getAllByText(live.title)).toHaveLength(3);
  expect(screen.queryByText(archived.title)).toBeNull();
  expect(screen.queryByText(orphaned.title)).toBeNull();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(onJump).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(entry));
});

it('allows single character CJK FTS searches while keeping one character Latin queries too short', () => {
  expect(isSearchableFtsQuery('秩')).toBe(true);
  expect(isSearchableFtsQuery(' a ')).toBe(false);
});

it('indexes workspace PDFs while searching inside a workspace tab', async () => {
  const root = newDocument('board', 'Proof workspace', 'proofs');
  const pdf = { ...newDocument('pdf', 'Proof source.pdf', 'proof'), parentWorkspaceId: root.id, sourceSha256: 'pdf-hash' };
  const config = addResourceToConfig(resolveStudyWorkspace(root, [pdf]), {
    id: 'proof-resource', docId: pdf.id, kind: 'pdf', sourceType: 'pdf', label: pdf.title, createdAt: pdf.createdAt,
  });
  const workspace = { ...root, workspace: config };
  await inkDb.documents.bulkPut([workspace, pdf]);
  useInkStore.setState({ documents: [workspace, pdf], activeTabId: workspace.id, openTabIds: [workspace.id] });
  const index = vi.spyOn(pdfTextIndex, 'indexPdfDocument').mockResolvedValue();
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={noop} />);
  fireEvent.change(screen.getByRole('combobox', { name: '搜索文档和内容' }), { target: { value: 'theorem' } });
  await waitFor(() => expect(index).toHaveBeenCalledWith(pdf.id, 'pdf-hash', pdf.updatedAt));
});

it('returns and jumps to handwriting FTS entries for a one character CJK query', async () => {
  const doc = newDocument('pdf', 'Handwriting notes.pdf', 'handwriting');
  const entry: FtsEntry = { id: 'handwriting:equation', docId: doc.id, targetId: `pdf-page:${doc.id}:1`, source: 'handwriting',
    bbox: { minX: 12, minY: 18, maxX: 92, maxY: 64 }, text: '秩序保持映射', updatedAt: 2 };
  const pdfEntry: FtsEntry = { id: 'pdf:page', docId: doc.id, targetId: `pdf-page:${doc.id}:1`, source: 'pdf-text',
    bbox: { minX: 10, minY: 10, maxX: 100, maxY: 70 }, text: '秩序连续性', updatedAt: 2 };
  await inkDb.documents.put(doc);
  await indexFtsEntries([entry, pdfEntry]);
  useInkStore.setState({ documents: [doc] });
  const onJump = vi.fn();
  render(<CommandPalette actions={[]} onFilter={noop} onJump={onJump} onClose={noop} />);
  const search = screen.getByRole('combobox', { name: '搜索文档和内容' });
  fireEvent.change(search, { target: { value: '秩' } });
  await screen.findByText('秩序保持映射');
  await screen.findByText('秩序连续性');
  const handwritingOption = screen.getAllByRole('option').find((option) => option.textContent?.includes('秩序保持映射'))!;
  fireEvent.click(handwritingOption);
  expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ targetId: entry.targetId, bbox: entry.bbox }));
});

it('searches workspace resources and opens a matched resource in its workspace dock', async () => {
  const root = newDocument('board', 'Media workspace', 'media');
  const resource = { id: 'baidu-video', kind: 'video' as const, label: 'Lecture', createdAt: 1,
    externalOrigin: { provider: 'baidu' as const, remotePath: '/course/linear-algebra.mp4', fileName: 'linear-algebra.mp4' } };
  const workspace = { ...root, workspace: addResourceToConfig(resolveStudyWorkspace(root, []), resource) };
  await inkDb.documents.put(workspace);
  useInkStore.setState({ documents: [workspace], activeTabId: workspace.id });
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={noop} />);
  const search = screen.getByRole('combobox', { name: '搜索文档和内容' });
  fireEvent.change(search, { target: { value: 'linear-algebra' } });
  const option = await screen.findByRole('option', { name: /Lecture · video/ });
  expect(option.textContent).toContain('Media workspace');
  fireEvent.click(option);
  await waitFor(() => {
    const saved = useInkStore.getState().documents.find(({ id }) => id === workspace.id)!;
    expect(resolveStudyWorkspace(saved, useInkStore.getState().documents).dockRoot).toBeTruthy();
  });
});

it('searches spatial link labels and opens the linked anchor resource', async () => {
  const root = newDocument('board', 'Linked workspace', 'linked');
  const activeWorkspace = newDocument('board', 'Current workspace', 'current');
  const resource = { id: 'web-resource', kind: 'web' as const, label: 'Reference page', url: 'https://example.test', createdAt: 1 };
  const base = resolveStudyWorkspace(root, []);
  const workspace = { ...root, workspace: addResourceToConfig(base, resource) };
  const anchor = { docId: root.id, targetId: `board:${root.id}` as const, bbox: { minX: 1, minY: 2, maxX: 30, maxY: 40 },
    kind: 'web-anchor' as const, resourceId: resource.id, url: resource.url };
  const link = { id: 'link-entry', workspaceId: workspace.id, kind: 'link' as const, createdAt: 1, label: 'Important theorem',
    from: anchor, to: anchor };
  await inkDb.documents.bulkPut([workspace, activeWorkspace]);
  await inkDb.spatialLinks.put(link);
  useInkStore.setState({ documents: [workspace, activeWorkspace], activeTabId: activeWorkspace.id, openTabIds: [activeWorkspace.id], spatialLinks: [link] });
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={noop} />);
  const search = screen.getByRole('combobox', { name: '搜索文档和内容' });
  fireEvent.change(search, { target: { value: 'theorem' } });
  const option = await screen.findByRole('option', { name: /Important theorem/ });
  expect(option.textContent).toContain('Linked workspace');
  fireEvent.click(option);
  await waitFor(() => expect(useInkStore.getState().activeTabId).toBe(workspace.id));
});
