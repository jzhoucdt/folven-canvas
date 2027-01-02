// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { emptySelection } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { makeInkOSPackage } from '../../export/backupFormat';
import { beginImportActivity, reportSkippedImport, resetImportActivity, useImportActivityStore } from '../../store/importActivity';
import { addSource, flushLibrary, initializeLibrary, type SourceImportProgress } from '../../store/library';
import { defaultReadingState } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument } from '../../types/ink';
import { classifyDropFiles } from '../../utils/importFileClassifier';
import { ExportModal } from '../ExportModal';
import { ImportActivityPill } from '../ImportActivityPill';

function dragEvent(type: 'dragover' | 'drop', files: File[]): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      files,
      items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
      types: ['Files'],
      dropEffect: 'none',
    },
  });
  return event;
}

async function makeBoardBackupBytes(id: string, title: string): Promise<Uint8Array<ArrayBuffer>> {
  const document: InkDocument = {
    id,
    title,
    kind: 'board',
    sourceSha256: null,
    readingState: defaultReadingState,
    folderId: null,
    tags: [],
    starred: false,
    pinned: false,
    trashedAt: null,
    coverDataUrl: null,
    pageCount: 0,
    syncState: 'local-only',
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 0,
  };
  return makeInkOSPackage({ document, content: emptySelection, layers: [] });
}

