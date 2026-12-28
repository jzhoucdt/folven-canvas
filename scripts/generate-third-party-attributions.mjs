/**
 * Build-time generator for `src/generated/thirdPartyAttributions.ts`.
 *
 * Parses `THIRD_PARTY_NOTICES.md` and verifies dependency coverage against:
 *   - `package.json` (`dependencies` and `devDependencies`)
 *   - `src-tauri/Cargo.toml` (`[dependencies]`, `[target.*.dependencies]`, `[build-dependencies]`)
 *   - Python requirements files (`server/requirements*.txt`, `mcp/requirements*.txt`)
 *
 * Excludes unbundled CSS fallback fonts (`Inter`, `Noto Sans SC`, `Caveat`) and
 * preserves multi-licensed resource notices (e.g. `pdfjs-dist`, `KaTeX`, `marked`).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

const NOTICES_PATH = resolve(ROOT_DIR, 'THIRD_PARTY_NOTICES.md');
const PACKAGE_JSON_PATH = resolve(ROOT_DIR, 'package.json');
const CARGO_TOML_PATH = resolve(ROOT_DIR, 'src-tauri/Cargo.toml');
const PYTHON_REQUIREMENTS_PATHS = [
  'server/requirements.txt',
  'server/requirements-postgres.txt',
  'server/requirements-ocr.txt',
  'mcp/requirements.txt',
  'mcp/requirements-http.txt',
];
const OUTPUT_PATH = resolve(ROOT_DIR, 'src/generated/thirdPartyAttributions.ts');

const EXCLUDED_UNBUNDLED_FONTS = ['Inter', 'Noto Sans SC', 'Caveat'];

/**
 * Friendly display names for selected packages (including names asserted by existing UI tests).
 */
const DISPLAY_NAME_OVERRIDES = {
  '@embedpdf/pdfium': '@embedpdf/pdfium / PDFium',
  '@fontsource-variable/jetbrains-mono': 'JetBrains Mono (@fontsource-variable/jetbrains-mono)',
  '@fontsource-variable/plus-jakarta-sans': 'Plus Jakarta Sans (@fontsource-variable/plus-jakarta-sans)',
  dexie: 'Dexie',
  jszip: 'JSZip',
  katex: 'KaTeX',
  mammoth: 'Mammoth',
  'pdfjs-dist': 'pdfjs-dist / PDF.js',
  react: 'React',
  tailwindcss: 'Tailwind CSS',
  vite: 'Vite',
  vitest: 'Vitest',
  fastapi: 'FastAPI',
  uvicorn: 'Uvicorn',
  mcp: 'Model Context Protocol SDK',
  onnxruntime: 'ONNX Runtime',
  pix2text: 'Pix2Text',
  rapidocr: 'RapidOCR',
  sympy: 'SymPy',
};

/**
 * Build tools from Section 2.2 included in the About/Settings attribution table.
 */
const INCLUDED_NPM_DEV_PACKAGES = ['tailwindcss', 'vite', 'vitest'];

