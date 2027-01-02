import { AlertCircle, Check, Clock, Download, GitMerge, LogOut, RefreshCw, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { inkDb } from '../db/inkDb';
import { useI18n, type MessageKey } from '../i18n';
import { useInkStore } from '../store/useInkStore';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import {
  buildDiagnosticPackage,
  diagnosticFileName,
  listDeviceRecords,
  registerLocalDevice,
  subscribeDeviceRecords,
  type DeviceSyncRecord,
  type DeviceSyncStatus,
  type DiagnosticPackage,
} from '../sync/deviceSyncState';
import './transferStatusPill.css';
import { requestAccountLogout } from './LogoutConfirmModals';
import { LifeosAccountLink } from './SuiteControls';

type DeviceBadgeStatus = DeviceSyncStatus | 'pending';

const statusLabels = {
  idle: 'sync.panel.idle',
  syncing: 'library.card.stateSyncing',
  offline: 'sync.panel.offline',
  error: 'sync.panel.error',
  conflict: 'sync.panel.conflict',
  pending: 'library.card.statePending',
} satisfies Record<DeviceBadgeStatus, MessageKey>;

const statusIcons = {
  idle: Check,
  syncing: RefreshCw,
  offline: WifiOff,
  error: AlertCircle,
  conflict: GitMerge,
  pending: Clock,
} satisfies Record<DeviceBadgeStatus, typeof Check>;

interface SyncPanelProps {
  /** 手动重同步：绕过退避立即 flush（由既有同步流程执行实际推送） */
  onResync?: () => void;
  /** 导出诊断包；缺省时走浏览器默认下载。可注入以便单测断言 */
  onExportDiagnostics?: (pkg: DiagnosticPackage, fileName: string) => void;
}

function shortId(deviceId: string): string {
  return deviceId.length > 8 ? `${deviceId.slice(0, 8)}…` : deviceId;
}

function DeviceRow({ record, browserOffline }: { record: DeviceSyncRecord; browserOffline: boolean }) {
  const { t, intlLocale } = useI18n();
  const status = record.isLocal && browserOffline && record.status !== 'conflict' ? 'offline' : record.status;
  const badge = status === 'idle' && record.pendingCount > 0 ? 'pending' : status;
  const StatusIcon = statusIcons[badge];
  const statusLabel = badge === 'idle' && record.lastSuccessAt !== null ? 'library.card.stateSynced' : statusLabels[badge];
  const lastSuccess = record.lastSuccessAt === null ? t('sync.panel.never') : new Date(record.lastSuccessAt).toLocaleString(intlLocale);
  return <li className="sync-panel-row" data-device-status={status} data-device-local={record.isLocal}>
    <div className="sync-panel-row-heading">
      <span className="sync-panel-device">
        <span className="sync-panel-platform">{record.platform}</span>
        <span className="sync-panel-id font-mono-tabular" title={record.deviceId}>{shortId(record.deviceId)}</span>
        {record.isLocal && <span className="sync-panel-local-badge">{t('sync.panel.local')}</span>}
      </span>
      <span className="sync-panel-status" data-status={badge} role="status">
        <StatusIcon size={12} strokeWidth={1.5} aria-hidden="true" />
        <span>{t(statusLabel)}</span>
      </span>
    </div>
    <div className="sync-panel-meta font-mono-tabular">
      <span>{t('sync.panel.lastSuccess', { time: lastSuccess })}</span>
      <span>{t('sync.panel.queueCounts', { pending: record.pendingCount, retries: record.retries })}</span>
    </div>
    {record.failureReason && <div className="sync-panel-reason" role="alert">
      <span>{t('sync.panel.failureReason', { reason: record.failureReason })}</span>
    </div>}
  </li>;
}

function defaultDownload(pkg: DiagnosticPackage, fileName: string): void {
  const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function SyncPanel({ onResync, onExportDiagnostics }: SyncPanelProps) {
  const { t } = useI18n();
  const [records, setRecords] = useState<DeviceSyncRecord[]>([]);
  const [browserOffline, setBrowserOffline] = useState(() => globalThis.navigator?.onLine === false);
  const signedIn = useInkStore((state) => Boolean(state.workspaceSettings.authToken));

  useEffect(() => {
    let mounted = true;
    const unsubscribe = subscribeDeviceRecords(() => setRecords(listDeviceRecords()));
    setRecords(listDeviceRecords());
    void registerLocalDevice(inkDb.kv)
      .then(() => { if (mounted) setRecords(listDeviceRecords()); })
      .catch(() => { /* 持久化不可用时静默退化为仅内存记录 */ });
    const updateNetwork = () => setBrowserOffline(navigator.onLine === false);
    window.addEventListener('online', updateNetwork);
    window.addEventListener('offline', updateNetwork);
    return () => {
      mounted = false;
      unsubscribe();
      window.removeEventListener('online', updateNetwork);
      window.removeEventListener('offline', updateNetwork);
    };
  }, []);

  const exportDiagnostics = () => {
    const pkg = buildDiagnosticPackage({ records: listDeviceRecords() });
    const fileName = diagnosticFileName(pkg.generatedAt);
    if (onExportDiagnostics) onExportDiagnostics(pkg, fileName);
    else defaultDownload(pkg, fileName);
  };

  return <section className="sync-panel" aria-label={t('sync.panel.label')}>
    <div className="sync-panel-header">
      <h3>{t('sync.panel.title')}</h3>
      <span className="sync-panel-count font-mono-tabular">{t('sync.panel.deviceCount', { count: records.length })}</span>
    </div>
    <ul className="sync-panel-list">
      {records.map((record) => <DeviceRow key={record.deviceId} record={record} browserOffline={browserOffline} />)}
    </ul>
    <div className="sync-panel-actions">
      <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" disabled={!onResync} onClick={onResync}>
        <RefreshCw size={12} strokeWidth={1.5} aria-hidden="true" />{t('sync.panel.resync')}
      </LiquidPillButton>
      <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" onClick={exportDiagnostics}>
        <Download size={12} strokeWidth={1.5} aria-hidden="true" />{t('sync.panel.exportDiagnostics')}
      </LiquidPillButton>
      <LifeosAccountLink className="sync-panel-account-link" />
      {signedIn && <LiquidPillButton size="sm" variant="danger" onClick={requestAccountLogout}>
        <LogOut size={12} strokeWidth={1.5} aria-hidden="true" />{t('sync.panel.signOut')}
      </LiquidPillButton>}
    </div>
  </section>;
}
