// @vitest-environment jsdom
import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import bootErrorScript from '../public/boot-error.js?raw';

function runPreBootScript(): void {
  // biome-ignore lint/security/noGlobalEval: test evaluates public/boot-error.js inside jsdom
  window.eval(bootErrorScript);
}

afterEach(() => {
  cleanup();
  delete window.__INKOS_BOOT_SUCCEEDED__;
  delete window.__INKOS_SHOW_BOOT_ERROR__;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('pre-boot recovery and boot hook', () => {
  it('shows bilingual desktop recovery card before boot', () => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    );
    runPreBootScript();

    window.__INKOS_SHOW_BOOT_ERROR__?.(new Error('Chunk load failed'));

    const card = document.querySelector('#root [role="alert"]');
    const text = card?.textContent ?? '';
    expect(card).toBeTruthy();
    expect(text).toContain('素幅无法启动');
    expect(text).toContain('Folven Canvas could not start');
    expect(text).toContain('Please reload the page or update your browser');
    expect(text).not.toContain('Android System WebView');
    expect(text).toContain('Chunk load failed');
  });

  it('shows Android System WebView advice on Android WebView before boot', () => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Linux; Android 13; Pixel 7 Build/TQ3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.0.0 Mobile Safari/537.36',
    );
    runPreBootScript();

    window.__INKOS_SHOW_BOOT_ERROR__?.(new Error('SyntaxError: Unexpected token'));

    const text = document.getElementById('root')?.textContent ?? '';
    expect(text).toContain('Android System WebView');
    expect(text).toContain('SyntaxError: Unexpected token');
  });

  it('renders recovery card on pre-boot script load error and unhandledrejection', () => {
    document.body.innerHTML = '<div id="root"></div>';
    runPreBootScript();

    const script = document.createElement('script');
    script.src = '/assets/index-abc.js';
    document.body.appendChild(script);
    script.dispatchEvent(new Event('error'));

    const text = document.getElementById('root')?.textContent ?? '';
    expect(text).toContain('Failed to load');
    expect(text).toContain('/assets/index-abc.js');

    // Reset root and verify unhandledrejection path before boot
    document.getElementById('root')!.innerHTML = '';
    const rejectionEvent = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejectionEvent, 'reason', { value: new Error('Top-level async failure') });
    window.dispatchEvent(rejectionEvent);

    expect(document.getElementById('root')?.textContent).toContain('Top-level async failure');
  });

  it('suppresses the pre-boot error card after window.__INKOS_BOOT_SUCCEEDED__ is called', () => {
    document.body.innerHTML = '<div id="root"></div>';
    runPreBootScript();

    window.__INKOS_BOOT_SUCCEEDED__?.();
    window.__INKOS_SHOW_BOOT_ERROR__?.(new Error('Post-boot crash'));
    window.dispatchEvent(new ErrorEvent('error', { message: 'Post-boot window error' }));

    expect(document.getElementById('root')?.childNodes.length).toBe(0);
  });

  it('loads external /boot-error.js before /src/main.tsx with noscript fallback and no inline script/style tags', () => {
    const doc = new DOMParser().parseFromString(indexHtml, 'text/html');

    const scripts = Array.from(doc.querySelectorAll('script'));
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const script of scripts) {
      expect(script.getAttribute('src')).toBeTruthy();
      expect(script.textContent?.trim() ?? '').toBe('');
    }
    expect(doc.querySelectorAll('style').length).toBe(0);

    const bootIdx = scripts.findIndex((s) => s.getAttribute('src') === '/boot-error.js');
    const mainIdx = scripts.findIndex((s) => s.getAttribute('src') === '/src/main.tsx');
    expect(bootIdx).toBeGreaterThanOrEqual(0);
    expect(mainIdx).toBeGreaterThan(bootIdx);

    const noscript = doc.querySelector('noscript');
    expect(noscript).toBeTruthy();
    expect(noscript?.textContent).toContain('JavaScript');
  });

  it('invokes window.__INKOS_BOOT_SUCCEEDED__ right after createRoot(root).render in src/main.tsx', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const order: string[] = [];
    const renderMock = vi.fn(() => { order.push('render'); });
    const bootSucceeded = vi.fn(() => { order.push('bootSucceeded'); });
    window.__INKOS_BOOT_SUCCEEDED__ = bootSucceeded;

    vi.doMock('react-dom/client', () => ({
      createRoot: () => ({ render: renderMock }),
    }));
    vi.doMock('katex/dist/katex.min.css', () => ({}));
    vi.doMock('./index.css', () => ({}));
    vi.doMock('./App', () => ({ App: () => null }));
    vi.doMock('./ui/glass/LiquidGlassDefs', () => ({ LiquidGlassDefs: () => null }));
    vi.doMock('./ui/glass/GlassLabPage', () => ({ GlassLabPage: () => null }));
    vi.doMock('./components/ErrorBoundary', () => ({ RootErrorBoundary: ({ children }: { children: unknown }) => children }));
    vi.doMock('./lib/penClickFallback', () => ({ installPenClickFallback: vi.fn() }));
    vi.doMock('./runtime/desktopDiagnostics', () => ({ installDesktopDiagnostics: vi.fn() }));

    await import('./main');

    expect(renderMock).toHaveBeenCalledTimes(1);
    expect(bootSucceeded).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['render', 'bootSucceeded']);
  });
});
