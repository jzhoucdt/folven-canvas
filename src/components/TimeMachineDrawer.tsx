import { Check, ChevronRight, History, Trash2, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useInkStore } from '../store/useInkStore';
import { useI18n } from '../i18n';
import { useCollabStore } from '../store/collabStore';
import {
  AUTO_SNAPSHOT_MAX_COUNT, AUTO_SNAPSHOT_MIN_EDITS, AUTO_SNAPSHOT_MIN_INTERVAL_MS,
  captureWorkspaceSnapshot, deleteWorkspaceSnapshot, formatSnapshotSummary, isCloudSnapshotSyncActive,
} from '../store/timeMachine';
import type { RestoreProgress } from '../store/timeMachine';
import type { InkDocument, WorkspaceSnapshotEntry } from '../types/ink';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { useNativeDialogFocus } from '../ui/glass/useNativeDialogFocus';
import { useNativeWebPaneOverlayFreeze } from '../web/nativePaneOverlayFreeze';
import { Dialog } from './Dialog';
import './timeMachine.css';

interface TimeMachineDrawerProps {
  doc: InkDocument;
  onClose(): void;
  onRestore(snapshotId: string, scope?: 'workspace' | 'page'): void;
  restoring: boolean;
  restoreStatus?: TimeMachineRestoreStatus | null;
  onCancelRestore?(): void;
}

export type TimeMachineRestoreStatus =
  | { kind: 'running'; progress?: RestoreProgress; cancelling: boolean }
  | { kind: 'success' | 'cancelled' | 'failed'; message: string };

const AUTO_SNAPSHOT_MIN_INTERVAL_MINUTES = Math.round(AUTO_SNAPSHOT_MIN_INTERVAL_MS / 60_000);
const NARROW_VIEWPORT_MAX_WIDTH = 720;

function isNarrowViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth <= NARROW_VIEWPORT_MAX_WIDTH;
}

const restoreCategories: Record<RestoreProgress['collection'], string> = {
  documents: '文档', strokes: '笔迹', notes: '笔记', clips: '摘录', images: '图片', docRefs: '文献卡', pageFrames: 'PDF 页框', spatialLinks: '关联',
};