describe('ImportActivityPill and unified import flows', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let addedDialogMethods: string[];

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,AA==');
    addedDialogMethods = [];
    const dialogPrototype = HTMLDialogElement.prototype;
    for (const [method, open] of [['showModal', true], ['close', false]] as const) {
      if (method in dialogPrototype) continue;
      Object.defineProperty(dialogPrototype, method, { configurable: true, value(this: HTMLDialogElement) { this.open = open; } });
      addedDialogMethods.push(method);
    }
    useInkStore.setState(useInkStore.getInitialState(), true);
    resetImportActivity();
    await inkDb.open();
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    resetImportActivity();
    await inkDb.delete();
    mount.remove();
    for (const method of addedDialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders stacked warning (role=alert) and staged progress (role=status) pills and supports dismissal', async () => {
    const { rejected, acceptedFormatsLabel } = classifyDropFiles([new File(['notes'], 'notes.txt')], 'shelf');
    reportSkippedImport(rejected, acceptedFormatsLabel);
    const activity = beginImportActivity({
      label: '正在导入备份「bulk.zip」',
      stage: 'verifying',
      percent: 50,
    });

    await act(() => root.render(<ImportActivityPill />));

    const alert = mount.querySelector('[role="alert"]');
    const status = mount.querySelector('[role="status"]');
    const progress = mount.querySelector('progress');
    expect(alert?.textContent).toContain('notes.txt');
    expect(status?.textContent).toContain('正在导入备份「bulk.zip」 · 校验中');
    expect(progress?.getAttribute('value')).toBe('50');
    expect(mount.querySelector('.ink-activity-percent')?.textContent).toBe('50%');

    const dismissWarningBtn = mount.querySelector<HTMLButtonElement>('button[aria-label="关闭警告"]')!;
    await act(() => dismissWarningBtn.click());
    expect(mount.querySelector('[role="alert"]')).toBeNull();
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('校验中');

    await act(() => {
      activity.finish({ kind: 'done', message: '已导入 2 份工作区备份' });
    });
    expect(mount.querySelector('.ink-folder-import-pill')?.textContent).toContain('已导入 2 份工作区备份');
    const dismissDoneBtn = mount.querySelector<HTMLButtonElement>('button[aria-label="关闭导入结果"]')!;
    await act(() => dismissDoneBtn.click());
    expect(mount.querySelector('.ink-workspace-activity')).toBeNull();
  });

  it('keeps other imports visible when one finishes out of order or after a reset', async () => {
    const first = beginImportActivity({ label: 'first.pdf', stage: 'reading' });
    const second = beginImportActivity({ label: 'second.zip', stage: 'unpacking' });
    await act(() => root.render(<ImportActivityPill />));
    await act(() => second.finish({ kind: 'error', message: 'second.zip failed' }));
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('first.pdf');
    expect(mount.querySelector('[role="alert"]')?.textContent).toBe('second.zip failed');
    await act(() => {
      resetImportActivity();
      beginImportActivity({ label: 'third.pdf', stage: 'saving' });
      first.finish({ kind: 'done', message: 'first.pdf done' });
    });
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('third.pdf');
    expect(mount.textContent).not.toContain('first.pdf');
  });

  it('emits reading, verifying, and saving progress stages from addSource', async () => {
    await initializeLibrary();
    const stages: SourceImportProgress[] = [];
    const blob = new Blob(['%PDF-1.4\n'], { type: 'application/pdf' });
    await addSource('pdf', 'progress-test.pdf', blob, undefined, 'pdf', undefined, {
      onProgress: (progress) => stages.push(progress),
    });
    expect(stages.map((entry) => entry.stage)).toEqual(['reading', 'verifying', 'saving', 'saving']);
    expect(stages[0].percent).toBeGreaterThan(0);
    expect(stages.at(-1)?.percent).toBe(100);
  });

  it('updates ExportModal bulk export helper text to describe direct .zip drag-and-drop restore', async () => {
    const doc: InkDocument = {
      id: 'ws-1',
      title: 'Linear Algebra',
      kind: 'board',
      sourceSha256: null,
      readingState: defaultReadingState,
      folderId: null,
      tags: [],
      starred: false,
      pinned: false,
      trashedAt: null,
      coverDataUrl: null,
      pageCount: 0,
      syncState: 'local-only',
      createdAt: 1,
      updatedAt: 1,
      lastOpenedAt: 0,
    };
    await act(() => root.render(<ExportModal allWorkspaces forceZip documents={[doc]} onClose={vi.fn()} />));
    expect(mount.textContent).toContain('将 ZIP 拖回书架即可恢复');
  });

  it('unpacks a dropped bulk backup .zip on the shelf and warns on unsupported mixed-batch drops', async () => {
    await act(() => root.render(<App />));
    await act(() => vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true), { interval: 5 }));

    const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const img = new File(['img'], 'photo.png', { type: 'image/png' });
    const zip = new JSZip();
    zip.file('Calculus.inkos', await makeBoardBackupBytes('b-1', 'Calculus'));
    zip.file('nested/Physics.inkos', await makeBoardBackupBytes('b-2', 'Physics'));
    const zipBytes = await zip.generateAsync({ type: 'uint8array' }) as Uint8Array<ArrayBuffer>;
    const zipFile = new File([zipBytes], 'folven-backup.zip', { type: 'application/zip' });

    await act(async () => {
      mount.querySelector('.ink-app')!.dispatchEvent(dragEvent('drop', [zipFile, txt, img]));
      await vi.waitFor(() => expect(useImportActivityStore.getState().result?.kind).toBe('done'));
    });
    const warningAlert = mount.querySelector('.ink-workspace-activity [role="alert"]');
    expect(warningAlert?.textContent).toContain('notes.txt');
    expect(warningAlert?.textContent).toContain('photo.png');
    expect(mount.querySelector('.ink-workspace-activity [role="status"]')?.textContent).toContain('已导入 2 份工作区备份');
    await act(() => mount.querySelector<HTMLButtonElement>('button[aria-label="关闭警告"]')!.click());

    const titles = useInkStore.getState().documents
      .filter((doc) => !doc.parentWorkspaceId && doc.trashedAt === null)
      .map((doc) => doc.title);
    expect(titles).toContain('Calculus');
    expect(titles).toContain('Physics');

    const nonBackupZip = new JSZip();
    nonBackupZip.file('readme.txt', 'not a backup');
    const emptyZipBytes = await nonBackupZip.generateAsync({ type: 'uint8array' }) as Uint8Array<ArrayBuffer>;
    const emptyZipFile = new File([emptyZipBytes], 'random.zip', { type: 'application/zip' });

    await act(async () => {
      mount.querySelector('.ink-app')!.dispatchEvent(dragEvent('drop', [emptyZipFile]));
      await vi.waitFor(() => expect(useImportActivityStore.getState().result?.kind).toBe('error'));
    });
    expect(mount.querySelector('.ink-workspace-activity [role="alert"]')?.textContent)
      .toContain('ZIP 压缩包中未包含 .inkos 工作区备份文件');
  });
});
