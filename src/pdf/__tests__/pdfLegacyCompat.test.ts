import { afterEach, describe, expect, it, vi } from 'vitest';
import desktopTauriConf from '../../../src-tauri/tauri.conf.json';
import androidTauriConf from '../../../src-tauri/tauri.android.conf.json';
import { resolvePdfWasmUrl, supportsPdfWasm } from '../pdfWasmSupport';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('supportsPdfWasm', () => {
  it('returns true when SIMD, Bulk Memory, and WASM instantiation all succeed', () => {
    expect(supportsPdfWasm()).toBe(true);
  });

  it('returns false when WASM SIMD validation fails', () => {
    const validate = vi.fn(() => false);
    vi.stubGlobal('WebAssembly', {
      validate,
      Module: vi.fn(),
      Instance: vi.fn(),
    });
    expect(supportsPdfWasm()).toBe(false);
    expect(validate).toHaveBeenCalledOnce();
  });

  it('returns false when WASM Bulk Memory validation fails', () => {
    const validate = vi.fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    vi.stubGlobal('WebAssembly', {
      validate,
      Module: vi.fn(),
      Instance: vi.fn(),
    });
    expect(supportsPdfWasm()).toBe(false);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('returns false when CSP blocks WebAssembly.Module compilation', () => {
    vi.stubGlobal('WebAssembly', {
      validate: vi.fn(() => true),
      Module: class {
        constructor() {
          throw new Error('Refused to compile WebAssembly module because of CSP');
        }
      },
      Instance: class {},
    });
    expect(supportsPdfWasm()).toBe(false);
  });
});

describe('loadPdf legacy compatibility', () => {
  it('disables useWasm when WASM probe fails, sets wasmUrl, and injects classic worker ports', async () => {
    const getDocument = vi.fn(() => ({ promise: Promise.resolve({}), destroy: vi.fn() }));
    const GlobalWorkerOptions: { workerPort?: Worker | null; rendererPorts?: Worker[]; workerSrc?: string; rendererSrc?: string } = {
      workerPort: null,
      rendererPorts: [],
    };
    const workerCalls: Array<{ url: unknown; options: unknown }> = [];
    vi.stubGlobal('Worker', class {
      constructor(url: unknown, options?: unknown) {
        workerCalls.push({ url, options });
      }
      terminate() {}
    });
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('WebAssembly', {
      validate: vi.fn(() => false),
      Module: vi.fn(),
      Instance: vi.fn(),
    });
    vi.doMock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
      getDocument,
      GlobalWorkerOptions,
      PDFDataRangeTransport: class {},
    }));
    try {
      const { loadPdf } = await import('../pdfLoader');
      loadPdf(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      expect(getDocument).toHaveBeenCalledOnce();
      const params = (getDocument.mock.calls[0] as unknown as [Record<string, unknown>])[0];
      expect(params.useWasm).toBe(false);
      expect(params.wasmUrl).toBe(resolvePdfWasmUrl());
      expect(String(params.wasmUrl).endsWith('/pdfjs-wasm/')).toBe(true);
      expect(params.enableHWA).toBe(true);
      expect(params.disableWorkerRendering).toBe(false);
      expect(GlobalWorkerOptions.workerPort).toBeTruthy();
      expect(GlobalWorkerOptions.rendererPorts).toHaveLength(1);
      expect(workerCalls).toHaveLength(2);
      for (const call of workerCalls) {
        expect(call.options).toBeUndefined();
      }
    } finally {
      vi.doUnmock('pdfjs-dist/legacy/build/pdf.mjs');
    }
  });

  it('passes disableWorkerRendering: true when OffscreenCanvas is unavailable', async () => {
    const getDocument = vi.fn(() => ({ promise: Promise.resolve({}), destroy: vi.fn() }));
    const GlobalWorkerOptions: { workerPort?: Worker | null; rendererPorts?: Worker[] } = {
      workerPort: null,
      rendererPorts: [],
    };
    vi.stubGlobal('Worker', class { terminate() {} });
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.doMock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
      getDocument,
      GlobalWorkerOptions,
      PDFDataRangeTransport: class {},
    }));
    try {
      const { loadPdf } = await import('../pdfLoader');
      loadPdf(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      const params = (getDocument.mock.calls[0] as unknown as [Record<string, unknown>])[0];
      expect(params.disableWorkerRendering).toBe(true);
      expect(GlobalWorkerOptions.workerPort).toBeTruthy();
      expect(GlobalWorkerOptions.rendererPorts).toHaveLength(0);
    } finally {
      vi.doUnmock('pdfjs-dist/legacy/build/pdf.mjs');
    }
  });
});

describe('Tauri CSP configuration', () => {
  function extractScriptSrc(csp: string): string {
    const directive = csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src '));
    return directive ?? '';
  }

  it('adds unsafe-eval only in Android Tauri CSP while keeping desktop CSP strict', () => {
    const desktopScriptSrc = extractScriptSrc(desktopTauriConf.app.security.csp);
    const androidScriptSrc = extractScriptSrc(androidTauriConf.app.security.csp);

    expect(desktopScriptSrc).toContain("'wasm-unsafe-eval'");
    expect(desktopScriptSrc).not.toContain("'unsafe-eval'");

    expect(androidScriptSrc).toContain("'wasm-unsafe-eval'");
    expect(androidScriptSrc).toContain("'unsafe-eval'");
  });
});
