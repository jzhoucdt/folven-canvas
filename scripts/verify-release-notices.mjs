/**
 * Automated release notice verification gate for Folven Canvas.
 *
 * Inspects:
 *  - Staged `dist/` & `dist/notices/` outputs
 *  - Windows NSIS staging inputs (`src-tauri/tauri.conf.json` + staged notices)
 *  - Android bundle config (`src-tauri/tauri.android.conf.json`) and built APK ZIP entries
 *  - Web release tarball (`folven-canvas-web.tar.gz`)
 *  - Self-host release tarball (`folven-canvas-self-host.tar.gz`)
 *  - Docker build context (`Dockerfile`, `.dockerignore`, and staged notices)
 *
 * Pure Node 22 ESM with zero external binary dependencies (works on Linux & Windows).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DEFAULT_ROOT_DIR, getNoticeManifest } from './stage-notices.mjs';

const VALID_TARGETS = new Set(['all', 'dist', 'nsis', 'android', 'web', 'self-host', 'docker']);

/**
 * Normalize archive entry paths to forward slashes without leading `./` or `/`.
 * @param {string} raw
 */
function normalizeEntryPath(raw) {
  return raw
    .replaceAll('\\', '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * Parse a `.tar.gz` buffer into a Map<normalizedPath, { size: number }>.
 * Supports POSIX USTAR `prefix` headers and GNU `L` long-name records.
 *
 * @param {Buffer} gzBuffer
 * @returns {Map<string, { size: number }>}
 */
export function parseTarGzEntries(gzBuffer) {
  const tar = gunzipSync(gzBuffer);
  const entries = new Map();
  let offset = 0;
  let pendingLongName = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end-of-archive.
    if (header.every((b) => b === 0)) {
      break;
    }

    const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeRaw = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0;
    if (Number.isNaN(size) || size < 0) {
      throw new Error(`Invalid tar entry size "${sizeRaw}" for "${nameField}"`);
    }
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const blocks = Math.ceil(size / 512);
    offset = dataStart + blocks * 512;

    if (typeFlag === 'L') {
      pendingLongName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/, '');
      continue;
    }

    let fullName = pendingLongName ?? (prefix ? `${prefix}/${nameField}` : nameField);
    pendingLongName = null;

    if (typeFlag === 'x' || typeFlag === 'g') {
      // PAX extended header — ignore metadata record.
      continue;
    }

    fullName = normalizeEntryPath(fullName);
    if (fullName && typeFlag !== '5') {
      entries.set(fullName, { size });
    }
  }

  return entries;
}

/**
 * Parse a ZIP/APK archive buffer via its Central Directory into a
 * Map<normalizedPath, { size: number }>.
 *
 * @param {Buffer} zipBuffer
 * @returns {Map<string, { size: number }>}
 */