export function TimeMachineRestoreFeedback({ status, onCancel }: {
  status?: TimeMachineRestoreStatus | null;
  onCancel?(): void;
}) {
  if (!status) return null;
  if (status.kind !== 'running') {
    return <p className="tm-restore-feedback" role={status.kind === 'failed' ? 'alert' : 'status'}>{status.message}</p>;
  }
  const progress = status.progress;
  return <div className="tm-restore-feedback">
    <span role="status">
      {status.cancelling ? '正在取消恢复…' : progress ? '正在恢复' : '正在准备恢复…'}
      {progress && ` · ${restoreCategories[progress.collection]} ${progress.processed}/${progress.total}`}
    </span>
    <LiquidPillButton variant="subtle" size="sm" onClick={onCancel} disabled={status.cancelling}>取消恢复</LiquidPillButton>
  </div>;
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function formatHHMM(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function TimeMachineDrawer({ doc, onClose, onRestore, restoring, restoreStatus, onCancelRestore }: TimeMachineDrawerProps) {
  const { t } = useI18n();
  useNativeWebPaneOverlayFreeze(true);
  const allSnapshots = useInkStore((s) => s.workspaceSnapshots);
  const snapshots = useMemo(() => allSnapshots
    .filter((snap) => snap.workspaceId === doc.id)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)), [allSnapshots, doc.id]);
  const manualSnapshots = snapshots.filter((snap) => snap.kind === 'manual');
  const autoSnapshots = snapshots.filter((snap) => snap.kind !== 'manual');
  const preview = useInkStore((s) => s.timeMachinePreview?.workspaceId === doc.id ? s.timeMachinePreview : null);
  const workspaceSettings = useInkStore((s) => s.workspaceSettings);
  const collabMode = useCollabStore((s) => s.mode);
  const cloudSyncActive = isCloudSnapshotSyncActive(workspaceSettings, collabMode);
  const { enterTimeMachinePreview, refreshWorkspaceSnapshots } = useInkStore.getState();
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [autoExpandedOverride, setAutoExpandedOverride] = useState<boolean>();
  const [confirmingSnapshotId, setConfirmingSnapshotId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const drawerTitleId = useId();
  const [confirmAutoDeleteId, setConfirmAutoDeleteId] = useState<string | null>(null);
  const [pendingManualDelete, setPendingManualDelete] = useState<WorkspaceSnapshotEntry | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const milestoneTitleId = useId();
  const autoListId = useId();
  const autoExpanded = autoExpandedOverride ?? (manualSnapshots.length === 0 || autoSnapshots.length <= 3);
  const showTeaser = autoExpandedOverride === undefined && !autoExpanded;

  useNativeDialogFocus(dialogRef, {
    onFallbackEscape: () => { if (!restoring && !pendingManualDelete) onClose(); },
  });

  useEffect(() => {
    void refreshWorkspaceSnapshots(doc.id).catch(() => setError('无法加载快照'));
  }, [doc.id, refreshWorkspaceSnapshots]);

  useEffect(() => {
    setConfirmingSnapshotId(null);
    setConfirmAutoDeleteId(null);
    setPendingManualDelete(null);
  }, [doc.id]);

  useEffect(() => {
    if (restoring) {
      setConfirmingSnapshotId(null);
      setConfirmAutoDeleteId(null);
      setPendingManualDelete(null);
    }
  }, [restoring]);

  async function handleSave() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await captureWorkspaceSnapshot(doc.id, 'manual', label.trim() || undefined);
      await refreshWorkspaceSnapshots(doc.id);
      setLabel('');
    } catch {
      setError('无法保存命名快照');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(snapshotId: string) {
    if (deletingId) return;
    setDeletingId(snapshotId);
    setError('');
    try {
      await deleteWorkspaceSnapshot(snapshotId);
      setConfirmingSnapshotId((current) => current === snapshotId ? null : current);
      if (useInkStore.getState().timeMachinePreview?.snapshot.id === snapshotId) {
        useInkStore.getState().exitTimeMachinePreview();
      }
      await refreshWorkspaceSnapshots(doc.id);
    } catch {
      setError('无法删除快照');
    } finally {
      setDeletingId(null);
      setConfirmAutoDeleteId((current) => current === snapshotId ? null : current);
      setPendingManualDelete((current) => current?.id === snapshotId ? null : current);
    }
  }

  function requestDelete(snap: WorkspaceSnapshotEntry) {
    if (restoring || deletingId) return;
    setError('');
    setConfirmingSnapshotId(null);
    if (snap.kind === 'manual') {
      setConfirmAutoDeleteId(null);
      setPendingManualDelete(snap);
      return;
    }
    setPendingManualDelete(null);
    setConfirmAutoDeleteId(snap.id);
  }

  async function handlePreview(snapshot: WorkspaceSnapshotEntry) {
    setError('');
    try {
      await enterTimeMachinePreview(snapshot);
      if (isNarrowViewport()) {
        useInkStore.getState().setTimeMachineOpen(false, { keepPreview: true });
      }
    } catch (problem) {
      setError(problem instanceof Error ? `无法预览快照 · ${problem.message}` : '无法预览快照');
    }
  }

  function handleConfirmRestore(snapshotId: string, scope: 'workspace' | 'page') {
    setConfirmingSnapshotId(null);
    onRestore(snapshotId, scope);
  }

  function renderSnapshot(snap: WorkspaceSnapshotEntry) {
    const isActive = preview?.snapshot.id === snap.id;
    const isConfirming = confirmingSnapshotId === snap.id && !restoring;
    const delta = snap.summary && formatSnapshotSummary(snap.summary);
    const changes = delta && delta !== '无变化' ? delta.split(' · ') : [];
    const manual = snap.kind === 'manual';
    return <li key={snap.id} className={manual ? 'tm-milestone-card' : 'tm-auto-row'} data-active={isActive} data-confirming={isConfirming || undefined}>
      <div className="tm-snapshot-row">
      <button type="button" className="tm-snapshot-preview" aria-label={`预览 ${snap.label}`} aria-pressed={isActive} disabled={restoring}
        onClick={() => void handlePreview(snap)}>
        <span className="tm-snapshot-marker" data-kind={snap.kind} aria-hidden="true" />
        <span className="tm-snapshot-body">
          <span className="tm-snapshot-top">
            <span className="tm-snapshot-label" title={snap.label}>{snap.label}</span>
            {!manual && <span className="tm-kind-pill" data-kind={snap.kind}>{snap.kind === 'safety' ? '安全保底' : '自动'}</span>}
          </span>
          <span className="tm-snapshot-meta">
            <span>{relativeTime(snap.createdAt)}</span><span>·</span><span>{formatHHMM(snap.createdAt)}</span>
            {isActive && <span className="tm-active-preview">{t('timeMachine.previewing')}</span>}
          </span>
          {changes.length > 0 && <span className="tm-snapshot-delta" title={delta}>
            {changes.map((change) => <span key={change} data-tone={change.startsWith('+') ? 'added' : 'removed'}>{change}</span>)}
          </span>}
        </span>
      </button>
      <div className="tm-snapshot-actions">
        <LiquidPillButton variant="subtle" size="sm" disabled={restoring} aria-label={t('timeMachine.restoreSnapshot', { label: snap.label })} aria-expanded={isConfirming}
          onClick={() => {
            setConfirmAutoDeleteId(null);
            setConfirmingSnapshotId((current) => current === snap.id ? null : snap.id);
          }}>{t('timeMachine.restore')}</LiquidPillButton>
        {!manual && confirmAutoDeleteId === snap.id ? (
          <div className="tm-snapshot-confirm" role="group" aria-label={t('timeMachine.confirmDeleteGroup', { label: snap.label })}>
            <span className="tm-snapshot-confirm-label">{t('timeMachine.confirmDeletePrompt')}</span>
            <button type="button" className="tm-snapshot-confirm-btn is-danger" aria-label={t('timeMachine.confirmDelete', { label: snap.label })}
              disabled={restoring || deletingId === snap.id} onClick={() => void handleDelete(snap.id)}>
              <Check size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <button type="button" className="tm-snapshot-confirm-btn" aria-label={t('timeMachine.cancelDelete', { label: snap.label })}
              disabled={deletingId === snap.id} onClick={() => setConfirmAutoDeleteId(null)}>
              <X size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <span className="tm-snapshot-delete-slot is-separated">
            <button type="button" className="tm-snapshot-delete" aria-label={t('timeMachine.deleteSnapshot', { label: snap.label })}
              disabled={restoring || deletingId === snap.id} onClick={() => requestDelete(snap)}>
              <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </span>
        )}
      </div>
      </div>
      {isConfirming && <div className="tm-restore-confirm" role="group" aria-label={t('timeMachine.confirmRestoreGroup', { label: snap.label })}>
        <p className="tm-restore-confirm-note">{t('timeMachine.restoreBackupNote')}</p>
        <div className="tm-restore-confirm-actions">
          <LiquidPillButton variant="prominent" size="sm" disabled={restoring}
            onClick={() => handleConfirmRestore(snap.id, 'workspace')}>{t('timeMachine.restoreWorkspace')}</LiquidPillButton>
          <LiquidPillButton variant="subtle" size="sm" disabled={restoring}
            onClick={() => handleConfirmRestore(snap.id, 'page')}>{t('timeMachine.restorePage')}</LiquidPillButton>
          <button type="button" className="tm-restore-confirm-cancel" disabled={restoring}
            onClick={() => setConfirmingSnapshotId(null)}>{t('app.cancel')}</button>
        </div>
      </div>}
    </li>;
  }

  return (
    <>
    <dialog ref={dialogRef} tabIndex={-1} role="dialog" className="tm-drawer lg-modal" data-dial-zone="time-machine"
      aria-label="版本时光机" aria-labelledby={drawerTitleId} aria-modal="true"
      onCancel={(event) => { event.preventDefault(); if (!restoring && !pendingManualDelete) onClose(); }}
      onClick={(event) => {
        if (restoring || pendingManualDelete || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose();
      }}>
        <span className="lg-refract-backdrop" data-refract-bucket="sidebar" aria-hidden="true" />
        <div className="tm-drawer-header">
          <History size={16} strokeWidth={1.5} aria-hidden="true" className="tm-header-icon" />
          <div className="tm-drawer-title">
            <h2 id={drawerTitleId} className="tm-drawer-title-main">版本时光机</h2>
            <span className="tm-drawer-title-sub">{doc.title}</span>
          </div>
          <button type="button" className="ink-dialog-close-btn" aria-label="关闭时光机" disabled={restoring} onClick={onClose}>
            <X size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        <form className="tm-save-bar" onSubmit={(e) => { e.preventDefault(); void handleSave(); }}>
          <input className="tm-save-input ink-glass-input" aria-label="里程碑名称" placeholder="输入里程碑名称，如「推完麦克斯韦速率分布」…"
            value={label} onChange={(e) => setLabel(e.currentTarget.value)} />
          <LiquidPillButton type="submit" variant="prominent" size="sm" disabled={saving || restoring}>保存命名快照</LiquidPillButton>
        </form>
        {error && <p className="tm-drawer-error" role="alert">{error}</p>}

        <div className="tm-timeline">
          <section className="tm-milestones" aria-labelledby={milestoneTitleId}>
            <div className="tm-section-heading">
              <h2 className="apple-group-caption" id={milestoneTitleId}>命名里程碑</h2>
              <span className="tm-permanent-pill" data-synced={cloudSyncActive ? 'true' : 'false'}>
                {cloudSyncActive ? t('timeMachine.cloudPermanent') : t('timeMachine.localOnly')}
              </span>
              {manualSnapshots.length > 0 && <span className="tm-count-badge">{manualSnapshots.length}</span>}
            </div>
            <TimeMachineRestoreFeedback status={restoreStatus} onCancel={onCancelRestore} />
            {manualSnapshots.length === 0
              ? <p className="tm-milestone-empty apple-inset-card">{t('timeMachine.noMilestones')}</p>
              : <ul className="tm-milestone-list" role="list">{manualSnapshots.map(renderSnapshot)}</ul>}
          </section>

          <section className="tm-auto-section" aria-label="自动备份">
            <button type="button" className="tm-auto-heading" aria-expanded={autoExpanded} aria-controls={autoListId}
              onClick={() => setAutoExpandedOverride(!autoExpanded)}>
              <ChevronRight className="tm-auto-chevron" size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>{`自动备份 · ${autoSnapshots.length} / ${AUTO_SNAPSHOT_MAX_COUNT}`}</span>
            </button>
            {autoSnapshots.length > 0 && (autoExpanded || showTeaser) && (
              <p className="tm-auto-rule">{t('timeMachine.autoSnapshotRule', {
                edits: AUTO_SNAPSHOT_MIN_EDITS, minutes: AUTO_SNAPSHOT_MIN_INTERVAL_MINUTES, count: AUTO_SNAPSHOT_MAX_COUNT,
              })}</p>
            )}
            <div className="tm-auto-content" id={autoListId} hidden={!autoExpanded}>
              {autoExpanded && (autoSnapshots.length > 0
                ? <ul className="tm-auto-list" role="list">{autoSnapshots.map(renderSnapshot)}</ul>
                : <p className="tm-auto-empty">{t('timeMachine.autoSnapshotEmpty', {
                  edits: AUTO_SNAPSHOT_MIN_EDITS, minutes: AUTO_SNAPSHOT_MIN_INTERVAL_MINUTES, count: AUTO_SNAPSHOT_MAX_COUNT,
                })}</p>)}
            </div>
            {showTeaser && <div className="tm-auto-content">
              <ul className="tm-auto-list" role="list">{autoSnapshots.slice(0, 3).map(renderSnapshot)}</ul>
              <button type="button" className="tm-show-all-btn" onClick={() => setAutoExpandedOverride(true)}>
                {`展开全部 ${autoSnapshots.length} 条自动备份`}
              </button>
            </div>}
          </section>
        </div>
        <footer className="tm-drawer-footer">{`自动快照仅存本机 · 滚动保留最近 ${AUTO_SNAPSHOT_MAX_COUNT} 版`}</footer>
    </dialog>
    {pendingManualDelete && <Dialog title={t('timeMachine.deleteMilestoneTitle')} className="ink-compact-dialog"
      onClose={() => { if (!deletingId) setPendingManualDelete(null); }}>
      <div className="tm-delete-dialog-body">
        <p className="tm-delete-dialog-copy">{t('timeMachine.deleteMilestoneBody', { label: pendingManualDelete.label })}</p>
        <div className="tm-delete-dialog-actions">
          <LiquidPillButton variant="subtle" size="sm" disabled={Boolean(deletingId)}
            onClick={() => setPendingManualDelete(null)}>{t('app.cancel')}</LiquidPillButton>
          <LiquidPillButton variant="danger" size="sm" disabled={Boolean(deletingId)}
            onClick={() => void handleDelete(pendingManualDelete.id)}>{t('timeMachine.deletePermanently')}</LiquidPillButton>
        </div>
      </div>
    </Dialog>}
    </>
  );
}
