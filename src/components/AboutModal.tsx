import { ExternalLink } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { runtimeAdapter, type RuntimeInfo } from '../runtime/adapter';
import { APP_VERSION } from '../runtime/appUpdater';
import type { DesktopUpdaterController } from '../runtime/useDesktopUpdater';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { BetaBadge } from './BetaBadge';
import { DesktopUpdaterSection } from './DesktopUpdaterSection';
import { Dialog } from './Dialog';
import {
  GESTURE_GROUPS,
  HELP_MODAL_TABS,
  QUICK_START_CARDS,
  SHORTCUT_GROUPS,
  type HelpModalTab,
  type ShortcutEntry,
} from './helpCatalog';
import { InkMark } from './LibraryView';
import './aboutModal.css';

export type { HelpModalTab } from './helpCatalog';

export const libraries = [
  ['perfect-freehand', 'Steve Ruiz', 'MIT'],
  ['rbush', 'Vladimir Agafonkin', 'MIT'],
  ['pdfjs-dist / PDF.js', 'Mozilla Foundation and contributors', 'Apache-2.0'],
  ['KaTeX', 'Khan Academy and contributors', 'MIT'],
  ['marked', 'Christopher Jeffrey and contributors', 'MIT'],
  ['lucide-react', 'Lucide contributors and Cole Bemis (Feather)', 'ISC / MIT'],
  ['zustand', 'Poimandres and contributors', 'MIT'],
  ['Dexie', 'David Fahlander', 'Apache-2.0'],
  ['JSZip', 'Stuart Knightley and contributors', 'MIT OR GPL-3.0-or-later'],
  ['pdf-lib', 'Andrew Dillon and contributors', 'MIT'],
  ['Mammoth', 'Michael Williamson and contributors', 'BSD-2-Clause'],
  ['React', 'Meta Platforms, Inc. and affiliates', 'MIT'],
  ['Tailwind CSS', 'Tailwind Labs, Inc.', 'MIT'],
  ['Vite', 'Evan You and Vite contributors', 'MIT'],
  ['Vitest', 'Vitest Team and contributors', 'MIT'],
  ['Tauri 2.0', 'Tauri Programme within The Commons Conservancy and contributors', 'MIT OR Apache-2.0'],
  ['Plus Jakarta Sans', 'Tokotype', 'OFL-1.1'],
  ['JetBrains Mono', 'JetBrains', 'OFL-1.1'],
  ['Inter', 'Rasmus Andersson', 'OFL-1.1'],
  ['Noto Sans SC', 'Google / Adobe', 'OFL-1.1'],
  ['Caveat', 'Impallari Type', 'OFL-1.1'],
  ['PostgreSQL', 'PostgreSQL Global Development Group', 'PostgreSQL License'],
  ['SQLite', 'D. Richard Hipp and SQLite contributors', 'Public Domain'],
  ['FastAPI', 'Sebastián Ramírez', 'MIT'],
  ['Uvicorn', 'Encode OSS', 'BSD-3-Clause'],
  ['Pix2Text', 'Breezedeus', 'MIT'],
  ['RapidOCR', 'RapidAI', 'Apache-2.0'],
  ['ONNX Runtime', 'Microsoft Corporation', 'MIT'],
  ['SymPy', 'SymPy Development Team', 'BSD-3-Clause'],
  ['mpmath', 'Fredrik Johansson and contributors', 'BSD-3-Clause'],
  ['Model Context Protocol SDK', 'Anthropic / MCP contributors', 'MIT'],
] as const;

function KeyCombo({ keys }: { keys: readonly string[] }) {
  return <>
    {keys.map((key) => <kbd key={key} className="ink-help-kbd font-mono-tabular">{key}</kbd>)}
  </>;
}

function ShortcutRow({ entry }: { entry: ShortcutEntry }) {
  return <div className="apple-row ink-help-shortcut-row">
    <dt className="ink-help-shortcut-action">{entry.action}</dt>
    <dd className="ink-help-shortcut-keys">
      <KeyCombo keys={entry.keys} />
      {entry.altKeys && <>
        <span className="ink-help-key-or">或</span>
        <KeyCombo keys={entry.altKeys} />
      </>}
    </dd>
  </div>;
}

