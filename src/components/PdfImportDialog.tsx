import { Check } from 'lucide-react';
import { useRef, useState, type KeyboardEvent } from 'react';
import type { StudyWorkspaceConfig } from '../types/ink';
import { Dialog } from './Dialog';

export type PdfImportMode = NonNullable<StudyWorkspaceConfig['mode']>;
const modeKey = 'inkos.shelf.pdfImportMode';

export function rememberedPdfMode(): PdfImportMode | undefined {
  try {
    const value = localStorage.getItem(modeKey);
    if (value === 'workspace' || value === 'quick-pdf') return value;
  } catch { /* Private browsing may block storage. */ }
}

export function savePdfMode(mode?: PdfImportMode): boolean {
  try {
    if (mode) localStorage.setItem(modeKey, mode);
    else localStorage.removeItem(modeKey);
    return true;
  } catch { return false; }
}

function QuickPdfPreview() {
  return (
    <svg className="h-16 w-20" fill="none" viewBox="0 0 80 64" aria-hidden="true">
      <rect x="20" y="6" width="36" height="50" rx="4" fill="var(--ink-surface)" stroke="var(--ink-border)" strokeWidth="1.5" />
      <line x1="27" y1="16" x2="49" y2="16" stroke="var(--ink-text-muted)" strokeWidth="2" strokeLinecap="round" />
      <line x1="27" y1="24" x2="45" y2="24" stroke="var(--ink-border)" strokeWidth="2" strokeLinecap="round" />
      <rect x="26" y="29" width="22" height="5" rx="1.5" fill="#FDE68A" />
      <line x1="27" y1="40" x2="47" y2="40" stroke="var(--ink-border)" strokeWidth="2" strokeLinecap="round" />
      <path d="M52 22L62 12L66 16L56 26L50 28L52 22Z" fill="#F59E0B" stroke="#D97706" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

function WorkspacePreview() {
  return (
    <svg className="h-14 w-28" fill="none" viewBox="0 0 112 56" aria-hidden="true">
      <rect x="4" y="4" width="22" height="48" rx="3" fill="var(--accent-soft)" stroke="var(--accent)" strokeOpacity="0.45" strokeWidth="1.2" />
      <line x1="8" y1="12" x2="22" y2="12" stroke="var(--accent)" strokeOpacity="0.7" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="8" y1="19" x2="19" y2="19" stroke="var(--accent)" strokeOpacity="0.35" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="30" y="4" width="40" height="48" rx="3" fill="var(--ink-surface)" stroke="var(--accent)" strokeOpacity="0.45" strokeWidth="1.2" />
      <line x1="36" y1="13" x2="64" y2="13" stroke="var(--ink-text-muted)" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="36" y1="21" x2="60" y2="21" stroke="var(--ink-border)" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="36" y1="28" x2="62" y2="28" stroke="var(--ink-border)" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="74" y="4" width="34" height="48" rx="3" fill="var(--ink-subtle)" stroke="var(--accent)" strokeOpacity="0.45" strokeWidth="1.2" />
      <line x1="80" y1="13" x2="100" y2="13" stroke="var(--accent)" strokeOpacity="0.7" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="80" y1="21" x2="96" y2="21" stroke="var(--ink-border)" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

const modes = [
  {
    id: 'quick-pdf' as const,
    label: '仅编辑 PDF',
    description: '快速批注单份文件，随时可一键转为工作区',
    bullets: ['单文件专注阅读与手写批注', '随时一键升级为完整工作区'],
    recommended: false,
    preview: QuickPdfPreview,
  },
  {
    id: 'workspace' as const,
    label: '新建工作区',
    badge: '推荐用于多资料学习',
    description: '支持多文件分屏、全局画布、块文档与随页笔记',
    bullets: ['多文件分屏与标签页自由停靠', '内建全局画布、块文档与随页笔记'],
    recommended: true,
    preview: WorkspacePreview,
  },
] as const;

export function PdfImportDialog({ files, onChoose, onClose }: {
  files: File[]; onChoose(mode: PdfImportMode, remember: boolean): void; onClose(): void;
}) {
  const [remember, setRemember] = useState(false);
  const cardRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const subtitle = files.length === 1 ? files[0].name : `${files.length} 份 PDF`;

  function onCardKeyDown(index: number, event: KeyboardEvent<HTMLButtonElement>) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (index + step + modes.length) % modes.length;
    cardRefs.current[next]?.focus();
  }

  return (
    <Dialog title="打开 PDF" className="ink-pdf-import-dialog" headless onClose={onClose}>
      <div className="px-1 pt-6 pb-5" onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}>
        <div className="mb-5 text-center">
          <h2 className="font-display m-0 text-[18px] font-bold tracking-tight text-[var(--ink-text-primary)]">打开 PDF</h2>
          <p className="mt-1 truncate text-[13px] font-medium text-[var(--ink-text-secondary)]" title={subtitle}>{subtitle}</p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2" role="group" aria-label="选择 PDF 打开方式">
          {modes.map((mode, index) => {
            const Preview = mode.preview;
            return (
              <button
                key={mode.id}
                ref={(button) => { cardRefs.current[index] = button; }}
                type="button"
                data-pdf-mode={mode.id}
                onClick={() => onChoose(mode.id, remember)}
                onKeyDown={(event) => onCardKeyDown(index, event)}
                className={`group flex flex-col items-start rounded-2xl p-4 text-left transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
                  mode.recommended
                    ? 'border-2 border-[var(--accent)]/60 bg-[var(--accent-soft)]/55 hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]/80 hover:shadow-md'
                    : 'border border-[var(--ink-border)] bg-[var(--ink-surface)] hover:border-[var(--ink-text-muted)] hover:shadow-md'
                }`}
              >
                {'badge' in mode && (
                  <span className="mb-2 inline-flex items-center rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                    {mode.badge}
                  </span>
                )}
                <div className={`mb-3.5 flex w-full items-center justify-center rounded-xl p-2.5 ${
                  mode.recommended
                    ? 'h-20 border border-[var(--accent)]/20 bg-[var(--ink-surface)]/85'
                    : 'h-24 bg-[var(--ink-subtle)]'
                }`}>
                  <Preview />
                </div>
                <span className="text-[15px] font-bold text-[var(--ink-text-primary)]">{mode.label}</span>
                <span className="mt-1 text-[12px] leading-relaxed text-[var(--ink-text-secondary)]">{mode.description}</span>
                <ul className="mt-2.5 space-y-1 pl-0 text-[11.5px] leading-snug text-[var(--ink-text-muted)]">
                  {mode.bullets.map((bullet) => (
                    <li key={bullet} className="flex items-start gap-1.5 list-none">
                      <span aria-hidden="true" className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--accent)]/70" />
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ul>
              </button>
            );
          })}
        </div>

        <div className="mt-5 flex items-center justify-between gap-3 border-t border-[var(--ink-border)] pt-4">
          <button
            type="button"
            role="checkbox"
            aria-checked={remember}
            onClick={() => setRemember(!remember)}
            className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-[12px] text-[var(--ink-text-secondary)] hover:text-[var(--ink-text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
          >
            <span aria-hidden="true" className={`grid size-4 shrink-0 place-items-center rounded-[5px] border ${remember
              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--ink-surface)]'
              : 'border-[var(--ink-text-muted)] bg-[var(--lg-well)]'}`}>
              {remember && <Check size={12} strokeWidth={3} />}
            </span>
            <span>记住我的选择（可在设置中修改）</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full px-4 py-1.5 text-[12px] font-medium text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
          >
            取消
          </button>
        </div>
      </div>
    </Dialog>
  );
}
