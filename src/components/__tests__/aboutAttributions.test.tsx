// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mcpHttpReqRaw from '../../../mcp/requirements-http.txt?raw';
import mcpReqRaw from '../../../mcp/requirements.txt?raw';
import pkg from '../../../package.json';
import ocrReqRaw from '../../../server/requirements-ocr.txt?raw';
import postgresReqRaw from '../../../server/requirements-postgres.txt?raw';
import serverReqRaw from '../../../server/requirements.txt?raw';
import cargoTomlRaw from '../../../src-tauri/Cargo.toml?raw';
import noticesRaw from '../../../THIRD_PARTY_NOTICES.md?raw';
import { THIRD_PARTY_ATTRIBUTION_RECORDS } from '../../generated/thirdPartyAttributions';
import {
  AGPL_LICENSE_URL,
  AboutModal,
  CORRESPONDING_SOURCE_URL,
  libraries,
  THIRD_PARTY_NOTICES_URL,
} from '../AboutModal';
import { SettingsModal } from '../SettingsModal';

vi.mock('../../runtime/adapter', () => ({
  runtimeAdapter: {
    platform: 'web',
    pdfEngine: 'pdfjs',
    storageEngine: 'indexeddb',
    async getRuntimeInfo() {
      return { platform: 'web', version: pkg.version };
    },
  },
  detectStylusHardware: vi.fn(() => ({ hasPen: false, pointerTypes: [] })),
}));

vi.mock('../Dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div data-testid="dialog">{children}</div>,
}));

const EXCLUDED_UNBUNDLED_FONTS = ['Inter', 'Noto Sans SC', 'Caveat'];

function parseRuntimeCargoCrates(cargoToml: string): string[] {
  const crates = new Set<string>();
  let inRuntimeDeps = false;
  for (const rawLine of cargoToml.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      const header = section[1].trim();
      inRuntimeDeps = header === 'dependencies' || /^target\..*\.dependencies$/.test(header);
      continue;
    }
    if (!inRuntimeDeps) continue;
    const dep = line.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (dep) crates.add(dep[1]);
  }
  return [...crates];
}

function parsePythonRequirementNames(files: string[]): string[] {
  const names = new Set<string>();
  for (const content of files) {
    for (const rawLine of content.replace(/\r\n/g, '\n').split('\n')) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line || line.startsWith('-')) continue;
      const normalized = line
        .replace(/\[.*$/, '')
        .replace(/[<>=!~;].*$/, '')
        .trim()
        .toLowerCase();
      if (normalized) names.add(normalized);
    }
  }
  return [...names];
}

let mount: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.createElement('div');
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(() => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

function render(element: ReactNode) {
  return act(async () => {
    root.render(element);
  });
}

function assertLegalNoticesAndLinks(container: HTMLElement) {
  const text = container.textContent ?? '';
  expect(text).toContain('Copyright (C)');
  expect(text).toContain('Zheyue (Nanjing) Technology Co., Ltd.');

  const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href]'));
  for (const href of [AGPL_LICENSE_URL, THIRD_PARTY_NOTICES_URL, CORRESPONDING_SOURCE_URL]) {
    const link = links.find((anchor) => anchor.getAttribute('href') === href);
    expect(link, `Expected link to ${href}`).toBeTruthy();
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noreferrer');
  }
}

