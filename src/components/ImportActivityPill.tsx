import { AlertTriangle, Files, X } from 'lucide-react';
import { useImportActivityStore } from '../store/importActivity';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSurface } from '../ui/glass/LiquidSurface';

export function ImportActivityPill() {
  const activity = useImportActivityStore((state) => state.activity);
  const warning = useImportActivityStore((state) => state.warning);
  const dismissWarning = useImportActivityStore((state) => state.dismissWarning);
  const dismissActivity = useImportActivityStore((state) => state.dismissActivity);

  if (!activity && !warning) return null;

  const percent = activity?.kind === 'progress'
    ? typeof activity.percent === 'number'
      ? Math.max(0, Math.min(100, Math.round(activity.percent)))
      : typeof activity.current === 'number' && typeof activity.total === 'number' && activity.total > 0
        ? Math.max(0, Math.min(100, Math.round((100 * activity.current) / activity.total)))
        : undefined
    : undefined;

  return <div className="ink-workspace-activity">
    {warning && <LiquidSurface tier="control" bucket="lg-refract-pill-lg" className="ink-import-warning-pill">
      <AlertTriangle size={14} strokeWidth={1.75} className="ink-import-warning-icon" aria-hidden="true" />
      <span role="alert" title={warning.details}>{warning.message}</span>
      <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="关闭警告" onClick={dismissWarning}>
        <X size={14} strokeWidth={1.5} aria-hidden="true" />
      </LiquidPillButton>
    </LiquidSurface>}
    {activity && <LiquidSurface tier="control" bucket="lg-refract-pill-lg"
      className={`ink-folder-import-pill${activity.kind === 'progress' && activity.icon === 'pptx' ? ' ink-pptx-shelf-pill' : ''}`}>
      {activity.kind === 'progress' && <>
        {activity.icon === 'pptx'
          ? <Files size={15} strokeWidth={1.5} aria-hidden="true" />
          : <span className="ink-loading-dot is-pulsing" aria-hidden="true" />}
        <span role="status">
          {activity.stage ? `${activity.label} · ${activity.stage}` : activity.label}
        </span>
        {percent !== undefined ? <>
          <progress aria-label="导入进度" value={percent} max={100} />
          <span className="ink-activity-percent" aria-hidden="true">{percent}%</span>
        </> : <span className="ink-activity-progress-track" aria-hidden="true">
          <span className="ink-launch-progress-fill" />
        </span>}
      </>}
      {activity.kind === 'done' && <>
        <span role="status" title={activity.details}>{activity.message}</span>
        <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="关闭导入结果" onClick={dismissActivity}>
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </LiquidPillButton>
      </>}
      {activity.kind === 'error' && <>
        <AlertTriangle size={14} strokeWidth={1.75} className="ink-import-warning-icon" aria-hidden="true" />
        <span role="alert" title={activity.details}>{activity.message}</span>
        <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="关闭导入结果" onClick={dismissActivity}>
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </LiquidPillButton>
      </>}
    </LiquidSurface>}
  </div>;
}
