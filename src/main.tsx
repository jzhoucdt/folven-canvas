import './polyfills';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { LiquidGlassDefs } from './ui/glass/LiquidGlassDefs';
import { GlassLabPage } from './ui/glass/GlassLabPage';
import { RootErrorBoundary } from './components/ErrorBoundary';
import { installPenClickFallback } from './lib/penClickFallback';
import { installDesktopDiagnostics } from './runtime/desktopDiagnostics';
import { initializeI18n } from './i18n';
import { initializeHostMemoryTier } from './runtime/hostMemoryTier';

declare global {
  interface Window {
    __INKOS_BOOT_SUCCEEDED__?: () => void;
    __INKOS_SHOW_BOOT_ERROR__?: (error: unknown) => void;
  }
}

initializeI18n();
void initializeHostMemoryTier();

const root = document.getElementById('root');

const glassLab = import.meta.env.DEV && new URLSearchParams(window.location.search).get('glass-lab') === '1';

installPenClickFallback();
if (import.meta.env.VITE_INKOS_DIAGNOSTICS === '1') installDesktopDiagnostics();

if (root) {
  createRoot(root).render(
    <>
      <LiquidGlassDefs />
      <RootErrorBoundary>
        {glassLab ? <GlassLabPage /> : <App />}
      </RootErrorBoundary>
    </>,
  );
  window.__INKOS_BOOT_SUCCEEDED__?.();
}
