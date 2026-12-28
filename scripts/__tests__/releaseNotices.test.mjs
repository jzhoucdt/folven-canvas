import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ROOT_DIR, stageNotices } from '../stage-notices.mjs';
import {
  getRequiredNoticeRelPaths,
  verifyReleaseNotices,
} from '../verify-release-notices.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('stage-notices and verify-release-notices', () => {
  it('stages root licenses and all required upstream notices into dist/ and dist/notices/', () => {
    const tmp = makeTempDir('folven-notices-stage-');
    const distDir = join(tmp, 'dist');

    const result = stageNotices({ rootDir: DEFAULT_ROOT_DIR, distDir, quiet: true });

    expect(existsSync(join(distDir, 'LICENSE'))).toBe(true);
    expect(existsSync(join(distDir, 'THIRD_PARTY_NOTICES.md'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/LICENSE'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/THIRD_PARTY_NOTICES.md'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/ACKNOWLEDGEMENTS.md'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/pdfjs-dist/cmaps/LICENSE'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/pdfjs-dist/standard_fonts/LICENSE_FOXIT'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/pdfjs-dist/standard_fonts/LICENSE_LIBERATION'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/pdfjs-dist/wasm/LICENSE_JBIG2'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/pdfjs-dist/wasm/LICENSE_OPENJPEG'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/pdfjs-dist/wasm/LICENSE_QCMS'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/pdfjs-dist/wasm/LICENSE_QUICKJS'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/dexie/NOTICE'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/lucide-react/LICENSE'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/webview2/LICENSE.txt'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/webview2/NOTICE.txt'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/embedpdf-pdfium/LICENSE'))).toBe(true);
    expect(existsSync(join(distDir, 'notices/embedpdf-pdfium/LICENSE.pdfium'))).toBe(true);
    expect(result.stagedFiles.length).toBeGreaterThanOrEqual(20);
  });

  it('passes verification for all 5 targets (dist, nsis, android, web, self-host, docker)', () => {
    const tmp = makeTempDir('folven-notices-all-');
    const distDir = join(tmp, 'dist');
    stageNotices({ rootDir: DEFAULT_ROOT_DIR, distDir, quiet: true });

    const res = verifyReleaseNotices({
      rootDir: DEFAULT_ROOT_DIR,
      distDir,
      targets: ['all'],
    });
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it('fails verification when a required notice file is removed or empty', () => {
    const tmp = makeTempDir('folven-notices-neg-');
    const distDir = join(tmp, 'dist');
    stageNotices({ rootDir: DEFAULT_ROOT_DIR, distDir, quiet: true });

    // Remove dexie/NOTICE and empty lucide-react/LICENSE
    rmSync(join(distDir, 'notices/dexie/NOTICE'));
    writeFileSync(join(distDir, 'notices/lucide-react/LICENSE'), '');

    const res = verifyReleaseNotices({
      rootDir: DEFAULT_ROOT_DIR,
      distDir,
      targets: ['dist', 'nsis', 'android', 'docker'],
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('dexie/NOTICE'))).toBe(true);
    expect(res.errors.some((e) => e.includes('lucide-react/LICENSE'))).toBe(true);
  });

  it('verifies Android APK ZIP entries and fails when a required APK notice is missing', async () => {
    const tmp = makeTempDir('folven-notices-apk-');
    const distDir = join(tmp, 'dist');
    stageNotices({ rootDir: DEFAULT_ROOT_DIR, distDir, quiet: true });

    const buildApk = async (omitRelPath = null) => {
      const zip = new JSZip();
      zip.file('AndroidManifest.xml', 'manifest');
      zip.file('classes.dex', 'dex');
      for (const rootFile of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md']) {
        if (omitRelPath !== rootFile) {
          zip.file(`assets/${rootFile}`, readFileSync(resolve(DEFAULT_ROOT_DIR, rootFile)));
        }
      }
      for (const rel of getRequiredNoticeRelPaths(DEFAULT_ROOT_DIR)) {
        if (omitRelPath !== rel) {
          zip.file(`assets/notices/${rel}`, readFileSync(join(distDir, 'notices', rel)));
        }
      }
      return zip.generateAsync({ type: 'nodebuffer' });
    };

    const validApk = join(tmp, 'valid.apk');
    writeFileSync(validApk, await buildApk());
    const passRes = verifyReleaseNotices({
      rootDir: DEFAULT_ROOT_DIR,
      distDir,
      targets: ['android'],
      apkPath: validApk,
    });
    expect(passRes.errors).toEqual([]);
    expect(passRes.ok).toBe(true);

    const invalidApk = join(tmp, 'invalid.apk');
    writeFileSync(invalidApk, await buildApk('pdfjs-dist/cmaps/LICENSE'));
    const failRes = verifyReleaseNotices({
      rootDir: DEFAULT_ROOT_DIR,
      distDir,
      targets: ['android'],
      apkPath: invalidApk,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.errors.some((e) => e.includes('pdfjs-dist/cmaps/LICENSE'))).toBe(true);
  });

  it('verifies web and self-host .tar.gz archives and fails when a notice is omitted', () => {
    const tmp = makeTempDir('folven-notices-tar-');
    const stageRoot = join(tmp, 'stage');
    const distDir = join(stageRoot, 'dist');
    mkdirSync(distDir, { recursive: true });
    stageNotices({ rootDir: DEFAULT_ROOT_DIR, distDir, quiet: true });

    // Copy root license files into stageRoot so tar can archive them cleanly.
    for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md']) {
      writeFileSync(join(stageRoot, f), readFileSync(resolve(DEFAULT_ROOT_DIR, f)));
    }

    const webTar = join(tmp, 'folven-canvas-web.tar.gz');
    execFileSync('tar', ['-czf', webTar, 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md', 'dist'], {
      cwd: stageRoot,
    });

    const selfHostTar = join(tmp, 'folven-canvas-self-host.tar.gz');
    execFileSync(
      'tar',
      ['-czf', selfHostTar, 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'ACKNOWLEDGEMENTS.md', 'dist/notices'],
      { cwd: stageRoot },
    );

    const passRes = verifyReleaseNotices({
      rootDir: DEFAULT_ROOT_DIR,
      distDir,
      targets: ['web', 'self-host'],
      webTarball: webTar,
      selfHostTarball: selfHostTar,
    });
    expect(passRes.errors).toEqual([]);
    expect(passRes.ok).toBe(true);

    // Build a tarball missing ACKNOWLEDGEMENTS.md
    const badWebTar = join(tmp, 'bad-web.tar.gz');
    execFileSync('tar', ['-czf', badWebTar, 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'dist'], {
      cwd: stageRoot,
    });
    const failRes = verifyReleaseNotices({
      rootDir: DEFAULT_ROOT_DIR,
      distDir,
      targets: ['web'],
      webTarball: badWebTar,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.errors.some((e) => e.includes('ACKNOWLEDGEMENTS.md'))).toBe(true);
  });
});
