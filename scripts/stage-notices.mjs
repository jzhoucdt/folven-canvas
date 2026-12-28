/**
 * Stage AGPL-3.0 license, third-party notices, acknowledgements, and required
 * upstream dependency license files into `dist/` and `dist/notices/`.
 *
 * Cross-platform Node 22 ESM script (Windows & Linux) with zero external shell
 * tool dependencies.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT_DIR = resolve(__dirname, '..');

/**
 * Expected upstream `pdfjs-dist/wasm/LICENSE_*` baseline files.
 * Any additional `LICENSE_*` files present in `node_modules/pdfjs-dist/wasm/`
 * are also staged automatically.
 */
export const REQUIRED_PDFJS_WASM_LICENSES = [
  'LICENSE_JBIG2',
  'LICENSE_OPENJPEG',
  'LICENSE_PDFJS_JBIG2',
  'LICENSE_PDFJS_OPENJPEG',
  'LICENSE_PDFJS_QCMS',
  'LICENSE_PDFJS_QUICKJS',
  'LICENSE_QCMS',
  'LICENSE_QUICKJS',
];

/**
 * Build the manifest of root copies (`dist/<dest>`) and staged notice copies
 * (`dist/notices/<dest>`).
 *
 * @param {string} [rootDir]
 */
export function getNoticeManifest(rootDir = DEFAULT_ROOT_DIR) {
  const rootCopies = [
    { src: 'LICENSE', dest: 'LICENSE', required: true },
    { src: 'THIRD_PARTY_NOTICES.md', dest: 'THIRD_PARTY_NOTICES.md', required: true },
  ];

  const noticeEntries = [
    { src: 'LICENSE', dest: 'LICENSE', required: true },
    { src: 'THIRD_PARTY_NOTICES.md', dest: 'THIRD_PARTY_NOTICES.md', required: true },
    { src: 'ACKNOWLEDGEMENTS.md', dest: 'ACKNOWLEDGEMENTS.md', required: true },

    // pdfjs-dist core, CMap, standard fonts, and WASM licenses
    { src: 'node_modules/pdfjs-dist/LICENSE', dest: 'pdfjs-dist/LICENSE', required: true },
    { src: 'node_modules/pdfjs-dist/cmaps/LICENSE', dest: 'pdfjs-dist/cmaps/LICENSE', required: true },
    {
      src: 'node_modules/pdfjs-dist/standard_fonts/LICENSE_FOXIT',
      dest: 'pdfjs-dist/standard_fonts/LICENSE_FOXIT',
      required: true,
    },
    {
      src: 'node_modules/pdfjs-dist/standard_fonts/LICENSE_LIBERATION',
      dest: 'pdfjs-dist/standard_fonts/LICENSE_LIBERATION',
      required: true,
    },

    // dexie
    { src: 'node_modules/dexie/NOTICE', dest: 'dexie/NOTICE', required: true },
    { src: 'node_modules/dexie/LICENSE', dest: 'dexie/LICENSE', required: false },

    // lucide-react
    { src: 'node_modules/lucide-react/LICENSE', dest: 'lucide-react/LICENSE', required: true },

    // WebView2 static loader notices (Windows MSVC links WebView2LoaderStatic.lib)
    { src: 'src-tauri/notices/webview2/LICENSE.txt', dest: 'webview2/LICENSE.txt', required: true },
    { src: 'src-tauri/notices/webview2/NOTICE.txt', dest: 'webview2/NOTICE.txt', required: true },
  ];

  // Dynamically discover all `pdfjs-dist/wasm/LICENSE_*` files while ensuring
  // every required baseline WASM license is always included in the manifest.
  const wasmDir = resolve(rootDir, 'node_modules/pdfjs-dist/wasm');
  const discoveredWasm = new Set(REQUIRED_PDFJS_WASM_LICENSES);
  if (existsSync(wasmDir)) {
    for (const entry of readdirSync(wasmDir)) {
      if (entry.startsWith('LICENSE_')) {
        discoveredWasm.add(entry);
      }
    }
  }
  for (const name of [...discoveredWasm].sort()) {
    noticeEntries.push({
      src: posix.join('node_modules/pdfjs-dist/wasm', name),
      dest: posix.join('pdfjs-dist/wasm', name),
      required: true,
    });
  }

  // @embedpdf/pdfium license files (stage when package is present in node_modules)
  const pdfiumDir = resolve(rootDir, 'node_modules/@embedpdf/pdfium');
  const pdfiumInstalled = existsSync(pdfiumDir);
  noticeEntries.push(
    {
      src: 'node_modules/@embedpdf/pdfium/LICENSE',
      dest: 'embedpdf-pdfium/LICENSE',
      required: pdfiumInstalled,
    },
    {
      src: 'node_modules/@embedpdf/pdfium/LICENSE.pdfium',
      dest: 'embedpdf-pdfium/LICENSE.pdfium',
      required: pdfiumInstalled,
    },
  );

  return { rootCopies, noticeEntries };
}

function assertNonEmptyFile(absPath, label) {
  if (!existsSync(absPath)) {
    throw new Error(`Missing required license/notice source file: ${label}`);
  }
  const st = statSync(absPath);
  if (!st.isFile() || st.size === 0) {
    throw new Error(`Required license/notice source file is empty: ${label}`);
  }
}

/**
 * Stage license and third-party notice files into `distDir` and `distDir/notices`.
 *
 * @param {{ rootDir?: string, distDir?: string, quiet?: boolean }} [options]
 */
export function stageNotices(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const distDir = resolve(options.distDir ?? resolve(rootDir, 'dist'));
  const noticesDir = resolve(distDir, 'notices');
  const quiet = Boolean(options.quiet);

  const { rootCopies, noticeEntries } = getNoticeManifest(rootDir);

  mkdirSync(distDir, { recursive: true });
  rmSync(noticesDir, { recursive: true, force: true });
  mkdirSync(noticesDir, { recursive: true });

  const stagedFiles = [];

  for (const item of rootCopies) {
    const srcAbs = resolve(rootDir, item.src);
    assertNonEmptyFile(srcAbs, item.src);
    const destAbs = resolve(distDir, item.dest);
    mkdirSync(dirname(destAbs), { recursive: true });
    copyFileSync(srcAbs, destAbs);
    stagedFiles.push(item.dest);
  }

  for (const item of noticeEntries) {
    const srcAbs = resolve(rootDir, item.src);
    if (!existsSync(srcAbs)) {
      if (item.required) {
        assertNonEmptyFile(srcAbs, item.src);
      }
      continue;
    }
    assertNonEmptyFile(srcAbs, item.src);
    const destAbs = resolve(noticesDir, item.dest);
    mkdirSync(dirname(destAbs), { recursive: true });
    copyFileSync(srcAbs, destAbs);
    stagedFiles.push(posix.join('notices', item.dest));
  }

  if (!quiet) {
    console.log(
      `Staged ${stagedFiles.length} license and notice files into ${posix.join('dist', 'notices')} and dist/.`,
    );
  }

  return { distDir, noticesDir, stagedFiles };
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  try {
    stageNotices();
  } catch (error) {
    console.error(`[stage-notices] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
