/**
 * Static guardrail for Folven Canvas:
 * 1. Blocks raw `setPointerCapture` calls in production source outside `src/utils/pointerCapture.ts`.
 * 2. Verifies `index.html` declares `viewport-fit=cover` in its viewport meta tag.
 *
 * Dependency-free so it runs quickly inside `npm run lint` and CI.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const ALLOWED_HELPER = 'src/utils/pointerCapture.ts';
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts']);
const RAW_SET_POINTER_CAPTURE = /\.\s*setPointerCapture\s*(?:\?\.)?\s*\(/;

function parseRootArg(argv) {
  const index = argv.indexOf('--root');
  if (index !== -1 && argv[index + 1]) {
    return resolve(argv[index + 1]);
  }
  return process.cwd();
}

function isTestFile(relPath) {
  return (
    relPath.includes('/__tests__/') ||
    relPath.startsWith('__tests__/') ||
    /\.(?:test|spec)\.[^./]+$/.test(relPath)
  );
}

function collectSourceFiles(dir, rootDir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, rootDir, out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
      const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
      if (!isTestFile(rel)) out.push({ fullPath, rel });
    }
  }
}

function stripBlockComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

const rootDir = parseRootArg(process.argv.slice(2));
const failures = [];

const files = [];
collectSourceFiles(join(rootDir, 'src'), rootDir, files);

for (const { fullPath, rel } of files) {
  if (rel === ALLOWED_HELPER) continue;
  const content = stripBlockComments(readFileSync(fullPath, 'utf8'));
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const code = lines[i].replace(/\/\/.*$/, '');
    if (RAW_SET_POINTER_CAPTURE.test(code)) {
      failures.push(
        `Raw setPointerCapture call found in ${rel}:${i + 1} — use capturePointerSafely from ${ALLOWED_HELPER} instead.`,
      );
    }
  }
}

const indexHtmlPath = join(rootDir, 'index.html');
if (!existsSync(indexHtmlPath)) {
  failures.push('Missing index.html — cannot verify viewport-fit=cover.');
} else {
  const html = readFileSync(indexHtmlPath, 'utf8');
  const viewportMeta = html.match(/<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i);
  if (!viewportMeta) {
    failures.push('index.html is missing a <meta name="viewport"> tag.');
  } else if (!/\bviewport-fit\s*=\s*cover\b/i.test(viewportMeta[0])) {
    failures.push('index.html <meta name="viewport"> must include viewport-fit=cover.');
  }
}

if (failures.length > 0) {
  console.error('Pointer capture & viewport check failed:');
  for (const message of failures) {
    console.error(`  - ${message}`);
  }
  process.exit(1);
}

console.log(
  `Pointer capture & viewport check passed (${files.length} source files checked, viewport-fit=cover present).`,
);
