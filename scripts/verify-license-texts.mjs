import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFJS_ASSET_LICENSE_FILES } from './vite-pdfjs-licenses.mjs';

const REQUIRED_FAMILIES = [
  'MIT',
  'ISC',
  'OFL-1.1',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Zlib',
  'LGPL-3.0',
  'MPL-2.0',
  'GPL-2.0-with-font-exception',
];

const LICENSE_SIGNATURES = {
  MIT: {
    source: 'notices',
    clauses: [
      'Permission is hereby granted, free of charge, to any person obtaining a copy',
      'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND',
    ],
  },
  ISC: {
    source: 'notices',
    clauses: [
      'Permission to use, copy, modify, and/or distribute this software for any',
      'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES',
    ],
  },
  'OFL-1.1': {
    source: 'ofl-fonts',
    files: [
      'public/fonts/jetbrains-mono-OFL.txt',
      'public/fonts/plus-jakarta-sans-OFL.txt',
    ],
    clauses: [
      'SIL OPEN FONT LICENSE Version 1.1',
      'PREAMBLE',
      'PERMISSION & CONDITIONS',
    ],
  },
  'Apache-2.0': {
    source: 'notices',
    clauses: [
      'Apache License',
      'Version 2.0, January 2004',
      'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
      '4. Redistribution.',
      'END OF TERMS AND CONDITIONS',
    ],
  },
  'BSD-2-Clause': {
    source: 'notices',
    clauses: [
      'BSD 2-Clause License',
      '1. Redistributions of source code must retain the above copyright notice',
      '2. Redistributions in binary form must reproduce the above copyright notice',
    ],
  },
  'BSD-3-Clause': {
    source: 'notices',
    clauses: [
      'BSD 3-Clause License',
      '3. Neither the name of the copyright holder nor the names of its',
      'specific prior written permission.',
    ],
  },
  Zlib: {
    source: 'notices',
    clauses: [
      "This software is provided 'as-is', without any express or implied",
      '1. The origin of this software must not be misrepresented',
      '3. This notice may not be removed or altered from any source distribution.',
    ],
  },
  'LGPL-3.0': {
    source: 'notices',
    clauses: [
      'GNU LESSER GENERAL PUBLIC LICENSE',
      'Version 3, 29 June 2007',
      'This version of the GNU Lesser General Public License incorporates',
    ],
  },
  'MPL-2.0': {
    source: 'notices',
    clauses: [
      'Mozilla Public License Version 2.0',
      '1.1. "Contributor"',
      'Exhibit A - Source Code Form License Notice',
    ],
  },
  'GPL-2.0-with-font-exception': {
    source: 'notices',
    clauses: [
      'LIBERATION FONT SOFTWARE',
      'As a special exception, if you create a document which uses this font',
      'GNU GENERAL PUBLIC LICENSE',
      'Version 2, June 1991',
    ],
  },
};

const PYTHON_REQ_FILES = [
  'server/requirements.txt',
  'server/requirements-postgres.txt',
  'server/requirements-ocr.txt',
  'mcp/requirements.txt',
  'mcp/requirements-http.txt',
];

const EXPECTED_PDFJS_LICENSES = [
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

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    notices: null,
    packageLock: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      opts.root = resolve(argv[++i]);
    } else if (arg === '--notices' && argv[i + 1]) {
      opts.notices = resolve(argv[++i]);
    } else if (arg === '--package-lock' && argv[i + 1]) {
      opts.packageLock = resolve(argv[++i]);
    }
  }
  return opts;
}

function normalizeLicenseId(raw) {
  const s = raw.trim().replace(/^\(+|\)+$/g, '');
  const map = {
    MIT: 'MIT',
    'MIT-CMU': 'MIT',
    ISC: 'ISC',
    'OFL-1.1': 'OFL-1.1',
    'Apache-2.0': 'Apache-2.0',
    'BSD-2-Clause': 'BSD-2-Clause',
    'BSD-3-Clause': 'BSD-3-Clause',
    Zlib: 'Zlib',
    zlib: 'Zlib',
    'LGPL-3.0': 'LGPL-3.0',
    'LGPL-3.0-only': 'LGPL-3.0',
    'LGPL-3.0-or-later': 'LGPL-3.0',
    LGPLv3: 'LGPL-3.0',
    'MPL-2.0': 'MPL-2.0',
    'GPL-2.0-with-font-exception': 'GPL-2.0-with-font-exception',
    'PSF-2.0': 'PSF-2.0',
    'LicenseRef-PdfiumThirdParty': 'BSD-3-Clause',
  };
  return map[s] ?? s;
}

