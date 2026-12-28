import { Check, LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useCollabStore } from '../store/collabStore';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { OVERLAY_EXIT_MS, usePresenceTransition } from './usePresenceTransition';
import './shareHydrationPill.css';

export function ShareHydrationPill() {
  const hydration = useCollabStore((state) => state.hydration);
  const [visible, setVisible] = useState(false);
  const lastActiveRef = useRef(hydration);
  const active = hydration.phase !== 'idle' && hydration.phase !== 'loading';
  if (active) lastActiveRef.current = hydration;

  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    setVisible(true);
    if (hydration.phase !== 'synced') return;
    const hide = window.setTimeout(() => setVisible(false), 1600);
    return () => { window.clearTimeout(hide); };
  }, [active, hydration.phase]);

  const presence = usePresenceTransition(visible && active, { exitMs: OVERLAY_EXIT_MS });
  if (!presence.mounted) return null;

  const display = active ? hydration : lastActiveRef.current;
  const synced = display.phase === 'synced';
  const percent = Math.max(0, Math.min(100, Math.round(display.percent)));
  return <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className={`share-hydration-pill${synced ? ' is-synced' : ''}`}
    data-state={presence.state} onTransitionEnd={presence.onTransitionEnd}
    role="status" aria-live="polite" aria-label={synced ? '已同步' : `正在同步画布 · ${percent}%`}>
    <span className="share-hydration-icon" aria-hidden="true">
      {synced ? <Check size={14} strokeWidth={2} /> : <LoaderCircle size={14} strokeWidth={1.7} />}
    </span>
    <span className="share-hydration-label">{synced ? '已同步' : `正在同步画布 · ${percent}%`}</span>
    {!synced && <span className="share-hydration-track" aria-hidden="true">
      <span style={{ width: `${percent}%` }} />
    </span>}
  </LiquidSurface>;
}
