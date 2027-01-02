import { CloudUpload } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { createExitSyncGuard, type ExitPrompt, type ExitSyncGuardDependencies } from '../sync/exitSyncGuard';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { Dialog } from './Dialog';
import './exitSyncGuardModal.css';

export function ExitSyncGuardModal({ online, ...props }: ExitSyncGuardDependencies & { online: boolean }) {
  const { t } = useI18n();
  const [prompt, setPrompt] = useState<ExitPrompt | null>(null);
  const guard = useRef<ReturnType<typeof createExitSyncGuard> | null>(null);
  const deps = useRef(props);
  useLayoutEffect(() => { deps.current = props; });

  // Workspace renders can replace callbacks while a desktop close is in progress.
  useEffect(() => {
    const controller = createExitSyncGuard({
      listen: (handler) => deps.current.listen(handler),
      exit: () => deps.current.exit(),
      readState: () => deps.current.readState(),
      flush: () => deps.current.flush(),
      push: () => deps.current.push(),
      persistPending: (dirty) => deps.current.persistPending(dirty),
    }, setPrompt);
    guard.current = controller;
    return () => {
      controller.dispose();
      guard.current = null;
    };
  }, []);

  if (!prompt) return null;
  const { dirty, phase, progress, secondsLeft, error } = prompt;
  const waiting = phase === 'waiting';
  const details = [
    !online && t('sync.exit.offline'),
    dirty.pendingSyncOps > 0 && t('sync.exit.pendingOps', { count: dirty.pendingSyncOps }),
    dirty.hasActiveUploads && t('sync.exit.uploading'),
    dirty.dirtyLocalPersistence && t('sync.exit.pendingSave'),
  ].filter(Boolean).join(' · ');
  const title = t(waiting ? 'sync.exit.waitTitle' : phase === 'saving' ? 'sync.exit.savingTitle' : 'sync.exit.title');
  const cancel = () => guard.current?.cancel();
  return (
    <Dialog headless title={title} className="ink-compact-dialog ink-exit-guard" onClose={cancel}>
      <div className="ink-exit-heading">
        <CloudUpload aria-hidden="true" size={22} strokeWidth={1.75} />
        <strong aria-hidden="true">{title}</strong>
      </div>
      {error ? <p role="alert">{error}</p> : <p role="status">{details || t('sync.exit.syncing')}</p>}
      {waiting && (
        <div className="ink-exit-progress">
          <progress aria-label={t('sync.exit.progress')} value={progress} max={100} />
          <small>{t('sync.exit.timeout', { seconds: secondsLeft })}</small>
        </div>
      )}
      <div className="ink-exit-actions">
        <LiquidPillButton size="lg" variant={online ? 'prominent' : undefined} disabled={phase !== 'choose'} onClick={() => void guard.current?.wait()}>
          {t(online ? 'sync.exit.waitRecommended' : 'sync.exit.wait')}
        </LiquidPillButton>
        <LiquidPillButton size="lg" variant={online ? undefined : 'prominent'} disabled={phase === 'saving'} onClick={() => void guard.current?.exitNow()}>
          {t(online ? 'sync.exit.now' : 'sync.exit.nowRecommended')}
        </LiquidPillButton>
        <LiquidPillButton variant="ghost" onClick={cancel}>{t('app.cancel')}</LiquidPillButton>
      </div>
    </Dialog>
  );
}
