import { useEffect, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { dismissPerformanceSatinPrompt, isPerformanceSatinPromptVisible, subscribePerformanceSatinPrompt } from '../runtime/slowInteraction';
import { getOpticalTier, setOpticalTier, subscribeGlassTelemetry } from '../ui/glass/glassEngine';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSurface } from '../ui/glass/LiquidSurface';

export function PerformanceSatinPrompt() {
  const visible = useSyncExternalStore(subscribePerformanceSatinPrompt, isPerformanceSatinPromptVisible);
  return visible ? <SatinOffer /> : null;
}

function SatinOffer() {
  const { t } = useI18n();
  useEffect(() => subscribeGlassTelemetry(({ tier }) => {
    if (tier === 'satin' && isPerformanceSatinPromptVisible()) dismissPerformanceSatinPrompt();
  }), []);
  if (getOpticalTier() === 'satin') return null;
  return <div className="ink-performance-satin-prompt">
    <LiquidSurface tier="control" className="ink-folder-import-pill">
      <span role="status">{t('canvas.performanceSatinHint')}</span>
      <LiquidPillButton size="sm" variant="prominent" onClick={() => {
        dismissPerformanceSatinPrompt();
        setOpticalTier('satin');
      }}>{t('canvas.performanceSatinAction')}</LiquidPillButton>
      <LiquidPillButton size="sm" iconOnly variant="subtle" aria-label={t('canvas.palmHintClose')} onClick={dismissPerformanceSatinPrompt}>
        <X size={14} aria-hidden="true" />
      </LiquidPillButton>
    </LiquidSurface>
  </div>;
}
