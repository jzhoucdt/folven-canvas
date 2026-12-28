#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'src');
const TOKENS_FILE = path.normalize('src/styles/tokens.css');
const MIN_ADOPTION_PERCENT = 95;

const BANNED_LAYOUT_PROPS = [
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'top', 'right', 'bottom', 'left', 'inset', 'inset-inline-start', 'inset-inline-end',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'margin-inline-start', 'margin-inline-end',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'padding-inline-start', 'padding-inline-end',
  'flex-basis', 'gap', 'font-size',
];

const TOKEN_REF_RE = /var\(--(?:dur-(?:fast|med|slow)|ease-(?:spring|out|in-out|snappy|fluid|settling))\)/g;
const RAW_DURATION_RE = /(?<![\w.-])(\d*\.?\d+)(ms|s)\b/g;
const RAW_EASING_RE = /cubic-bezier\([^)]+\)|(?<![\w-])(ease-in-out|ease-out|ease-in|ease)(?![\w-])/g;
const MOTION_DECL_RE = /\b(transition|transition-property|transition-duration|transition-timing-function|animation|animation-duration|animation-timing-function)\s*:\s*([^;{}]+)/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (!/\.test\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function lineNumberAt(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

function isAllowlistedMotionDecl(relPath, declValue) {
  // Locked by src/components/__tests__/orbitalDragAndDodge.test.tsx
  if (relPath === path.normalize('src/components/radialWheel.css') && declValue.includes('left 240ms var(--orb-spring)')) {
    return true;
  }
  // Synchronized with 1800ms JS timer and locked by src/canvas/__tests__/collabOverlay.test.tsx
  if (relPath === path.normalize('src/canvas/collabOverlay.css') && declValue.includes('collab-laser-fade 1800ms')) {
    return true;
  }
  return false;
}

const files = walk(SRC_DIR).sort();
const violations = [];
let tokenRefs = 0;
let rawLiterals = 0;

for (const absPath of files) {
  const relPath = path.normalize(path.relative(ROOT, absPath));
  const ext = path.extname(absPath);

  if (ext === '.ts' || ext === '.tsx') {
    const source = fs.readFileSync(absPath, 'utf8');
    const lines = source.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/\btransition-all\b/.test(line)) {
        violations.push(`${relPath}:${idx + 1}: banned Tailwind class "transition-all" (use explicit composited/paint properties)`);
      }
    });
    continue;
  }

  if (ext !== '.css') continue;

  const source = fs.readFileSync(absPath, 'utf8');
  const cleanSource = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\r\n]/g, ' '));

  if (relPath === TOKENS_FILE) continue;

  const tokenMatches = cleanSource.match(TOKEN_REF_RE);
  if (tokenMatches) tokenRefs += tokenMatches.length;

  MOTION_DECL_RE.lastIndex = 0;
  let match = MOTION_DECL_RE.exec(cleanSource);
  while (match !== null) {
    const prop = match[1];
    const value = match[2];
    const line = lineNumberAt(cleanSource, match.index);

    if (isAllowlistedMotionDecl(relPath, value)) {
      match = MOTION_DECL_RE.exec(cleanSource);
      continue;
    }

    if ((prop === 'transition' || prop === 'transition-property') && /(?:^|[,\s])all(?=[,\s]|$)/.test(value)) {
      violations.push(`${relPath}:${line}: banned "${prop}: all" (specify explicit composited or paint-only properties)`);
    }

    if (prop === 'transition' || prop === 'transition-property') {
      for (const banned of BANNED_LAYOUT_PROPS) {
        if (new RegExp(`(?:^|[,\\s])${banned}(?=[,\\s]|$)`).test(value)) {
          violations.push(`${relPath}:${line}: banned layout transition property "${banned}"`);
        }
      }
    }

    if (value.trim() !== 'none' && !value.includes('0.01ms')) {
      RAW_DURATION_RE.lastIndex = 0;
      let durMatch = RAW_DURATION_RE.exec(value);
      while (durMatch !== null) {
        const ms = Number.parseFloat(durMatch[1]) * (durMatch[2] === 's' ? 1000 : 1);
        if (ms > 1) {
          rawLiterals++;
          violations.push(`${relPath}:${line}: raw timing duration "${durMatch[0]}" in ${prop} (use tokens.css --dur-* variables)`);
        }
        durMatch = RAW_DURATION_RE.exec(value);
      }

      RAW_EASING_RE.lastIndex = 0;
      let easeMatch = RAW_EASING_RE.exec(value);
      while (easeMatch !== null) {
        rawLiterals++;
        violations.push(`${relPath}:${line}: raw easing literal "${easeMatch[0]}" in ${prop} (use tokens.css --ease-* variables)`);
        easeMatch = RAW_EASING_RE.exec(value);
      }
    }

    match = MOTION_DECL_RE.exec(cleanSource);
  }
}

const total = tokenRefs + rawLiterals;
const adoption = total > 0 ? (tokenRefs / total) * 100 : 100;

if (adoption < MIN_ADOPTION_PERCENT) {
  violations.push(`Motion token adoption ${adoption.toFixed(1)}% is below required ${MIN_ADOPTION_PERCENT}% (${tokenRefs} token refs vs ${rawLiterals} raw literals)`);
}

if (violations.length > 0) {
  console.error(`motion-lint failed with ${violations.length} issue(s):`);
  for (const item of violations) console.error(`  - ${item}`);
  process.exit(1);
}

console.log(`motion-lint passed: 0 violations, ${adoption.toFixed(1)}% motion token adoption (${tokenRefs} token refs, ${rawLiterals} raw literals).`);