export function parseZipEntries(zipBuffer) {
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;

  // Locate End of Central Directory record (max comment length = 65535).
  const minPos = Math.max(0, zipBuffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minPos; i--) {
    if (zipBuffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP/APK archive: End of Central Directory record not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > zipBuffer.length || zipBuffer.readUInt32LE(pos) !== CD_SIG) {
      throw new Error(`Invalid ZIP/APK Central Directory entry at offset ${pos}.`);
    }
    const uncompressedSize = zipBuffer.readUInt32LE(pos + 24);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);

    const name = normalizeEntryPath(zipBuffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'));
    if (name && !name.endsWith('/')) {
      entries.set(name, { size: uncompressedSize });
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

/**
 * Compute the list of required relative notice paths inside `notices/`.
 * @param {string} rootDir
 */
export function getRequiredNoticeRelPaths(rootDir) {
  const { noticeEntries } = getNoticeManifest(rootDir);
  return noticeEntries.filter((item) => item.required).map((item) => item.dest);
}

/**
 * Verify staged files in `dist/` and `dist/notices/`.
 */
export function verifyDist(rootDir, distDir, errors) {
  const { rootCopies } = getNoticeManifest(rootDir);
  const requiredNoticePaths = getRequiredNoticeRelPaths(rootDir);

  for (const item of rootCopies) {
    const target = resolve(distDir, item.dest);
    if (!existsSync(target) || statSync(target).size === 0) {
      errors.push(`[dist] Missing or empty staged root file: dist/${item.dest}`);
    }
  }

  for (const rel of requiredNoticePaths) {
    const target = resolve(distDir, 'notices', rel);
    if (!existsSync(target) || statSync(target).size === 0) {
      errors.push(`[dist] Missing or empty staged notice file: dist/notices/${rel}`);
    }
  }
}

function hasResourceMapping(resources, expectedSource, expectedTargetPrefix) {
  if (!resources) return false;
  if (Array.isArray(resources)) {
    return resources.includes(expectedSource);
  }
  if (typeof resources === 'object') {
    const mapped = resources[expectedSource];
    if (typeof mapped !== 'string') return false;
    return expectedTargetPrefix ? mapped.startsWith(expectedTargetPrefix) : mapped.length > 0;
  }
  return false;
}

/**
 * Verify Windows NSIS staging inputs and Tauri desktop bundle configuration.
 */
export function verifyNsis(rootDir, distDir, errors) {
  verifyDist(rootDir, distDir, errors);

  const tauriConfPath = resolve(rootDir, 'src-tauri/tauri.conf.json');
  if (!existsSync(tauriConfPath)) {
    errors.push('[nsis] Missing src-tauri/tauri.conf.json');
    return;
  }

  const conf = JSON.parse(readFileSync(tauriConfPath, 'utf8'));
  const bundle = conf.bundle ?? {};

  if (!bundle.license || typeof bundle.license !== 'string') {
    errors.push('[nsis] src-tauri/tauri.conf.json missing bundle.license');
  }
  if (!bundle.copyright || typeof bundle.copyright !== 'string') {
    errors.push('[nsis] src-tauri/tauri.conf.json missing bundle.copyright');
  }

  // Tauri v2 uses bundle.licenseFile for NSIS license screen (bundle.windows.nsis.license is v1-only).
  const licenseFile = bundle.licenseFile ?? bundle.windows?.nsis?.license;
  if (!licenseFile || typeof licenseFile !== 'string') {
    errors.push('[nsis] src-tauri/tauri.conf.json missing bundle.licenseFile for NSIS license screen');
  } else {
    const resolvedLicense = resolve(rootDir, 'src-tauri', licenseFile);
    if (!existsSync(resolvedLicense) || statSync(resolvedLicense).size === 0) {
      errors.push(`[nsis] bundle.licenseFile points to missing or empty file: ${licenseFile}`);
    }
  }

  const resources = bundle.resources;
  for (const [src, target] of [
    ['../LICENSE', 'LICENSE'],
    ['../THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
    ['../ACKNOWLEDGEMENTS.md', 'ACKNOWLEDGEMENTS.md'],
    ['../dist/notices/', 'notices/'],
  ]) {
    if (!hasResourceMapping(resources, src, target)) {
      errors.push(`[nsis] src-tauri/tauri.conf.json bundle.resources missing mapping "${src}" -> "${target}"`);
    }
  }

  // Verify WebView2 static loader notices are staged for NSIS bundling.
  for (const wv of ['webview2/LICENSE.txt', 'webview2/NOTICE.txt']) {
    const abs = resolve(distDir, 'notices', wv);
    if (!existsSync(abs) || statSync(abs).size === 0) {
      errors.push(`[nsis] Missing or empty WebView2 notice for NSIS bundle: dist/notices/${wv}`);
    }
  }
}

/**
 * Verify Android Tauri bundle configuration and optional built APK ZIP entries.
 */
export function verifyAndroid(rootDir, distDir, apkPath, errors) {
  verifyDist(rootDir, distDir, errors);

  const androidConfPath = resolve(rootDir, 'src-tauri/tauri.android.conf.json');
  if (!existsSync(androidConfPath)) {
    errors.push('[android] Missing src-tauri/tauri.android.conf.json');
  } else {
    const conf = JSON.parse(readFileSync(androidConfPath, 'utf8'));
    const resources = conf.bundle?.resources;
    for (const [src, target] of [
      ['../LICENSE', 'LICENSE'],
      ['../THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
      ['../ACKNOWLEDGEMENTS.md', 'ACKNOWLEDGEMENTS.md'],
      ['../dist/notices/', 'notices/'],
    ]) {
      if (!hasResourceMapping(resources, src, target)) {
        errors.push(
          `[android] src-tauri/tauri.android.conf.json bundle.resources missing mapping "${src}" -> "${target}"`,
        );
      }
    }
  }

  if (apkPath) {
    const absApk = resolve(rootDir, apkPath);
    if (!existsSync(absApk)) {
      errors.push(`[android] APK file not found: ${apkPath}`);
      return;
    }
    const entries = parseZipEntries(readFileSync(absApk));
    const requiredNoticePaths = getRequiredNoticeRelPaths(rootDir);

    const hasApkEntry = (relPath) => {
      const candidates = [relPath, posix.join('assets', relPath)];
      return candidates.some((c) => {
        const entry = entries.get(c);
        return entry && entry.size > 0;
      });
    };

    for (const rootFile of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md']) {
      if (!hasApkEntry(rootFile)) {
        errors.push(`[android] APK missing non-empty entry: ${rootFile} (or assets/${rootFile})`);
      }
    }

    for (const rel of requiredNoticePaths) {
      const noticePath = posix.join('notices', rel);
      if (!hasApkEntry(noticePath)) {
        errors.push(`[android] APK missing non-empty entry: ${noticePath} (or assets/${noticePath})`);
      }
    }
  }
}

/**
 * Verify web release tarball (and release.yml packaging command).
 */
export function verifyWeb(rootDir, distDir, tarballPath, errors) {
  verifyDist(rootDir, distDir, errors);
  const requiredNoticePaths = getRequiredNoticeRelPaths(rootDir);

  if (tarballPath) {
    const absTar = resolve(rootDir, tarballPath);
    if (!existsSync(absTar)) {
      errors.push(`[web] Web tarball not found: ${tarballPath}`);
      return;
    }
    const entries = parseTarGzEntries(readFileSync(absTar));
    const requiredInTar = [
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'ACKNOWLEDGEMENTS.md',
      'dist/LICENSE',
      'dist/THIRD_PARTY_NOTICES.md',
      ...requiredNoticePaths.map((rel) => posix.join('dist/notices', rel)),
    ];
    for (const req of requiredInTar) {
      const entry = entries.get(req);
      if (!entry || entry.size === 0) {
        errors.push(`[web] Tarball ${tarballPath} missing or empty entry: ${req}`);
      }
    }
  } else {
    const workflowPath = resolve(rootDir, '.github/workflows/release.yml');
    if (!existsSync(workflowPath)) {
      errors.push('[web] Missing .github/workflows/release.yml');
    } else {
      const wf = readFileSync(workflowPath, 'utf8');
      const webLine = wf.split(/\r?\n/).find((l) => l.includes('folven-canvas-web.tar.gz') && l.includes('tar '));
      if (!webLine) {
        errors.push('[web] Could not find folven-canvas-web.tar.gz tar command in release.yml');
      } else {
        for (const token of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md', 'dist']) {
          if (!webLine.includes(token)) {
            errors.push(`[web] release.yml web tarball command missing "${token}"`);
          }
        }
      }
    }
  }
}

/**
 * Verify self-host release tarball (and release.yml packaging command).
 */
export function verifySelfHost(rootDir, distDir, tarballPath, errors) {
  verifyDist(rootDir, distDir, errors);
  const requiredNoticePaths = getRequiredNoticeRelPaths(rootDir);

  if (tarballPath) {
    const absTar = resolve(rootDir, tarballPath);
    if (!existsSync(absTar)) {
      errors.push(`[self-host] Self-host tarball not found: ${tarballPath}`);
      return;
    }
    const entries = parseTarGzEntries(readFileSync(absTar));
    const requiredInTar = [
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'ACKNOWLEDGEMENTS.md',
      ...requiredNoticePaths.map((rel) => posix.join('dist/notices', rel)),
    ];
    for (const req of requiredInTar) {
      const entry = entries.get(req);
      if (!entry || entry.size === 0) {
        errors.push(`[self-host] Tarball ${tarballPath} missing or empty entry: ${req}`);
      }
    }
  } else {
    const workflowPath = resolve(rootDir, '.github/workflows/release.yml');
    if (!existsSync(workflowPath)) {
      errors.push('[self-host] Missing .github/workflows/release.yml');
    } else {
      const wf = readFileSync(workflowPath, 'utf8');
      const selfHostLine = wf
        .split(/\r?\n/)
        .find((l) => l.includes('folven-canvas-self-host.tar.gz') && l.includes('tar '));
      if (!selfHostLine) {
        errors.push('[self-host] Could not find folven-canvas-self-host.tar.gz tar command in release.yml');
      } else {
        for (const token of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md', 'dist/notices']) {
          if (!selfHostLine.includes(token)) {
            errors.push(`[self-host] release.yml self-host tarball command missing "${token}"`);
          }
        }
      }
    }
  }
}

/**
 * Verify Docker build context (`Dockerfile`, `.dockerignore`, and staged notices).
 */
export function verifyDocker(rootDir, distDir, errors) {
  verifyDist(rootDir, distDir, errors);

  const dockerfilePath = resolve(rootDir, 'Dockerfile');
  if (!existsSync(dockerfilePath)) {
    errors.push('[docker] Missing Dockerfile');
    return;
  }
  const dockerfile = readFileSync(dockerfilePath, 'utf8');
  const stages = dockerfile.split(/^FROM\s+/m);
  const finalStage = stages.length > 1 ? stages[stages.length - 1] : dockerfile;

  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md']) {
    const copyPattern = new RegExp(`COPY\\s+.*${file.replace('.', '\\.')}`, 'm');
    if (!copyPattern.test(finalStage)) {
      errors.push(`[docker] Dockerfile final stage does not COPY ${file} into /app`);
    }
    const rootFile = resolve(rootDir, file);
    if (!existsSync(rootFile) || statSync(rootFile).size === 0) {
      errors.push(`[docker] Build context missing or empty root file: ${file}`);
    }
  }

  if (!/COPY\s+--from=frontend\s+\/src\/dist\/\s+\.\/dist\//m.test(finalStage)) {
    errors.push('[docker] Dockerfile final stage does not copy frontend /src/dist/ (including dist/notices/)');
  }

  const dockerignorePath = resolve(rootDir, '.dockerignore');
  if (existsSync(dockerignorePath)) {
    const ignored = readFileSync(dockerignorePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md']) {
      if (ignored.includes(file)) {
        errors.push(`[docker] .dockerignore excludes required file: ${file}`);
      }
    }
  }
}

/**
 * Run verification across one or more targets.
 *
 * @param {{
 *   rootDir?: string,
 *   distDir?: string,
 *   targets?: string[],
 *   webTarball?: string | null,
 *   selfHostTarball?: string | null,
 *   apkPath?: string | null,
 * }} [options]
 */
export function verifyReleaseNotices(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const distDir = resolve(options.distDir ?? resolve(rootDir, 'dist'));
  const requested = options.targets && options.targets.length > 0 ? options.targets : ['all'];

  for (const t of requested) {
    if (!VALID_TARGETS.has(t)) {
      throw new Error(`Unknown verification target "${t}". Valid targets: ${[...VALID_TARGETS].join(', ')}`);
    }
  }

  const activeTargets = requested.includes('all')
    ? ['dist', 'nsis', 'android', 'web', 'self-host', 'docker']
    : [...new Set(requested)];

  const errors = [];

  for (const target of activeTargets) {
    switch (target) {
      case 'dist':
        verifyDist(rootDir, distDir, errors);
        break;
      case 'nsis':
        verifyNsis(rootDir, distDir, errors);
        break;
      case 'android':
        verifyAndroid(rootDir, distDir, options.apkPath ?? null, errors);
        break;
      case 'web':
        verifyWeb(rootDir, distDir, options.webTarball ?? null, errors);
        break;
      case 'self-host':
        verifySelfHost(rootDir, distDir, options.selfHostTarball ?? null, errors);
        break;
      case 'docker':
        verifyDocker(rootDir, distDir, errors);
        break;
      default:
        break;
    }
  }

  // Deduplicate repeated dist errors when multiple targets run together.
  const uniqueErrors = [...new Set(errors)];
  return { ok: uniqueErrors.length === 0, targets: activeTargets, errors: uniqueErrors };
}

function parseCliArgs(argv) {
  const opts = {
    targets: [],
    webTarball: null,
    selfHostTarball: null,
    apkPath: null,
    distDir: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      opts.targets.push(argv[++i]);
    } else if (arg === '--web-tarball' && argv[i + 1]) {
      opts.webTarball = argv[++i];
    } else if (arg === '--self-host-tarball' && argv[i + 1]) {
      opts.selfHostTarball = argv[++i];
    } else if (arg === '--apk' && argv[i + 1]) {
      opts.apkPath = argv[++i];
    } else if (arg === '--dist-dir' && argv[i + 1]) {
      opts.distDir = argv[++i];
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  return opts;
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const result = verifyReleaseNotices(cli);
    if (!result.ok) {
      console.error(
        `[verify-release-notices] FAILED (${result.errors.length} issue${result.errors.length === 1 ? '' : 's'}):\n` +
          result.errors.map((e) => `  - ${e}`).join('\n'),
      );
      process.exitCode = 1;
    } else {
      console.log(
        `[verify-release-notices] PASSED for targets: ${result.targets.join(', ')}.`,
      );
    }
  } catch (error) {
    console.error(`[verify-release-notices] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
