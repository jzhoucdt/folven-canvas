import { LoaderCircle } from 'lucide-react';
import { useWorkspaceOcrProgress } from '../engine/ocrProgress';
import { useInkStore } from '../store/useInkStore';
import { LiquidSurface } from '../ui/glass';
import { resolveLibraryWelcomeLocale } from './libraryWelcomeState';
import './ocrProgressPill.css';

export function OcrProgressPill() {
  const progress = useWorkspaceOcrProgress();
  const ocrDisabled = useInkStore((state) => state.workspaceSettings.ocrProvider === 'disabled');
  if (ocrDisabled || !progress.active || progress.total <= 1) return null;
  const language = (typeof document !== 'undefined' ? document.documentElement.lang : '')
    || (typeof navigator !== 'undefined' ? navigator.language : '');
  const locale = resolveLibraryWelcomeLocale(language);
  const label = locale === 'en'
    ? `Indexing notes ${progress.completed}/${progress.total}`
    : `正在识别笔迹 ${progress.completed}/${progress.total}`;
  return <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ocr-progress-pill" role="status" aria-live="polite" aria-label={label}>
    <div className="ocr-progress-pill-copy">
      <LoaderCircle className="ocr-progress-pill-icon" size={13} strokeWidth={1.7} aria-hidden="true" />
      <span className="ocr-progress-pill-label font-mono-tabular">{label}</span>
    </div>
    <div className="ocr-progress-pill-bar" aria-hidden="true">
      <div style={{ width: `${100 * progress.completed / progress.total}%` }} />
    </div>
  </LiquidSurface>;
}
