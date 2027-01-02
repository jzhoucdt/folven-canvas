import { useEffect, useState } from 'react';
import { resolveDirectorStagePanes, type AutoDirectorState } from '../canvas/autoDirector';
import './collabDirector.css';

interface CollabDirectorBarProps {
  state: AutoDirectorState;
  onSelectPane: (paneId: string) => void;
  onReturnToPresenter: () => void;
  onToggleSplit: () => void;
}

function DirectorSwitchToast({ title }: { title: string }) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(false), 2800);
    return () => clearTimeout(timer);
  }, []);

  return visible && <div role="status" className="collab-director-toast" data-testid="director-switch-toast">
    主讲人切换到：{title}
  </div>;
}

export function CollabDirectorBar({ state, onSelectPane, onReturnToPresenter, onToggleSplit }: CollabDirectorBarProps) {
  const presenterPaneId = state.stagePinnedPaneId ?? state.presenterPaneId;
  const { primaryPaneId } = resolveDirectorStagePanes(state);
  const { openPanes, toast } = state;

  return <div className="collab-director-bar" data-testid="collab-director-bar">
    <div className="collab-director-panes" role="group" aria-label="主讲人的窗格">
      {openPanes.map((pane) => {
        const presenterActive = pane.paneId === presenterPaneId;
        return <button key={pane.paneId} type="button" className="collab-director-pill" title={pane.title}
          aria-pressed={pane.paneId === primaryPaneId} data-presenter-active={presenterActive || undefined}
          aria-description={presenterActive ? '主讲人正在演示' : undefined}
          onClick={() => onSelectPane(pane.paneId)}>
          {presenterActive && <span className="collab-director-live-dot" data-presenter-active="true" aria-hidden="true" />}
          <span className="collab-director-pane-title">{pane.title || pane.kind}</span>
        </button>;
      })}
    </div>
    {openPanes.length >= 2 && <button type="button" className="collab-director-pill" data-testid="director-split-toggle"
      aria-pressed={state.layoutMode === 'split-1-1'} onClick={onToggleSplit}>1+1 上下对照</button>}
    {state.manualOverridePaneId !== null && <button type="button" className="collab-director-pill collab-director-return"
      data-testid="director-return-presenter" onClick={onReturnToPresenter}>回到主讲人</button>}
    {toast && <DirectorSwitchToast key={`${toast.paneId}:${toast.timestamp}`} title={toast.title} />}
  </div>;
}