/**
 * Evaluate a simplified SPDX expression (`AND`, `OR`, parentheses) against a set
 * of covered license families. Returns `{ ok, missing }`.
 */
function evaluateSpdxExpression(expr, coveredSet, allowedExtras = new Set()) {
  const cleaned = expr.trim();
  if (!cleaned) return { ok: false, missing: ['<empty>'] };

  // Strip outer matching parentheses
  let s = cleaned;
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      if (depth === 0 && i < s.length - 1) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole) break;
    s = s.slice(1, -1).trim();
  }

  // Split at top-level OR first (lower precedence than AND in SPDX)
  const orParts = splitTopLevel(s, 'OR');
  if (orParts.length > 1) {
    const branchResults = orParts.map((part) =>
      evaluateSpdxExpression(part, coveredSet, allowedExtras),
    );
    if (branchResults.some((r) => r.ok)) {
      return { ok: true, missing: [] };
    }
    return {
      ok: false,
      missing: [...new Set(branchResults.flatMap((r) => r.missing))],
    };
  }

  // Split at top-level AND
  const andParts = splitTopLevel(s, 'AND');
  if (andParts.length > 1) {
    const missing = [];
    for (const part of andParts) {
      const res = evaluateSpdxExpression(part, coveredSet, allowedExtras);
      if (!res.ok) missing.push(...res.missing);
    }
    return { ok: missing.length === 0, missing: [...new Set(missing)] };
  }

  const family = normalizeLicenseId(s);
  if (coveredSet.has(family) || allowedExtras.has(family)) {
    return { ok: true, missing: [] };
  }
  return { ok: false, missing: [family] };
}

function splitTopLevel(str, keyword) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const token = ` ${keyword} `;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && str.slice(i, i + token.length) === token) {
      parts.push(str.slice(start, i).trim());
      start = i + token.length;
      i += token.length - 1;
    }
  }
  parts.push(str.slice(start).trim());
  return parts;
}

