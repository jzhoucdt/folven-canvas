// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { t } from '../../i18n';
import { useCollabStore } from '../../store/collabStore';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { SnapshotKind, WorkspaceSnapshot } from '../../types/ink';
import { TimeMachineDrawer, type TimeMachineRestoreStatus } from '../TimeMachineDrawer';

const doc = newDocument('board', '热学笔记', 'time-machine-drawer');

function snapshot(id: string, label: string, kind: SnapshotKind, createdAt: number): WorkspaceSnapshot {
  return {
    id, workspaceId: doc.id, kind, label, createdAt,
    summary: {
      strokesDelta: kind === 'manual' ? 2 : 0, notesDelta: 0, clipsDelta: 0, linksDelta: 0,
      totalStrokes: 2, totalNotes: 0, totalClips: 0, totalLinks: 0,
    },
    payload: {
      rootDoc: { id: doc.id }, childDocs: [], strokesByTarget: {}, notesByTarget: {},
      clipsByTarget: {}, imagesByTarget: {}, spatialLinks: [],
    },
  };
}

describe('Time Machine drawer', () => {
  let mount: HTMLDivElement;
  let root: Root;
  const addedDialogMethods: ('showModal' | 'close')[] = [];
  const onRestore = vi.fn();
  const onClose = vi.fn();
  const backups = Array.from({ length: 5 }, (_, i) => snapshot(`backup-${i}`, `版本 ${i}`, i === 4 ? 'safety' : 'auto', i));

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    onRestore.mockClear();
    onClose.mockClear();
    addedDialogMethods.length = 0;
    for (const method of ['showModal', 'close'] as const) {
      if (!(method in HTMLDialogElement.prototype)) {
        addedDialogMethods.push(method);
        Object.defineProperty(HTMLDialogElement.prototype, method, {
          configurable: true,
          value(this: HTMLDialogElement) { this.open = method === 'showModal'; },
        });
      }
    }
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await inkDb.delete();
    mount.remove();
    for (const method of addedDialogMethods) {
      delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>)[method];
    }
    vi.unstubAllGlobals();
  });

  async function render(snapshots: WorkspaceSnapshot[]) {
    await inkDb.workspaceSnapshots.bulkPut(snapshots);
    await act(async () => {
      root.render(<TimeMachineDrawer doc={doc} onClose={onClose} restoring={false} onRestore={onRestore} />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(useInkStore.getState().workspaceSnapshots).toHaveLength(snapshots.length));
    });
  }

  function button(label: string) {
    const match = [...mount.querySelectorAll<HTMLButtonElement>('button')].find((element) =>
      (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label);
    expect(match, `button ${label}`).toBeDefined();
    return match!;
  }

  function autoHeading() {
    return mount.querySelector<HTMLButtonElement>('.tm-auto-heading')!;
  }

  function visibleBackups() {
    return Array.from(mount.querySelectorAll('.tm-auto-row .tm-snapshot-label'), (label) => label.textContent);
  }

  it('opens the history drawer as a labelled native modal and restores focus on unmount', async () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    trigger.focus();
    await render([backups[0]]);
    const dialog = mount.querySelector<HTMLDialogElement>('dialog.tm-drawer');
    expect(dialog?.open).toBe(true);
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog!.getAttribute('aria-labelledby')!)?.textContent).toBe('版本时光机');
    const cancel = new Event('cancel', { cancelable: true });
    dialog!.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    await act(() => root.render(null));
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('shows restore progress and cancellation beside the disabled restore action, then reports the rollback', async () => {
    const milestone = snapshot('restore-progress', '恢复测试', 'manual', 1);
    const onCancelRestore = vi.fn();
    await render([milestone]);
    const renderStatus = (restoreStatus: TimeMachineRestoreStatus) => act(() => root.render(
      <TimeMachineDrawer doc={doc} onClose={onClose} onRestore={onRestore} onCancelRestore={onCancelRestore}
        restoring={restoreStatus.kind === 'running'} restoreStatus={restoreStatus} />,
    ));

    await renderStatus({ kind: 'running', cancelling: false, progress: { collection: 'strokes', processed: 100, total: 480 } });
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('笔迹 100/480');
    expect(button(t('timeMachine.restoreSnapshot', { label: milestone.label })).disabled).toBe(true);
    await act(() => button('取消恢复').click());
    expect(onCancelRestore).toHaveBeenCalledOnce();

    await renderStatus({ kind: 'cancelled', message: '已取消恢复 · 已回滚到恢复前状态' });
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('已回滚到恢复前状态');
    expect(button(t('timeMachine.restoreSnapshot', { label: milestone.label })).disabled).toBe(false);
  });

  it('shows cloud retention only while an authenticated owner sync is active', async () => {
    await render([]);
    const badge = () => mount.querySelector('.tm-permanent-pill')?.textContent;
    expect(badge()).toBe(t('timeMachine.localOnly'));

    await act(() => {
      useInkStore.setState((state) => ({
        workspaceSettings: { ...state.workspaceSettings, syncEnabled: true, serverUrl: 'https://sync.example.test', authToken: ' ' },
      }));
    });
    expect(badge()).toBe(t('timeMachine.localOnly'));

    await act(() => {
      useInkStore.setState((state) => ({
        workspaceSettings: { ...state.workspaceSettings, syncEnabled: true, serverUrl: 'https://sync.example.test', authToken: 'token' },
      }));
    });
    expect(badge()).toBe(t('timeMachine.cloudPermanent'));

    await act(() => useCollabStore.setState({ mode: 'guest' }));
    expect(badge()).toBe(t('timeMachine.localOnly'));
  });

  it('pins named milestones above the latest three backups and lets the user expand or collapse them', async () => {
    const milestone = snapshot('milestone', '完成推导', 'manual', -1);
    await render([...backups, milestone]);

    const sections = Array.from(mount.querySelectorAll('.tm-timeline > section'));
    expect(sections[0].textContent).toContain('命名里程碑');
    expect(sections[0].textContent).toContain(t('timeMachine.localOnly'));
    expect(sections[0].textContent).toContain('完成推导');
    expect(sections[0].textContent).toContain('+2 笔迹');
    expect(sections[0].querySelector('.tm-count-badge')?.textContent).toBe('1');
    expect(autoHeading().textContent).toContain('自动备份 · 5 / 40');
    expect(autoHeading().getAttribute('aria-expanded')).toBe('false');
    expect(visibleBackups()).toEqual(['版本 4', '版本 3', '版本 2']);
    expect(sections[1].textContent).toContain('安全保底');
    expect(mount.querySelector('footer')?.textContent).toBe('自动快照仅存本机 · 滚动保留最近 40 版');

    await act(() => button('展开全部 5 条自动备份').click());
    expect(autoHeading().getAttribute('aria-expanded')).toBe('true');
    expect(visibleBackups()).toEqual(['版本 4', '版本 3', '版本 2', '版本 1', '版本 0']);
    await act(() => autoHeading().click());
    expect(autoHeading().getAttribute('aria-expanded')).toBe('false');
    expect(visibleBackups()).toEqual([]);
    await act(() => autoHeading().click());
    expect(visibleBackups()).toHaveLength(5);

    await act(() => button(t('timeMachine.restoreSnapshot', { label: milestone.label })).click());
    expect(onRestore).not.toHaveBeenCalled();
    await act(() => button(t('timeMachine.restoreWorkspace')).click());
    expect(onRestore).toHaveBeenCalledExactlyOnceWith(milestone.id, 'workspace');

    onRestore.mockClear();
    await act(() => button(t('timeMachine.restoreSnapshot', { label: '版本 4' })).click());
    await act(() => button(t('timeMachine.restorePage')).click());
    expect(onRestore).toHaveBeenCalledExactlyOnceWith('backup-4', 'page');
  });

  it('expands all backups without milestones and previews and deletes a safety backup', async () => {
    await render(backups);

    expect(mount.querySelector('.tm-milestone-empty')?.textContent).toBe('尚无命名里程碑，可在重要节点手动保存');
    expect(autoHeading().getAttribute('aria-expanded')).toBe('true');
    expect(visibleBackups()).toHaveLength(5);

    await act(async () => {
      button('预览 版本 4').click();
      await vi.waitFor(() => expect(useInkStore.getState().timeMachinePreview?.snapshot.id).toBe('backup-4'));
    });
    expect(button('预览 版本 4').getAttribute('aria-pressed')).toBe('true');

    await act(() => button(t('timeMachine.deleteSnapshot', { label: '版本 4' })).click());
    expect(useInkStore.getState().workspaceSnapshots).toHaveLength(5);
    expect(await inkDb.workspaceSnapshots.get('backup-4')).toBeDefined();
    await act(() => button(t('timeMachine.cancelDelete', { label: '版本 4' })).click());
    expect(await inkDb.workspaceSnapshots.get('backup-4')).toBeDefined();
    await act(() => button(t('timeMachine.deleteSnapshot', { label: '版本 4' })).click());
    await act(async () => {
      button(t('timeMachine.confirmDelete', { label: '版本 4' })).click();
      await vi.waitFor(() => expect(useInkStore.getState().workspaceSnapshots).toHaveLength(4));
    });
    expect(await inkDb.workspaceSnapshots.get('backup-4')).toBeUndefined();
    expect(useInkStore.getState().timeMachinePreview).toBeNull();
    expect(autoHeading().textContent).toContain('自动备份 · 4 / 40');
  });

  it('requires Dialog confirmation before deleting a named milestone', async () => {
    const milestone = snapshot('milestone-delete', '定稿版本', 'manual', 10);
    await render([milestone]);
    const deleteLabel = t('timeMachine.deleteSnapshot', { label: milestone.label });
    await act(() => button(deleteLabel).click());
    const dialog = mount.querySelector<HTMLDialogElement>('dialog');
    expect(dialog?.open).toBe(true);
    expect(dialog?.textContent).toContain(milestone.label);
    expect(await inkDb.workspaceSnapshots.get(milestone.id)).toBeDefined();

    await act(() => button(t('app.cancel')).click());
    expect(mount.querySelector('dialog.ink-compact-dialog')).toBeNull();
    expect(await inkDb.workspaceSnapshots.get(milestone.id)).toBeDefined();

    await act(() => button(deleteLabel).click());
    await act(async () => {
      button(t('timeMachine.deletePermanently')).click();
      await vi.waitFor(() => expect(useInkStore.getState().workspaceSnapshots).toHaveLength(0));
    });
    expect(await inkDb.workspaceSnapshots.get(milestone.id)).toBeUndefined();
  });
});