export function AboutModal({ onClose, updater, initialTab = 'about' }: {
  onClose(): void;
  updater?: DesktopUpdaterController;
  initialTab?: HelpModalTab;
}) {
  const { t, isZh } = useI18n();
  const [tab, setTab] = useState<HelpModalTab>(initialTab);
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    let mounted = true;
    void runtimeAdapter.getRuntimeInfo().then((info) => { if (mounted) setRuntime(info); }).catch(() => undefined);
    return () => { mounted = false; };
  }, []);

  const platform = runtimeAdapter.platform === 'web' ? 'Web' : `Tauri${runtime ? ` · ${runtime.platform}` : ''}`;
  const specs = [
    [t('settings.about.runtime'), platform],
    [t('settings.about.pdfEngine'), runtimeAdapter.pdfEngine === 'pdfium' ? 'PDFium' : 'PDF.js'],
    [t('settings.about.storageEngine'), runtimeAdapter.storageEngine === 'sqlite' ? 'SQLite' : 'IndexedDB'],
  ];

  const subtitle = <>
    快速上手、快捷键与触控笔手势 · 按 <span className="font-mono-tabular text-[var(--ink-text-primary)]">?</span> 或{' '}
    <span className="font-mono-tabular text-[var(--ink-text-primary)]">Ctrl+/</span> 随时呼出
  </>;

  return <Dialog title="帮助与快捷键" onClose={onClose} className="ink-about-dialog" subtitle={subtitle}>
    <div className="ink-help-tabs-wrap">
      <LiquidSegmented<HelpModalTab>
        stretch
        className="ink-help-tabs"
        ariaLabel="帮助分类"
        value={tab}
        onChange={setTab}
        options={HELP_MODAL_TABS.map(({ value, label }) => ({ value, label }))}
      />
    </div>

    {tab === 'quickstart' && <div className="ink-help-panel" data-help-panel="quickstart">
      <div className="ink-help-quickstart-grid">
        {QUICK_START_CARDS.map((card) => <section key={card.id} className="apple-inset-card ink-help-quickstart-card">
          <div className="ink-help-quickstart-head">
            <h3 className="ink-help-quickstart-title">{card.title}</h3>
            <span className="ink-help-pill">{card.badge}</span>
          </div>
          <p className="ink-help-quickstart-desc">{card.description}</p>
          <p className="ink-help-quickstart-tip">{card.tip}</p>
        </section>)}
      </div>
    </div>}

    {tab === 'shortcuts' && <div className="ink-help-panel" data-help-panel="shortcuts">
      {SHORTCUT_GROUPS.map((group) => <section key={group.id}>
        <h3 className="apple-group-caption">{group.title}</h3>
        <dl className="apple-inset-card ink-help-shortcut-list">
          {group.items.map((entry) => <ShortcutRow key={entry.id} entry={entry} />)}
        </dl>
      </section>)}
    </div>}

    {tab === 'gestures' && <div className="ink-help-panel" data-help-panel="gestures">
      {GESTURE_GROUPS.map((group) => <section key={group.id}>
        <h3 className="apple-group-caption">{group.title}</h3>
        <div className="apple-inset-card">
          {group.items.map((item) => <div key={item.id} className="apple-row ink-help-gesture-row">
            <div className="ink-help-gesture-copy">
              <h4 className="apple-row-title">{item.title}</h4>
              <p className="apple-row-desc">{item.description}</p>
            </div>
            <span className="ink-help-gesture-trigger">{item.trigger}</span>
          </div>)}
        </div>
      </section>)}
    </div>}

    {tab === 'about' && <div className="ink-help-panel" data-help-panel="about">
      <section className="apple-inset-card grid gap-4 p-4">
        <div className="flex items-center gap-3">
          <InkMark size={42} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3 className="font-display m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-xl font-semibold tracking-tight">
                <span className="inline-flex items-center gap-2 whitespace-nowrap">{t(isZh ? 'app.shortName' : 'app.fullName')} <BetaBadge /></span>
                {isZh && <span>· Folven Canvas</span>}
              </h3>
              <span className="font-mono-tabular rounded-full bg-[var(--lg-well-bg)] px-2 py-0.5 text-[11px] text-[var(--ink-text-secondary)]">v{runtime?.version ?? APP_VERSION}</span>
            </div>
            <p className="apple-row-desc">{t('about.tagline')}</p>
          </div>
        </div>
        <dl className="m-0 grid grid-cols-3 gap-2">
          {specs.map(([label, value]) => <div key={label} className="min-w-0 rounded-[var(--r-well)] border-[0.5px] border-[var(--set-divider)] bg-[var(--lg-well-bg)] px-2.5 py-2 sm:px-3">
            <dt className="text-[11px] font-medium text-[var(--ink-text-secondary)]">{label}</dt>
            <dd className="font-mono-tabular m-0 mt-0.5 text-[12px] wrap-anywhere">{value}</dd>
          </div>)}
        </dl>
      </section>
      <p className="m-0 text-[12px] text-[var(--ink-text-secondary)]">{t('about.operator')}</p>
      <DesktopUpdaterSection updater={updater} />
      <div className="apple-inset-card px-4 py-3.5">
        <p className="m-0 text-[12px] leading-relaxed text-[var(--ink-text-secondary)]">
          {t('about.licenseModalBody')}
        </p>
        <a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-[12px] font-medium text-[var(--fv-ink-primary)] no-underline hover:underline">
          {t('about.readLicense')}<ExternalLink size={13} strokeWidth={1.5} aria-hidden="true" />
        </a>
      </div>
      <section>
        <h3 className="apple-group-caption">{t('about.upstream')}</h3>
        <div className="apple-inset-card overflow-hidden">
          <table className="w-full table-fixed border-collapse text-left text-[12px] wrap-anywhere">
            <thead>
              <tr className="border-b-[0.5px] border-[var(--set-divider)] bg-[var(--lg-well-bg)]">
                <th scope="col" className="w-[30%] px-3 py-2 font-semibold">{t('about.colComponent')}</th>
                <th scope="col" className="px-3 py-2 font-semibold">{t('about.colAuthor')}</th>
                <th scope="col" className="w-[26%] px-3 py-2 font-semibold">{t('about.colLicense')}</th>
              </tr>
            </thead>
            <tbody>
              {libraries.map(([name, author, license]) => <tr key={name} className="border-b-[0.5px] border-[var(--set-divider)] align-top last:border-b-0">
                <th scope="row" className="px-3 py-2 font-medium">{name}</th>
                <td className="px-3 py-2 text-[var(--ink-text-secondary)]">{author}</td>
                <td className="font-mono-tabular px-3 py-2 text-[11px] text-[var(--ink-text-secondary)]">{license}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </section>
    </div>}
  </Dialog>;
}
