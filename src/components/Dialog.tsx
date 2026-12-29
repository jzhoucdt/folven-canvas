import { X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useNativeWebPaneOverlayFreeze } from '../web/nativePaneOverlayFreeze';
import { OVERLAY_EXIT_MS, prefersReducedMotion, usePresenceTransition } from './usePresenceTransition';

/** Native modal `<dialog>` with a glass sheet or a two-material surface. */
export function Dialog({ title, onClose, className = '', children, headless = false, subtitle, twoMaterial = false }: {
  title: string; onClose: () => void; className?: string; children: ReactNode;
  /** Hide the visual header (the title stays available to assistive tech). */
  headless?: boolean;
  subtitle?: ReactNode;
  twoMaterial?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const titleId = useId();
  const [open, setOpen] = useState(true);

  const finishClose = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    const element = dialog.current;
    if (element) {
      if (typeof element.close === 'function') element.close();
      else element.removeAttribute('open');
    }
    onCloseRef.current();
  }, []);

  const presence = usePresenceTransition(open, { exitMs: OVERLAY_EXIT_MS, onExited: finishClose });
  useNativeWebPaneOverlayFreeze(presence.mounted);

  const requestClose = useCallback(() => {
    if (closedRef.current || !open) return;
    if (prefersReducedMotion()) {
      setOpen(false);
      finishClose();
      return;
    }
    setOpen(false);
  }, [open, finishClose]);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (typeof element.showModal === 'function' && typeof element.close === 'function') {
      element.showModal();
      return () => {
        if (!closedRef.current) {
          closedRef.current = true;
          element.close();
        }
      };
    }
    element.setAttribute('open', '');
    return () => {
      if (!closedRef.current) {
        closedRef.current = true;
        element.removeAttribute('open');
      }
    };
  }, []);

  return (
    <dialog ref={dialog} className={`ink-dialog ink-material-l3 ${twoMaterial ? 'ink-dialog-two-material' : 'lg-modal'} ${className}`} aria-labelledby={titleId}
      data-state={presence.state}
      onTransitionEnd={presence.onTransitionEnd}
      onCancel={(event) => { event.preventDefault(); requestClose(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) requestClose();
      }}>
      {!twoMaterial && <span className="lg-refract-backdrop" data-refract-bucket="card" aria-hidden="true" />}
      {headless ? <h2 id={titleId} className="sr-only">{title}</h2> :
        <div className="ink-dialog-head flex items-center justify-between border-b border-[var(--ink-border)] px-6 py-3.5">
          <div className="min-w-0">
            <h2 id={titleId} className="font-display m-0 text-[14.5px] font-semibold text-[var(--ink-text-primary)]">{title}</h2>
            {subtitle && <div className="mt-0.5 text-[11.5px] text-[var(--ink-text-muted)]">{subtitle}</div>}
          </div>
          <button className="ink-dialog-close-btn" type="button" aria-label="关闭" title="关闭" onClick={requestClose}>
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>}
      <div className="ink-dialog-body">{children}</div>
    </dialog>
  );
}