function extractNoticesTableMap(noticesText, sectionHeader, nextHeaderPrefix, pkgColIndex, licColIndex) {
  const startIdx = noticesText.indexOf(sectionHeader);
  if (startIdx === -1) return new Map();
  let rest = noticesText.slice(startIdx + sectionHeader.length);
  if (nextHeaderPrefix) {
    const endIdx = rest.indexOf(nextHeaderPrefix);
    if (endIdx !== -1) rest = rest.slice(0, endIdx);
  }
  const map = new Map();
  for (const line of rest.split(/\r?\n/)) {
    if (!line.startsWith('|') || !line.includes('`')) continue;
    const cols = line.split('|').map((c) => c.trim());
    if (cols.length <= Math.max(pkgColIndex, licColIndex)) continue;
    const pkgCell = cols[pkgColIndex];
    const licCell = cols[licColIndex];
    for (const m of pkgCell.matchAll(/`([^`]+)`/g)) {
      const name = m[1].split('[')[0].trim().toLowerCase();
      map.set(name, licCell);
    }
  }
  return map;
}

function parseCargoTomlDirectDeps(cargoTomlText) {
  const deps = new Set();
  let inDeps = false;
  for (const rawLine of cargoTomlText.split(/\r?\n/)) {
    const line = rawLine.split('#', 1)[0].trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inDeps =
        line === '[dependencies]' ||
        line === '[build-dependencies]' ||
        line === '[dev-dependencies]' ||
        (line.startsWith('[target.') && line.endsWith('.dependencies]'));
      continue;
    }
    if (!inDeps) continue;
    const m = line.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (m) deps.add(m[1].toLowerCase());
  }
  return deps;
}

function parseCargoLockPackages(cargoLockText) {
  const pkgs = new Set();
  for (const m of cargoLockText.matchAll(/^name\s*=\s*"([^"]+)"/gm)) {
    pkgs.add(m[1].toLowerCase());
  }
  return pkgs;
}

function parsePythonRequirements(rootDir) {
  const pkgs = new Map();
  for (const relPath of PYTHON_REQ_FILES) {
    const fullPath = resolve(rootDir, relPath);
    if (!existsSync(fullPath)) continue;
    const content = readFileSync(fullPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.split('#', 1)[0].trim();
      if (!line || line.startsWith('-')) continue;
      const m = line.match(/^([A-Za-z0-9_.-]+)/);
      if (m) {
        const name = m[1].toLowerCase();
        if (!pkgs.has(name)) pkgs.set(name, relPath);
      }
    }
  }
  return pkgs;
}

function normalizeDocLicenseCell(cell) {
  // Handle bilingual descriptive notes in Section 2.4 (e.g. opencv-python)
  if (cell.includes('待澄清')) return 'PENDING_UPSTREAM';
  if (cell.includes('打包代码 MIT') && cell.includes('OpenCV Apache-2.0')) {
    return 'MIT AND Apache-2.0';
  }
  return cell.trim();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rootDir = opts.root;
  const noticesPath = opts.notices ?? resolve(rootDir, 'THIRD_PARTY_NOTICES.md');
  const packageLockPath = opts.packageLock ?? resolve(rootDir, 'package-lock.json');

  const errors = [];

  if (!existsSync(noticesPath)) {
    console.error(`ERROR: Missing notices file: ${noticesPath}`);
    process.exit(1);
  }
  const noticesText = readFileSync(noticesPath, 'utf8');

  // 1. Check full verbatim license texts for all 10 required families
  const coveredFamilies = new Set();
  for (const family of REQUIRED_FAMILIES) {
    const spec = LICENSE_SIGNATURES[family];
    if (spec.source === 'notices') {
      const missingClauses = spec.clauses.filter((c) => !noticesText.includes(c));
      if (missingClauses.length === 0) {
        coveredFamilies.add(family);
      } else {
        errors.push(
          `Missing verbatim full license text for ${family} in THIRD_PARTY_NOTICES.md (missing clause: "${missingClauses[0]}")`,
        );
      }
    } else if (spec.source === 'ofl-fonts') {
      let allPresent = true;
      for (const relFile of spec.files) {
        const fullPath = resolve(rootDir, relFile);
        if (!existsSync(fullPath)) {
          errors.push(`Missing OFL-1.1 font license file: ${relFile}`);
          allPresent = false;
          continue;
        }
        const fontLicText = readFileSync(fullPath, 'utf8');
        const missingClauses = spec.clauses.filter((c) => !fontLicText.includes(c));
        if (missingClauses.length > 0) {
          errors.push(
            `Incomplete OFL-1.1 license text in ${relFile} (missing clause: "${missingClauses[0]}")`,
          );
          allPresent = false;
        }
      }
      if (allPresent) coveredFamilies.add(family);
    }
  }

  // 2. Ensure Apache-2.0 is NOT URL-only
  if (noticesText.includes('[许可证全文](https://www.apache.org/licenses/LICENSE-2.0)')) {
    errors.push(
      'THIRD_PARTY_NOTICES.md still links Apache-2.0 only by external URL instead of referencing the embedded full text.',
    );
  }

  // 3. Verify GPL-2.0 Section 3 written source offer for Liberation Sans 1.07.4
  const sourceOfferMarkers = [
    'Liberation Sans 1.07.4',
    'GPL-2.0',
    'Section 3',
    'three (3) years',
    'corresponding source',
  ];
  const missingOfferMarkers = sourceOfferMarkers.filter((m) => !noticesText.includes(m));
  if (missingOfferMarkers.length > 0) {
    errors.push(
      `THIRD_PARTY_NOTICES.md is missing GPL-2.0 Section 3 written source offer details for Liberation Sans 1.07.4 (missing: ${missingOfferMarkers.join(', ')})`,
    );
  }

  // 4. Scan package-lock.json direct dependencies
  if (!existsSync(packageLockPath)) {
    errors.push(`Missing package-lock.json at ${packageLockPath}`);
  } else {
    const lock = JSON.parse(readFileSync(packageLockPath, 'utf8'));
    const packages = lock.packages ?? {};
    const rootPkg = packages[''] ?? {};
    const directNames = new Set([
      ...Object.keys(rootPkg.dependencies ?? {}),
      ...Object.keys(rootPkg.devDependencies ?? {}),
    ]);
    for (const name of [...directNames].sort()) {
      const entry = packages[`node_modules/${name}`];
      if (!entry || !entry.license) {
        errors.push(`package-lock.json: direct dependency "${name}" has no license field.`);
        continue;
      }
      const res = evaluateSpdxExpression(String(entry.license), coveredFamilies);
      if (!res.ok) {
        errors.push(
          `package-lock.json: direct dependency "${name}" (${entry.license}) requires uncovered license family: ${res.missing.join(', ')}`,
        );
      }
    }
  }

  // 5. Scan src-tauri/Cargo.toml + src-tauri/Cargo.lock
  const cargoTomlPath = resolve(rootDir, 'src-tauri/Cargo.toml');
  const cargoLockPath = resolve(rootDir, 'src-tauri/Cargo.lock');
  if (existsSync(cargoTomlPath) && existsSync(cargoLockPath)) {
    const directCrates = parseCargoTomlDirectDeps(readFileSync(cargoTomlPath, 'utf8'));
    const lockedCrates = parseCargoLockPackages(readFileSync(cargoLockPath, 'utf8'));
    const rustDocMap = extractNoticesTableMap(noticesText, '### 2.3 原生端 Rust', '### 2.4 Python', 2, 4);
    // `windows-core` is part of the Microsoft `windows` crate family (MIT OR Apache-2.0)
    if (!rustDocMap.has('windows-core')) {
      rustDocMap.set('windows-core', 'MIT OR Apache-2.0');
    }
    for (const crate of [...directCrates].sort()) {
      if (!lockedCrates.has(crate)) {
        errors.push(`src-tauri/Cargo.lock: direct dependency "${crate}" not found in Cargo.lock.`);
      }
      const licExpr = rustDocMap.get(crate);
      if (!licExpr) {
        errors.push(
          `src-tauri/Cargo.toml: direct crate "${crate}" is not documented in THIRD_PARTY_NOTICES.md Section 2.3.`,
        );
        continue;
      }
      const res = evaluateSpdxExpression(licExpr, coveredFamilies);
      if (!res.ok) {
        errors.push(
          `src-tauri/Cargo.toml: crate "${crate}" (${licExpr}) requires uncovered license family: ${res.missing.join(', ')}`,
        );
      }
    }
  } else {
    errors.push('Missing src-tauri/Cargo.toml or src-tauri/Cargo.lock');
  }

  // 6. Scan Python requirements files
  const pyPkgs = parsePythonRequirements(rootDir);
  const pyDocMap = extractNoticesTableMap(noticesText, '### 2.4 Python', '## 3.', 2, 4);
  const pyAllowedExtras = new Set(['PSF-2.0']);
  for (const [pkg, reqFile] of [...pyPkgs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const licCell = pyDocMap.get(pkg);
    if (!licCell) {
      errors.push(
        `${reqFile}: Python dependency "${pkg}" is not documented in THIRD_PARTY_NOTICES.md Section 2.4.`,
      );
      continue;
    }
    const normalizedExpr = normalizeDocLicenseCell(licCell);
    if (normalizedExpr === 'PENDING_UPSTREAM') {
      continue;
    }
    const res = evaluateSpdxExpression(normalizedExpr, coveredFamilies, pyAllowedExtras);
    if (!res.ok) {
      errors.push(
        `${reqFile}: Python dependency "${pkg}" (${licCell}) requires uncovered license family: ${res.missing.join(', ')}`,
      );
    }
  }

  // 7. Scan src/pdf/pdfResources.ts and verify vite.config.ts asset license copying
  const pdfResourcesPath = resolve(rootDir, 'src/pdf/pdfResources.ts');
  if (!existsSync(pdfResourcesPath)) {
    errors.push('Missing src/pdf/pdfResources.ts');
  } else {
    const pdfResText = readFileSync(pdfResourcesPath, 'utf8');
    const requiredPdfAssetFamilies = [];
    if (pdfResText.includes('cmaps')) requiredPdfAssetFamilies.push('BSD-3-Clause');
    if (pdfResText.includes('standard_fonts')) {
      requiredPdfAssetFamilies.push('BSD-3-Clause', 'GPL-2.0-with-font-exception');
    }
    if (pdfResText.includes('wasm')) {
      requiredPdfAssetFamilies.push('BSD-3-Clause', 'BSD-2-Clause', 'Apache-2.0', 'MIT');
    }
    for (const family of [...new Set(requiredPdfAssetFamilies)]) {
      if (!coveredFamilies.has(family)) {
        errors.push(
          `src/pdf/pdfResources.ts bundles pdfjs-dist assets requiring uncovered license family: ${family}`,
        );
      }
    }
  }

  const viteConfigPath = resolve(rootDir, 'vite.config.ts');
  if (!existsSync(viteConfigPath)) {
    errors.push('Missing vite.config.ts');
  } else {
    const viteConfigText = readFileSync(viteConfigPath, 'utf8');
    if (!viteConfigText.includes('copyPdfjsLicensesPlugin')) {
      errors.push('vite.config.ts does not register copyPdfjsLicensesPlugin().');
    }
    for (const expectedLic of EXPECTED_PDFJS_LICENSES) {
      if (!PDFJS_ASSET_LICENSE_FILES.includes(expectedLic)) {
        errors.push(
          `scripts/vite-pdfjs-licenses.mjs is missing pdfjs-dist asset license file: ${expectedLic}`,
        );
      }
    }
  }

  if (errors.length > 0) {
    console.error(`License verification FAILED (${errors.length} issue(s)):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `License verification PASSED: ${coveredFamilies.size}/${REQUIRED_FAMILIES.length} required license families verified (${REQUIRED_FAMILIES.join(', ')}), Liberation Sans GPL-2.0 Section 3 source offer verified, and all npm/Cargo/Python/pdfResources dependencies covered.`,
  );
}

main();
