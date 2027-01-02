#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceExtensions = new Set(['.css', '.js', '.jsx', '.mjs', '.ts', '.tsx', '.mts']);
const sourceRoot = fileURLToPath(new URL('../src', import.meta.url));
const comments = /\/\*[\s\S]*?\*\/|^[\t ]*\/\/[^\r\n]*/gm;
const allowReason = /focus-guard-allow:\s*\S+/i;
const outlineRemoval = /(?<![\w-])(?:outline(?:-width)?\s*:\s*(?:none|0(?:\.0+)?(?:[a-z]+|%)?)(?=\s|[;}]|$)|outline-(?:none|hidden)(?![\w-]))/gi;

// Require an explicit reason next to an outline removal, such as using a custom SVG focus stroke.
export function checkFocusRingsInText(content, file) {
  const allowedLines = new Set();
  const source = content.replace(comments, (comment, offset) => {
    if (allowReason.test(comment)) {
      const lastLine = content.slice(0, offset + comment.length).split('\n').length;
      allowedLines.add(lastLine);
      allowedLines.add(lastLine + 1);
    }
    return comment.replace(/[^\r\n]/g, ' ');
  });

  const violations = [];
  const lines = content.split(/\r?\n/);
  for (const match of source.matchAll(outlineRemoval)) {
    const line = source.slice(0, match.index).split('\n').length;
    if (!allowedLines.has(line)) {
      violations.push({ file, line, text: lines[line - 1].trim() });
    }
  }
  return violations;
}

export function scanDirectory(target = sourceRoot, root = target) {
  if (statSync(target).isFile()) {
    return checkFocusRingsInText(readFileSync(target, 'utf8'), relative(root, target) || target);
  }

  const violations = [];
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const path = join(target, entry.name);
    if (entry.isDirectory()) {
      if (['__tests__', 'node_modules', 'dist'].includes(entry.name)) continue;
      violations.push(...scanDirectory(path, root));
    } else if (entry.isFile() && sourceExtensions.has(extname(entry.name)) && !/\.(?:test|spec)\.[^.]+$/.test(entry.name)) {
      violations.push(...checkFocusRingsInText(readFileSync(path, 'utf8'), relative(root, path)));
    }
  }
  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const options = process.argv.slice(2);
  const targets = options.length > 0 ? options.map((path) => resolve(path)) : [sourceRoot];
  const violations = targets.flatMap((target) => scanDirectory(target, root));

  if (violations.length > 0) {
    for (const { file, line, text } of violations) console.error(`${file}:${line} ${text}`);
    console.error('Keep a visible focus indication and document any outline removal with a focus-guard-allow comment.');
    process.exitCode = 1;
  } else {
    console.log('Focus ring lint passed.');
  }
}
