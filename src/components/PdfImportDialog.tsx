import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { useI18n } from '../i18n';
import type { StudyWorkspaceConfig } from '../types/ink';
import { Dialog } from './Dialog';
import './pdfImportDialog.css';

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
    <svg width="80" height="64" fill="none" viewBox="0 0 80 64" aria-hidden="true">
      <rect x="20" y="6" width="36" height="50" rx="4" fill="var(--ink-surface)" stroke="var(--ink-border)" strokeWidth="1.5" />
      <path d="M27 16H49M27 24H45M27 40H47" stroke="var(--ink-text-muted)" strokeWidth="1.6" strokeLinecap="round" />
      <rect x="26" y="29" width="22" height="5" rx="1.5" fill="#FDE68A" />
      <path d="M52 22L62 12L66 16L56 26L50 28L52 22Z" fill="#F59E0B" stroke="#D97706" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

function WorkspacePreview() {
  return (
    <svg width="112" height="56" fill="none" viewBox="0 0 112 56" aria-hidden="true">
      <g stroke="var(--accent)" strokeOpacity="0.45" strokeWidth="1.2">
        <rect x="4" y="4" width="22" height="48" rx="3" fill="var(--accent-soft)" />
        <rect x="30" y="4" width="40" height="48" rx="3" fill="var(--ink-surface)" />
        <rect x="74" y="4" width="34" height="48" rx="3" fill="var(--ink-subtle)" />
      </g>
      <path d="M8 12H22M8 19H19M80 13H100M80 21H96" stroke="var(--accent)" strokeOpacity="0.65" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M36 13H64M36 21H60M36 28H62" stroke="var(--ink-text-muted)" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

const modes = [
  {
    id: 'quick-pdf',
    label: 'pdfImport.quick',
    description: 'pdfImport.quickDescription',
    details: ['pdfImport.quickReading', 'pdfImport.quickConvert'],
    Preview: QuickPdfPreview,
  },
  {
    id: 'workspace',
    label: 'pdfImport.workspace',
    description: 'pdfImport.workspaceDescription',
    details: ['pdfImport.workspacePanes', 'pdfImport.workspaceTools'],
    Preview: WorkspacePreview,
  },
] as const;

export function PdfImportDialog({ files, onChoose, onClose }: {
  files: File[]; onChoose(mode: PdfImportMode, remember: boolean): void; onClose(): void;
}) {
  const { t } = useI18n();
  const idPrefix = useId();
  const [remember, setRemember] = useState(false);
  const cards = useRef<Array<HTMLButtonElement | null>>([]);
  const subtitle = files.length === 1 ? files[0].name : t('pdfImport.fileCount', { count: files.length });

  function moveBetweenCards(index: number, event: KeyboardEvent<HTMLButtonElement>) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    cards.current[(index + step + modes.length) % modes.length]?.focus();
  }

  return <Dialog title={t('pdfImport.title')} className="ink-pdf-import-dialog" onClose={onClose}
    subtitle={<span className="block truncate" title={subtitle}>{subtitle}</span>}>
    <div className="pdf-import-cards" role="group" aria-label={t('pdfImport.chooseMode')}>
      {modes.map(({ id, label, description, details, Preview }, index) => {
        const labelId = `${idPrefix}-${id}-label`;
        const descriptionId = `${idPrefix}-${id}-description`;
        return <button key={id} type="button" ref={(button) => { cards.current[index] = button; }}
          data-pdf-mode={id} className="pdf-import-card"
          aria-labelledby={labelId} aria-describedby={descriptionId}
          onClick={() => onChoose(id, remember)} onKeyDown={(event) => moveBetweenCards(index, event)}>
          <span className="pdf-import-card-preview"><Preview /></span>
          <span className="pdf-import-card-title" id={labelId}>{t(label)}</span>
          <span className="pdf-import-card-description" id={descriptionId}>
            {id === 'workspace' && <span className="pdf-import-card-recommendation">{t('pdfImport.recommended')}</span>}
            <span>{t(description)}</span>
            <span className="pdf-import-card-details">
              {details.map((detail) => <span key={detail} className="pdf-import-card-detail">{t(detail)}</span>)}
            </span>
          </span>
        </button>
      })}
    </div>
    <div className="pdf-import-footer">
      <label>
        <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
        {t('pdfImport.remember')}
      </label>
      <button type="button" onClick={onClose}>{t('app.cancel')}</button>
    </div>
  </Dialog>;
}
