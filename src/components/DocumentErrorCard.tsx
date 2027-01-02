import { BookOpen, FileUp, Lock, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { useI18n } from '../i18n';
import './documentErrorCard.css';

export interface DocumentErrorCardProps {
  title: string;
  message: string;
  icon?: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  onRelink?: () => void;
  relinkLabel?: string;
  relinkHint?: string;
  relinking?: boolean;
  passwordPrompt?: {
    resetKey?: string;
    error?: string;
    onSubmit: (password: string) => void;
  };
}

export function DocumentErrorCard({
  title,
  message,
  icon,
  onRetry,
  retryLabel,
  onRelink,
  relinkLabel,
  relinkHint,
  relinking = false,
  passwordPrompt,
}: DocumentErrorCardProps) {
  const { t } = useI18n();
  const [password, setPassword] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const resetKey = passwordPrompt?.resetKey;
  const lastResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (lastResetKeyRef.current !== resetKey) {
      lastResetKeyRef.current = resetKey;
      setPassword('');
    }
    return () => {
      setPassword('');
    };
  }, [resetKey]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!passwordPrompt) return;
    if (!password) {
      inputRef.current?.focus();
      return;
    }
    const submitted = password;
    setPassword('');
    passwordPrompt.onSubmit(submitted);
  };

  const hasSecondaryActions = Boolean(onRetry || onRelink);
  const badgeIcon = icon ?? (passwordPrompt
    ? <Lock size={23} strokeWidth={1.5} aria-hidden="true" />
    : <BookOpen size={23} strokeWidth={1.5} aria-hidden="true" />);

  return (
    <div className="document-error-card" role="alert">
      <div className="document-error-badge-wrap">
        <LiquidSurface tier="control" className="document-error-badge">
          {badgeIcon}
        </LiquidSurface>
      </div>
      <div className="document-error-header">
        <h1 className="document-error-title">{title}</h1>
        <p className="document-error-message">{message}</p>
      </div>
      {passwordPrompt && (
        <>
          <form className="document-error-password-form" onSubmit={handleSubmit}>
            <input
              ref={inputRef}
              type="password"
              className="document-error-password-input"
              placeholder={t('reader.recovery.passwordPlaceholder')}
              aria-label={t('reader.recovery.passwordPlaceholder')}
              autoComplete="off"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
            <button type="submit" className="document-error-btn document-error-btn-primary">
              {t('reader.recovery.unlockPdf')}
            </button>
          </form>
          {passwordPrompt.error && (
            <p className="document-error-password-error">{passwordPrompt.error}</p>
          )}
        </>
      )}
      {passwordPrompt && hasSecondaryActions && <div className="document-error-divider" />}
      {hasSecondaryActions && (
        <div className="document-error-actions">
          {onRetry && (
            <button type="button" className="document-error-btn" onClick={onRetry}>
              <RefreshCw size={15} strokeWidth={1.6} aria-hidden="true" />
              <span>{retryLabel ?? t('reader.recovery.retry')}</span>
            </button>
          )}
          {onRelink && (
            <button
              type="button"
              className="document-error-btn"
              disabled={relinking}
              onClick={onRelink}
            >
              <FileUp size={15} strokeWidth={1.6} aria-hidden="true" />
              <span>{relinkLabel ?? t('reader.recovery.relink')}</span>
            </button>
          )}
        </div>
      )}
      {onRelink && relinkHint !== '' && (
        <p className="document-error-hint">{relinkHint ?? t('reader.recovery.relinkHint')}</p>
      )}
    </div>
  );
}
