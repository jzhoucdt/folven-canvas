import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * License files bundled in `pdfjs-dist` that correspond to assets imported by
 * `src/pdf/pdfResources.ts` (see THIRD_PARTY_NOTICES.md Section 6).
 */
export const PDFJS_ASSET_LICENSE_FILES = [
  'LICENSE',
  'cmaps/LICENSE',
  'standard_fonts/LICENSE_FOXIT',
  'standard_fonts/LICENSE_LIBERATION',
  'wasm/LICENSE_JBIG2',
  'wasm/LICENSE_PDFJS_JBIG2',
  'wasm/LICENSE_OPENJPEG',
  'wasm/LICENSE_PDFJS_OPENJPEG',
  'wasm/LICENSE_QCMS',
  'wasm/LICENSE_PDFJS_QCMS',
  'wasm/LICENSE_QUICKJS',
  'wasm/LICENSE_PDFJS_QUICKJS',
];

/**
 * Vite plugin that emits `pdfjs-dist` asset license files into
 * `dist/licenses/pdfjs-dist/` during production builds.
 */
export function copyPdfjsLicensesPlugin() {
  let rootDir = process.cwd();
  return {
    name: 'folven-copy-pdfjs-licenses',
    apply: 'build',
    configResolved(config) {
      rootDir = config.root;
    },
    generateBundle() {
      const pdfjsRoot = resolve(rootDir, 'node_modules', 'pdfjs-dist');
      for (const relPath of PDFJS_ASSET_LICENSE_FILES) {
        const srcPath = resolve(pdfjsRoot, relPath);
        const source = readFileSync(srcPath, 'utf8');
        this.emitFile({
          type: 'asset',
          fileName: `licenses/pdfjs-dist/${relPath}`,
          source,
        });
      }
    },
  };
}
