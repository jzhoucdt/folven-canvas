// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { t } from '../../i18n';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { SnapshotKind, WorkspaceSnapshot } from '../../types/ink';
import { TimeMachineDrawer, type TimeMachineRestoreStatus } from '../TimeMachineDrawer';
import floatingPenBoxCss from '../floatingPenBox.css?raw';
import radialWheelCss from '../radialWheel.css?raw';
import timeMachineCss from '../timeMachine.css?raw';
import workspaceCss from '../../workspace.css?raw';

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
    expect(button('恢复整个工作区到 恢复测试').disabled).toBe(true);
    await act(() => button('取消恢复').click());
    expect(onCancelRestore).toHaveBeenCalledOnce();

    await renderStatus({ kind: 'cancelled', message: '已取消恢复 · 已回滚到恢复前状态' });
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('已回滚到恢复前状态');
    expect(button('恢复整个工作区到 恢复测试').disabled).toBe(false);
  });

  it('pins named milestones above the latest three backups and lets the user expand or collapse them', async () => {
    const milestone = snapshot('milestone', '完成推导', 'manual', -1);
    await render([...backups, milestone]);

    const sections = Array.from(mount.querySelectorAll('.tm-timeline > section'));
    expect(sections[0].textContent).toContain('命名里程碑');
    expect(sections[0].textContent).toContain('云端硬盘永久保留');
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

    await act(() => button('恢复整个工作区到 完成推导').click());
    expect(onRestore).toHaveBeenCalledExactlyOnceWith(milestone.id);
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
    expect(mount.querySelector('dialog')).toBeNull();
    expect(await inkDb.workspaceSnapshots.get(milestone.id)).toBeDefined();

    await act(() => button(deleteLabel).click());
    await act(async () => {
      button(t('timeMachine.deletePermanently')).click();
      await vi.waitFor(() => expect(useInkStore.getState().workspaceSnapshots).toHaveLength(0));
    });
    expect(await inkDb.workspaceSnapshots.get(milestone.id)).toBeUndefined();
  });

  it('dismisses on Escape when idle and ignores Escape when restoring, defaultPrevented, composing, or confirming deletion', async () => {
    const milestone = snapshot('escape-milestone', '待删版本', 'manual', 10);
    await render([milestone]);

    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(() => {
      window.dispatchEvent(enterEvent);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(enterEvent.defaultPrevented).toBe(false);

    const preventedEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    preventedEvent.preventDefault();
    await act(() => {
      window.dispatchEvent(preventedEvent);
    });
    expect(onClose).not.toHaveBeenCalled();

    const composingEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
    await act(() => {
      window.dispatchEvent(composingEvent);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(composingEvent.defaultPrevented).toBe(false);

    await act(() => button(t('timeMachine.deleteSnapshot', { label: milestone.label })).click());
    const confirmDialogEscapeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(() => {
      window.dispatchEvent(confirmDialogEscapeEvent);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmDialogEscapeEvent.defaultPrevented).toBe(false);
    await act(() => button(t('app.cancel')).click());

    await act(async () => {
      root.render(<TimeMachineDrawer doc={doc} onClose={onClose} restoring={true} onRestore={onRestore} />);
    });
    const restoringEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(() => {
      window.dispatchEvent(restoringEvent);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(restoringEvent.defaultPrevented).toBe(false);

    await act(async () => {
      root.render(<TimeMachineDrawer doc={doc} onClose={onClose} restoring={false} onRestore={onRestore} />);
    });
    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(() => {
      window.dispatchEvent(escapeEvent);
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(escapeEvent.defaultPrevented).toBe(true);
  });

  it('stacks .tm-drawer-overlay below .ink-top-bar and above floating pen overlays', () => {
    const readZIndex = (css: string, selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`${escaped}\\s*\\{[^}]*z-index:\\s*(\\d+)`));
      expect(match, `z-index for ${selector}`).not.toBeNull();
      return Number(match![1]);
    };

    const drawerZIndex = readZIndex(timeMachineCss, '.tm-drawer-overlay');
    const topBarZIndex = readZIndex(workspaceCss, '.ink-top-bar[data-workspace-stage="true"]');
    const radialWheelZIndex = readZIndex(radialWheelCss, '.rpw-root');
    const penBoxZIndex = readZIndex(floatingPenBoxCss, '.ink-pen-box');

    expect(drawerZIndex).toBe(50);
    expect(drawerZIndex).toBeLessThan(topBarZIndex);
    expect(drawerZIndex).toBeGreaterThan(radialWheelZIndex);
    expect(drawerZIndex).toBeGreaterThan(penBoxZIndex);
  });
});