function stripMarkdown(text) {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePythonPackageName(raw) {
  return raw
    .trim()
    .replace(/\[.*$/, '')
    .replace(/[<>=!~;].*$/, '')
    .trim()
    .toLowerCase();
}

function extractBacktickTokens(cell) {
  const tokens = [];
  for (const match of cell.matchAll(/`([^`]+)`/g)) {
    tokens.push(match[1].trim());
  }
  return tokens;
}

function extractSection(markdown, headingPrefix) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const startIdx = lines.findIndex((line) => line.startsWith(headingPrefix));
  if (startIdx === -1) {
    throw new Error(`Could not find section "${headingPrefix}" in THIRD_PARTY_NOTICES.md`);
  }
  const headingLevel = headingPrefix.match(/^#+/)?.[0].length ?? 2;
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const match = lines[i].match(/^(#+)\s+/);
    if (match && match[1].length <= headingLevel) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx + 1, endIdx).join('\n');
}

function parseMarkdownTable(sectionText) {
  const rows = [];
  const lines = sectionText.replace(/\r\n/g, '\n').split('\n');
  let headers = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) {
      if (headers && rows.length > 0) break;
      continue;
    }
    const cells = line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());

    if (!headers) {
      headers = cells;
      continue;
    }
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) {
      continue;
    }
    rows.push(cells);
  }
  return rows;
}

function parseNpmSection(sectionText, ecosystem) {
  const rows = parseMarkdownTable(sectionText);
  const byPackage = new Map();
  const orderedPackages = [];

  for (const cells of rows) {
    if (cells.length < 4) continue;
    const [pkgCell, , licenseCell, authorCell] = cells;
    const packages = extractBacktickTokens(pkgCell);
    const license = stripMarkdown(licenseCell);
    const author = stripMarkdown(authorCell);
    for (const pkg of packages) {
      byPackage.set(pkg, { pkg, ecosystem, license, author });
      orderedPackages.push(pkg);
    }
  }
  return { byPackage, orderedPackages };
}

function parseRustSection(sectionText) {
  const rows = parseMarkdownTable(sectionText);
  const byCrate = new Map();
  const orderedCrates = [];

  for (const cells of rows) {
    if (cells.length < 5) continue;
    const [scopeCell, crateCell, , licenseCell, authorCell] = cells;
    const crates = extractBacktickTokens(crateCell);
    const license = stripMarkdown(licenseCell);
    const rawAuthor = stripMarkdown(authorCell);
    const splitAuthors = rawAuthor.split('；').map((part) => part.trim()).filter(Boolean);

    crates.forEach((crate, index) => {
      const author = crates.length > 1 && splitAuthors.length === crates.length
        ? splitAuthors[index]
        : rawAuthor;
      byCrate.set(crate, {
        pkg: crate,
        scope: stripMarkdown(scopeCell),
        ecosystem: 'rust',
        license,
        author,
      });
      orderedCrates.push(crate);
    });
  }
  return { byCrate, orderedCrates };
}

function parsePythonSection(sectionText) {
  const rows = parseMarkdownTable(sectionText);
  const byPackage = new Map();
  const orderedPackages = [];

  for (const cells of rows) {
    if (cells.length < 5) continue;
    const [, pkgCell, , licenseCell, authorCell] = cells;
    const tokens = extractBacktickTokens(pkgCell);
    const uniqueNormalized = [];
    for (const token of tokens) {
      const norm = normalizePythonPackageName(token);
      if (norm && !uniqueNormalized.includes(norm)) {
        uniqueNormalized.push(norm);
      }
    }
    const license = stripMarkdown(licenseCell);
    const rawAuthor = stripMarkdown(authorCell);
    const splitAuthors = rawAuthor.includes('；')
      ? []
      : rawAuthor.split('、').map((part) => part.trim()).filter(Boolean);

    uniqueNormalized.forEach((pkg, index) => {
      const author = uniqueNormalized.length > 1 && splitAuthors.length === uniqueNormalized.length
        ? splitAuthors[index]
        : rawAuthor;
      byPackage.set(pkg, { pkg, ecosystem: 'python', license, author });
      orderedPackages.push(pkg);
    });
  }
  return { byPackage, orderedPackages };
}

function parseCargoDependencies(cargoTomlText) {
  const runtime = new Set();
  const build = new Set();
  let currentSection = null;

  for (const rawLine of cargoTomlText.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const header = sectionMatch[1].trim();
      if (header === 'dependencies' || /^target\..*\.dependencies$/.test(header)) {
        currentSection = 'runtime';
      } else if (header === 'build-dependencies' || /^target\..*\.build-dependencies$/.test(header)) {
        currentSection = 'build';
      } else {
        currentSection = null;
      }
      continue;
    }
    if (!currentSection) continue;
    const depMatch = line.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (!depMatch) continue;
    const crate = depMatch[1];
    if (currentSection === 'runtime') runtime.add(crate);
    if (currentSection === 'build') build.add(crate);
  }
  return { runtime, build };
}

function parsePythonRequirements(relPaths) {
  const packages = new Set();
  for (const relPath of relPaths) {
    const text = readFileSync(resolve(ROOT_DIR, relPath), 'utf8');
    for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line || line.startsWith('-')) continue;
      const normalized = normalizePythonPackageName(line);
      if (normalized) packages.add(normalized);
    }
  }
  return packages;
}

function enrichFromNotices(entry, section5Text, section6Text) {
  const { pkg } = entry;
  let { author, license } = entry;

  if (pkg === 'pdfjs-dist') {
    const resourceRows = parseMarkdownTable(section6Text);
    const hasBsd3 = resourceRows.some((row) => row.join(' ').includes('BSD-3-Clause') || row.join(' ').includes('BSD 三条款'));
    const hasBsd2 = resourceRows.some((row) => row.join(' ').includes('BSD-2-Clause'));
    const hasGpl2 = resourceRows.some((row) => row.join(' ').includes('GPL v2'));
    const hasMit = resourceRows.some((row) => row.join(' ').includes('MIT'));
    const extraLicenses = [];
    if (hasBsd3) extraLicenses.push('BSD-3-Clause');
    if (hasBsd2) extraLicenses.push('BSD-2-Clause');
    if (hasMit) extraLicenses.push('MIT');
    if (hasGpl2) extraLicenses.push('GPL-2.0 with font exception');

    author = `${author.replace(/（[^）]*）$/, '').trim()}; Adobe Systems Incorporated; PDFium Authors; Red Hat, Inc. (bundled resources)`;
    if (extraLicenses.length > 0) {
      license = `${license} (bundled resources: ${extraLicenses.join(', ')})`;
    }
  } else if (pkg === 'katex') {
    if (section6Text.includes('SIL OFL 1.1') && section6Text.includes('Design Science')) {
      author = `${author}; 2009-2010 Design Science, Inc. (KaTeX fonts)`;
      license = `${license} (engine); OFL-1.1 (KaTeX fonts)`;
    }
  } else if (pkg === 'marked') {
    if (section6Text.includes('John Gruber') && section6Text.includes('BSD')) {
      author = `${author.replace(/；/g, '; ')}; 2004, John Gruber`;
      license = `${license}; BSD-3-Clause (Markdown notice)`;
    }
  } else if (pkg === 'lucide-react') {
    if (section5Text.includes('Cole Bemis')) {
      author = '2026 Lucide Icons and Contributors; 2013-present Cole Bemis (Feather)';
      license = 'ISC; MIT (Feather icons)';
    }
  } else if (pkg === 'pako') {
    if (section6Text.includes('Jean-loup Gailly')) {
      author = '2014-2017 Vitaly Puzrin and Andrei Tuputcyn; 1995-2013 Jean-loup Gailly and Mark Adler';
    }
  } else if (pkg === '@embedpdf/pdfium') {
    author = '2024 CloudPDF, Ji Chang; 2014 PDFium Authors';
    license = 'MIT (wrapper); BSD-3-Clause, Apache-2.0 (PDFium)';
  } else if (pkg === 'dexie') {
    author = author.replace(/（见第 4 节）$/, '').trim();
  }

  return { ...entry, author, license };
}

function parseRelatedComponents(section7Text) {
  const rows = parseMarkdownTable(section7Text);
  const records = [];

  for (const cells of rows) {
    if (cells.length < 2) continue;
    const component = stripMarkdown(cells[0]);
    const detail = stripMarkdown(cells[1]);

    if (component === 'PostgreSQL / SQLite') {
      records.push({
        name: 'PostgreSQL',
        packages: ['postgresql'],
        ecosystem: 'related',
        author: 'PostgreSQL Global Development Group',
        license: 'PostgreSQL License',
      });
      records.push({
        name: 'SQLite',
        packages: ['sqlite'],
        ecosystem: 'related',
        author: 'SQLite Authors',
        license: 'Public Domain',
      });
    } else if (component === 'mpmath') {
      const authorMatch = detail.match(/^([^（(]+)/);
      const licenseMatch = detail.match(/[（(]([^）)]+)[）)]/);
      records.push({
        name: 'mpmath',
        packages: ['mpmath'],
        ecosystem: 'related',
        author: authorMatch ? authorMatch[1].trim() : '2005-2021 Fredrik Johansson and mpmath contributors',
        license: licenseMatch ? licenseMatch[1].trim() : 'BSD-3-Clause',
      });
    }
  }

  return records;
}

export function buildThirdPartyAttributions() {
  const noticesText = readFileSync(NOTICES_PATH, 'utf8');
  const pkgJson = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  const cargoTomlText = readFileSync(CARGO_TOML_PATH, 'utf8');

  const section21 = extractSection(noticesText, '### 2.1 ');
  const section22 = extractSection(noticesText, '### 2.2 ');
  const section23 = extractSection(noticesText, '### 2.3 ');
  const section24 = extractSection(noticesText, '### 2.4 ');
  const section5 = extractSection(noticesText, '## 5. ');
  const section6 = extractSection(noticesText, '## 6. ');
  const section7 = extractSection(noticesText, '## 7. ');

  const npmRuntime = parseNpmSection(section21, 'npm-runtime');
  const npmDev = parseNpmSection(section22, 'npm-dev');
  const rust = parseRustSection(section23);
  const python = parsePythonSection(section24);

  // Verify package.json dependencies & devDependencies against THIRD_PARTY_NOTICES.md
  const missingNpmRuntime = Object.keys(pkgJson.dependencies ?? {}).filter((pkg) => !npmRuntime.byPackage.has(pkg));
  const missingNpmDev = Object.keys(pkgJson.devDependencies ?? {}).filter((pkg) => !npmDev.byPackage.has(pkg));

  // Verify src-tauri/Cargo.toml dependencies against THIRD_PARTY_NOTICES.md
  const cargoDeps = parseCargoDependencies(cargoTomlText);
  const missingRustRuntime = [...cargoDeps.runtime].filter((crate) => !rust.byCrate.has(crate));
  const missingRustBuild = [...cargoDeps.build].filter((crate) => !rust.byCrate.has(crate));

  // Verify Python requirements*.txt against THIRD_PARTY_NOTICES.md
  const pythonManifestDeps = parsePythonRequirements(PYTHON_REQUIREMENTS_PATHS);
  const missingPython = [...pythonManifestDeps].filter((pkg) => !python.byPackage.has(pkg));

  const errors = [];
  if (missingNpmRuntime.length > 0) {
    errors.push(`Missing runtime npm dependencies in THIRD_PARTY_NOTICES.md (§2.1): ${missingNpmRuntime.join(', ')}`);
  }
  if (missingNpmDev.length > 0) {
    errors.push(`Missing dev npm dependencies in THIRD_PARTY_NOTICES.md (§2.2): ${missingNpmDev.join(', ')}`);
  }
  if (missingRustRuntime.length > 0) {
    errors.push(`Missing runtime Rust crates in THIRD_PARTY_NOTICES.md (§2.3): ${missingRustRuntime.join(', ')}`);
  }
  if (missingRustBuild.length > 0) {
    errors.push(`Missing build Rust crates in THIRD_PARTY_NOTICES.md (§2.3): ${missingRustBuild.join(', ')}`);
  }
  if (missingPython.length > 0) {
    errors.push(`Missing Python dependencies in THIRD_PARTY_NOTICES.md (§2.4): ${missingPython.join(', ')}`);
  }

  if (errors.length > 0) {
    throw new Error(`Third-party attribution verification failed:\n- ${errors.join('\n- ')}`);
  }

  const records = [];

  // 1. All runtime npm packages (Section 2.1)
  for (const pkg of npmRuntime.orderedPackages) {
    if (!(pkg in (pkgJson.dependencies ?? {}))) continue;
    const raw = npmRuntime.byPackage.get(pkg);
    const enriched = enrichFromNotices(raw, section5, section6);
    records.push({
      name: DISPLAY_NAME_OVERRIDES[pkg] ?? pkg,
      packages: [pkg],
      ecosystem: 'npm-runtime',
      author: enriched.author,
      license: enriched.license,
    });
  }

  // 2. Selected frontend build/test tools (Section 2.2: Tailwind CSS, Vite, Vitest)
  for (const pkg of INCLUDED_NPM_DEV_PACKAGES) {
    const raw = npmDev.byPackage.get(pkg);
    if (!raw) continue;
    records.push({
      name: DISPLAY_NAME_OVERRIDES[pkg] ?? pkg,
      packages: [pkg],
      ecosystem: 'npm-dev',
      author: raw.author,
      license: raw.license,
    });
  }

  // 3. All runtime Rust crates (Section 2.3, excluding build-only crates)
  for (const crate of rust.orderedCrates) {
    if (!cargoDeps.runtime.has(crate)) continue;
    const raw = rust.byCrate.get(crate);
    records.push({
      name: DISPLAY_NAME_OVERRIDES[crate] ?? crate,
      packages: [crate],
      ecosystem: 'rust',
      author: raw.author,
      license: raw.license,
    });
  }

  // 4. All declared Python dependencies (Section 2.4)
  for (const pkg of python.orderedPackages) {
    if (!pythonManifestDeps.has(pkg)) continue;
    const raw = python.byPackage.get(pkg);
    records.push({
      name: DISPLAY_NAME_OVERRIDES[pkg] ?? pkg,
      packages: [pkg],
      ecosystem: 'python',
      author: raw.author,
      license: raw.license,
    });
  }

  // 5. Related platform components (Section 7: PostgreSQL, SQLite, mpmath)
  records.push(...parseRelatedComponents(section7));

  // Sanity checks: no excluded unbundled CSS fallback fonts, no duplicate names
  const seenNames = new Set();
  for (const record of records) {
    if (EXCLUDED_UNBUNDLED_FONTS.includes(record.name)) {
      throw new Error(`Unbundled CSS fallback font "${record.name}" must not be included in attributions.`);
    }
    if (seenNames.has(record.name)) {
      throw new Error(`Duplicate attribution entry name detected: "${record.name}"`);
    }
    seenNames.add(record.name);
  }

  return records;
}

export function renderGeneratedModule(records) {
  const serializedRecords = JSON.stringify(records, null, 2);
  return [
    '// This file is auto-generated by scripts/generate-third-party-attributions.mjs.',
    '// Source of truth: THIRD_PARTY_NOTICES.md, package.json, src-tauri/Cargo.toml, and Python requirements*.txt.',
    '// Do not edit manually; run `npm run generate:attributions` to regenerate.',
    '',
    'export type ThirdPartyAttribution = readonly [name: string, author: string, license: string];',
    '',
    "export type AttributionEcosystem = 'npm-runtime' | 'npm-dev' | 'rust' | 'python' | 'related';",
    '',
    'export interface ThirdPartyAttributionRecord {',
    '  readonly name: string;',
    '  readonly packages: readonly string[];',
    '  readonly ecosystem: AttributionEcosystem;',
    '  readonly author: string;',
    '  readonly license: string;',
    '}',
    '',
    `export const THIRD_PARTY_ATTRIBUTION_RECORDS: readonly ThirdPartyAttributionRecord[] = ${serializedRecords};`,
    '',
    'export const THIRD_PARTY_ATTRIBUTIONS: readonly ThirdPartyAttribution[] = THIRD_PARTY_ATTRIBUTION_RECORDS.map(',
    '  (record): ThirdPartyAttribution => [record.name, record.author, record.license],',
    ');',
    '',
  ].join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const records = buildThirdPartyAttributions();
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  writeFileSync(OUTPUT_PATH, renderGeneratedModule(records), 'utf8');
  console.log(`Generated ${records.length} third-party attribution entries in src/generated/thirdPartyAttributions.ts.`);
}
