import { AlertTriangle, Files, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { useImportActivityStore } from '../store/importActivity';
import { LiquidPillButton, LiquidSurface } from '../ui/glass';

export function ImportActivityPill() {
  const { t } = useI18n();
  const { pending, result, warning, dismissResult, dismissWarning } = useImportActivityStore();
  const progress = pending.values().next().value;
  const notice = result?.kind === 'error' || !progress ? result : null;
  if (!progress && !notice && !warning) return null;

  const converting = progress?.stage === 'converting';
  const percent = progress?.percent !== undefined && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Math.round(progress.percent))) : undefined;
  const alerts = [
    { info: warning, error: true, dismiss: dismissWarning, label: t('import.dismissWarning') },
    { info: notice, error: notice?.kind === 'error', dismiss: dismissResult, label: t('import.dismissResult') },
  ];

  return <div className="ink-workspace-activity">
    {alerts.map(({ info, error, dismiss, label }) => info && <LiquidSurface key={label} tier="control"
      bucket="lg-refract-pill-lg" className="ink-folder-import-pill">
      {error && <AlertTriangle size={14} strokeWidth={1.75} className="ink-import-warning-icon" aria-hidden="true" />}
      <span role={error ? 'alert' : 'status'} title={info.details}>{info.message}</span>
      <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label={label} onClick={dismiss}>
        <X size={14} strokeWidth={1.5} aria-hidden="true" />
      </LiquidPillButton>
    </LiquidSurface>)}
    {progress && <LiquidSurface tier="control" bucket="lg-refract-pill-lg"
      className={`ink-folder-import-pill${converting ? ' ink-pptx-shelf-pill' : ''}`}>
      {converting ? <Files size={15} strokeWidth={1.5} aria-hidden="true" />
        : <span className="ink-loading-dot is-pulsing" aria-hidden="true" />}
      <span role="status">{progress.label} · {t(`import.stage.${progress.stage}`)}</span>
      {percent !== undefined ? <>
        <progress aria-label={t('import.progress')} value={percent} max={100} />
        <span className="ink-activity-percent" aria-hidden="true">{percent}%</span>
      </> : <span className="ink-activity-progress-track" aria-hidden="true"><span className="ink-launch-progress-fill" /></span>}
    </LiquidSurface>}
  </div>;
}
