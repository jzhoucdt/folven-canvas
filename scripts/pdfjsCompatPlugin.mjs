import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformWithOxc } from 'vite';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pdfjsWasmDir = join(repoRoot, 'node_modules', 'pdfjs-dist', 'wasm');

const PDFJS_WASM_JS_FILES = [
  'openjpeg_nowasm_fallback.js',
  'jbig2_nowasm_fallback.js',
  'quickjs-eval.js',
];

const PDFJS_WASM_BIN_FILES = [
  'openjpeg.wasm',
  'jbig2.wasm',
  'qcms_bg.wasm',
  'quickjs-eval.wasm',
];

const PDFJS_WASM_ALL_FILES = new Set([...PDFJS_WASM_JS_FILES, ...PDFJS_WASM_BIN_FILES]);

const MODULE_WORKER_RE =
  /new Worker\(getWorkerSrc\((workerSrc|rendererSrc)\),\s*\{\s*type:\s*["']module["']\s*\}\)/g;

async function readTranspiledFallbackJs(filename) {
  const source = await readFile(join(pdfjsWasmDir, filename), 'utf8');
  const transformed = await transformWithOxc(source, filename, {
    lang: 'js',
    target: 'es2020',
  });
  return transformed.code;
}

/**
 * Rewrites PDF.js internal module worker fallbacks to classic workers so
 * legacy engines never encounter `{ type: "module" }` worker calls.
 */
export function pdfjsClassicWorkerPlugin() {
  return {
    name: 'pdfjs-classic-worker-compat',
    transform(code, id) {
      const normalized = id.replace(/\\/g, '/');
      if (!normalized.includes('pdfjs-dist/legacy/build/pdf.mjs')) return null;
      if (!MODULE_WORKER_RE.test(code)) return null;
      MODULE_WORKER_RE.lastIndex = 0;
      return {
        code: code.replace(MODULE_WORKER_RE, 'new Worker(getWorkerSrc($1))'),
        map: null,
      };
    },
  };
}

/**
 * Serves and emits PDF.js WASM codecs and ES2020-transpiled JS fallback decoders
 * under `/pdfjs-wasm/` so `WasmImage.#getJsInstance` and `qcms_bg.wasm` resolve locally.
 */
export function pdfjsWasmAssetsPlugin() {
  return {
    name: 'pdfjs-wasm-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs-wasm', async (req, res, next) => {
        const cleanPath = (req.url ?? '').split('?')[0].replace(/^\/+/, '');
        if (!PDFJS_WASM_ALL_FILES.has(cleanPath)) return next();
        try {
          if (cleanPath.endsWith('.js')) {
            const code = await readTranspiledFallbackJs(cleanPath);
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.end(code);
          } else {
            const bytes = await readFile(join(pdfjsWasmDir, cleanPath));
            res.setHeader('Content-Type', 'application/wasm');
            res.end(bytes);
          }
        } catch (error) {
          next(error);
        }
      });
    },
    async generateBundle() {
      for (const filename of PDFJS_WASM_JS_FILES) {
        const code = await readTranspiledFallbackJs(filename);
        this.emitFile({
          type: 'asset',
          fileName: `pdfjs-wasm/${filename}`,
          source: code,
        });
      }
      for (const filename of PDFJS_WASM_BIN_FILES) {
        const bytes = await readFile(join(pdfjsWasmDir, filename));
        this.emitFile({
          type: 'asset',
          fileName: `pdfjs-wasm/${filename}`,
          source: bytes,
        });
      }
    },
  };
}