describe('third-party attribution synchronization', () => {
  it('stays in sync with THIRD_PARTY_NOTICES.md, package.json, Cargo.toml, and Python requirements', () => {
    const coveredPackages = new Set(THIRD_PARTY_ATTRIBUTION_RECORDS.flatMap((record) => record.packages));

    for (const dep of Object.keys(pkg.dependencies)) {
      expect(coveredPackages.has(dep), `Runtime npm dependency "${dep}" missing from generated attributions`).toBe(true);
      expect(noticesRaw, `Runtime npm dependency "${dep}" missing from THIRD_PARTY_NOTICES.md`).toContain(`\`${dep}\``);
    }

    for (const crate of parseRuntimeCargoCrates(cargoTomlRaw)) {
      expect(coveredPackages.has(crate), `Runtime Rust crate "${crate}" missing from generated attributions`).toBe(true);
      expect(noticesRaw, `Runtime Rust crate "${crate}" missing from THIRD_PARTY_NOTICES.md`).toContain(`\`${crate}\``);
    }

    const pythonDeps = parsePythonRequirementNames([
      serverReqRaw,
      postgresReqRaw,
      ocrReqRaw,
      mcpReqRaw,
      mcpHttpReqRaw,
    ]);
    for (const pyPkg of pythonDeps) {
      expect(coveredPackages.has(pyPkg), `Python dependency "${pyPkg}" missing from generated attributions`).toBe(true);
    }

    expect(libraries.length).toBe(THIRD_PARTY_ATTRIBUTION_RECORDS.length);
    expect(new Set(libraries.map(([name]) => name)).size).toBe(libraries.length);
  });

  it('includes previously omitted runtime npm, Rust, and Python dependencies', () => {
    const coveredPackages = new Set(THIRD_PARTY_ATTRIBUTION_RECORDS.flatMap((record) => record.packages));
    for (const expectedPkg of [
      '@noble/hashes',
      'pako',
      '@tauri-apps/api',
      '@embedpdf/pdfium',
      'tauri',
      'reqwest',
      'tokio',
      'serde',
      'windows-core',
      'fastapi',
      'pydantic',
      'httpx',
      'pypdfium2',
      'sympy',
      'mcp',
    ]) {
      expect(coveredPackages.has(expectedPkg), `Expected "${expectedPkg}" in attributions`).toBe(true);
    }
  });

  it('preserves accurate copyright holders and licenses for the six previously misstated entries', () => {
    const byPkg = new Map(
      THIRD_PARTY_ATTRIBUTION_RECORDS.flatMap((record) => record.packages.map((p) => [p, record] as const)),
    );

    const pdfjs = byPkg.get('pdfjs-dist')!;
    expect(pdfjs.author).toContain('Mozilla Foundation');
    expect(pdfjs.license).toContain('Apache-2.0');
    expect(pdfjs.license).toContain('BSD-3-Clause');
    expect(pdfjs.license).toContain('GPL-2.0');

    const katex = byPkg.get('katex')!;
    expect(katex.author).toContain('Khan Academy');
    expect(katex.author).toContain('Design Science');
    expect(katex.license).toContain('MIT');
    expect(katex.license).toContain('OFL-1.1');

    const marked = byPkg.get('marked')!;
    expect(marked.author).toContain('MarkedJS');
    expect(marked.author).toContain('Christopher Jeffrey');
    expect(marked.author).toContain('John Gruber');
    expect(marked.license).toContain('MIT');
    expect(marked.license).toContain('BSD-3-Clause');

    const vite = byPkg.get('vite')!;
    expect(vite.author).toContain('VoidZero Inc.');
    expect(vite.license).toBe('MIT');

    const vitest = byPkg.get('vitest')!;
    expect(vitest.author).toContain('VoidZero Inc.');
    expect(vitest.license).toBe('MIT');

    const rbush = byPkg.get('rbush')!;
    expect(rbush.author).toContain('Volodymyr Agafonkin');
    expect(rbush.author).not.toContain('Vladimir');
    expect(rbush.license).toBe('MIT');
  });

  it('excludes unbundled CSS fallback fonts from the generated list', () => {
    const names = libraries.map(([name]) => name);
    for (const font of EXCLUDED_UNBUNDLED_FONTS) {
      expect(names).not.toContain(font);
    }
  });

  it('renders formal Copyright (C) notice, AGPL-3.0 links, corrected attributions, and excludes unbundled fonts in AboutModal', async () => {
    await render(<AboutModal onClose={vi.fn()} />);

    assertLegalNoticesAndLinks(mount);

    const text = mount.textContent ?? '';
    expect(text).toContain('@noble/hashes');
    expect(text).toContain('pako');
    expect(text).toContain('@tauri-apps/api');
    expect(text).toContain('@embedpdf/pdfium');
    expect(text).toContain('Volodymyr Agafonkin');
    expect(text).toContain('VoidZero Inc.');
    expect(text).toContain('John Gruber');
    expect(text).toContain('OFL-1.1 (KaTeX fonts)');
    expect(text).toContain('GPL-2.0 with font exception');

    const rowHeaders = Array.from(mount.querySelectorAll('th[scope="row"]'), (el) => el.textContent);
    for (const font of EXCLUDED_UNBUNDLED_FONTS) {
      expect(rowHeaders).not.toContain(font);
    }
  });

  it('renders formal Copyright (C) notice, AGPL-3.0 links, corrected attributions, and excludes unbundled fonts in SettingsModal AboutSettings', async () => {
    await render(<SettingsModal initialTab="about" onClose={vi.fn()} />);

    assertLegalNoticesAndLinks(mount);

    const text = mount.textContent ?? '';
    expect(text).toContain('@noble/hashes');
    expect(text).toContain('pako');
    expect(text).toContain('@tauri-apps/api');
    expect(text).toContain('@embedpdf/pdfium');
    expect(text).toContain('Volodymyr Agafonkin');
    expect(text).toContain('VoidZero Inc.');
    expect(text).toContain('John Gruber');
    expect(text).toContain('OFL-1.1 (KaTeX fonts)');
    expect(text).toContain('GPL-2.0 with font exception');

    const titles = Array.from(mount.querySelectorAll('.apple-row-title'), (el) => el.textContent);
    for (const font of EXCLUDED_UNBUNDLED_FONTS) {
      expect(titles).not.toContain(font);
    }
  });
});
