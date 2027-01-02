import { ArrowLeft, ArrowRight, Clock, FileCode2, FileText, Folder, Globe, Hash, Image as ImageIcon, Link2, LoaderCircle, PenTool, Pin, Search, Sparkles, Video, X, Zap, type LucideIcon } from 'lucide-react';
import { liveQuery } from 'dexie';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { isSearchableFtsQuery, searchFts, type FtsEntry } from '../db/ftsIndex';
import { inkDb } from '../db/inkDb';
import { indexPdfDocument } from '../db/pdfTextIndex';
import { useI18n } from '../i18n';
import { focusOrOpenDockResource, openTab, removeRecent, updateDocument } from '../store/library';
import { openResourceAnchor } from '../store/spatialLinkNavigation';
import { formatSpatialAnchorLabel } from '../store/spatialLinks';
import { useInkStore } from '../store/useInkStore';
import { useWorkspaceOcrProgress } from '../engine/ocrProgress';
import { DEFAULT_GLOBAL_CANVAS_TITLE, extractShortLabel, getDockResources, isTopLevelWorkspace, resolveCanvasTargetId, resolveStudyWorkspace, workspaceTargetFilter } from '../store/workspaceModel';
import type { InkDocument, SpatialLink, WorkspaceResource } from '../types/ink';
import { LiquidPillButton, LiquidSegmented, LiquidSurface } from '../ui/glass';
import { mountSpringLens } from '../ui/glass/glassEngine';
import { recentDocuments, type LibraryFilter } from './LibraryView';
import { resolveLibraryWelcomeLocale } from './libraryWelcomeState';

type Action = { label: string; keywords?: string; run(): void };
type Group = '操作' | '最近打开' | '文档' | '文件夹' | '标签' | '工作区资源' | '空间链接' | FtsEntry['source'];
type Result = Action & { id: string; group: Group; doc?: InkDocument; entry?: FtsEntry; excerpt?: string; location?: string; keepOpen?: boolean; icon?: LucideIcon };
type SourceFilter = 'all' | FtsEntry['source'];

function resultKey(result: Result) {
  return `${result.group}:${result.id}`;
}

function fuzzyScore(value: string, query: string): number {
  const text = value.normalize('NFKC').toLowerCase();
  const index = text.indexOf(query);
  if (index >= 0) return 1000 - index * 3 - text.length * 0.02;
  let score = 0, last = -1;
  for (const char of query) {
    const position = text.indexOf(char, last + 1);
    if (position < 0) return -1;
    score += 12 - (position - last) + (position === last + 1 ? 8 : 0);
    last = position;
  }
  return Math.max(0, score);
}

const sources: { id: SourceFilter; label: string }[] = [
  { id: 'all', label: '全部' }, { id: 'pdf-text', label: 'PDF 正文' }, { id: 'markdown', label: 'Markdown / LaTeX' }, { id: 'handwriting', label: '手写转录' },
];
const groupMeta: Record<Group, { label: string; icon: LucideIcon }> = {
  操作: { label: '操作', icon: Zap }, 最近打开: { label: '最近打开', icon: Clock }, 文档: { label: '文档', icon: FileText },
  文件夹: { label: '文件夹', icon: Folder }, 标签: { label: '标签', icon: Hash },
  '工作区资源': { label: '工作区资源', icon: FileText }, '空间链接': { label: '空间链接', icon: Link2 },
  'pdf-text': { label: 'PDF 正文', icon: FileText }, markdown: { label: 'Markdown 笔记', icon: FileCode2 }, handwriting: { label: '手写转录', icon: PenTool },
};
const GLASS_BTN_STYLE = { boxShadow: 'inset 0 0.5px 0 var(--lg-rim-top), var(--lg-shadow-sm)' } as const;

function CommandPaletteOcrHint({ selectingDocRef }: { selectingDocRef: boolean }) {
  const progress = useWorkspaceOcrProgress();
  const ocrDisabled = useInkStore((state) => state.workspaceSettings.ocrProvider === 'disabled');
  if (selectingDocRef || ocrDisabled || !progress.active || progress.total <= 1) return null;
  const language = (typeof document !== 'undefined' ? document.documentElement.lang : '')
    || (typeof navigator !== 'undefined' ? navigator.language : '');
  const locale = resolveLibraryWelcomeLocale(language);
  const label = locale === 'en'
    ? `Indexing handwriting in background (${progress.completed}/${progress.total}); results update live`
    : `后台正在识别手写笔迹 (${progress.completed}/${progress.total})，结果将实时更新`;
  return <div className="ink-spotlight-ocr-hint" role="status" aria-live="polite">
    <LoaderCircle size={12} strokeWidth={1.7} aria-hidden="true" />
    <span className="font-mono-tabular">{label}</span>
  </div>;
}

function highlightExcerpt(excerpt: string, query: string) {
  const phrase = query.trim().replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!phrase) return excerpt;
  return excerpt.split(new RegExp(`(${phrase})`, 'iu')).map((part, position) =>
    position % 2 === 0 ? part : <mark key={position}>{part}</mark>);
}

/** Human label for where an FTS hit lives. */
export function describeLocation(entry: FtsEntry, workspace?: InkDocument): string {
  if (entry.targetId.startsWith('pdf-scratch-doc:') || entry.targetId.startsWith('board:') || entry.targetId.startsWith('workspace-canvas:')) {
    return workspace?.workspace?.resources.find((resource) => resolveCanvasTargetId(resource) === entry.targetId)?.label
      ?? DEFAULT_GLOBAL_CANVAS_TITLE;
  }
  const page = Number(entry.targetId.slice(entry.targetId.lastIndexOf(':') + 1));
  if (entry.targetId.startsWith('pdf-scratch-page:')) return `随页笔记 · P.${page}`;
  return Number.isFinite(page) ? `P.${page}` : '';
}

async function openDocument(doc: InkDocument) {
  if (!doc.parentWorkspaceId) return openTab(doc.id);
  const { documents } = useInkStore.getState();
  const workspace = documents.find((entry) => entry.id === doc.parentWorkspaceId && entry.trashedAt === null && isTopLevelWorkspace(entry));
  if (!workspace) return;
  const resource = getDockResources(resolveStudyWorkspace(workspace, documents)).find((entry) =>
    entry.kind === 'canvas' ? resolveCanvasTargetId(entry) === `board:${doc.id}`
      : entry.kind === doc.kind && (entry.docId ?? entry.id) === doc.id);
  if (!resource) return;
  openTab(workspace.id);
  await focusOrOpenDockResource(workspace.id, resource.id);
}

export function CommandPalette({ onClose, actions, onFilter, onJump, activePdf: activePdfProp, onInsertDocRef }: {
  onClose(): void; actions: Action[]; onFilter(filter: LibraryFilter): void; onJump(entry: FtsEntry): void; activePdf?: InkDocument;
  onInsertDocRef?(docId: string): void;
}) {
  const { t } = useI18n();
  const listId = useId();
  const documents = useInkStore((state) => state.documents);
  const folders = useInkStore((state) => state.folders);
  const recentIds = useInkStore((state) => state.recentIds);
  const activeTabId = useInkStore((state) => state.activeTabId);
  const openTabIds = useInkStore((state) => state.openTabIds);
  const spatialLinks = useInkStore((state) => state.spatialLinks);
  const [persistedLinks, setPersistedLinks] = useState<SpatialLink[]>([]);
  const [query, setQuery] = useState('');
  const [activeResult, setActiveResult] = useState<string>();
  const [filter, setFilter] = useState<SourceFilter>('all');
  const [selectingDocRef, setSelectingDocRef] = useState(false);
  const [matches, setMatches] = useState<{ query: string; entries: FtsEntry[] }>({ query: '', entries: [] });
  const [opener] = useState(() => typeof document === 'undefined' ? null : document.activeElement);
  const searchRowRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lensRef = useRef<ReturnType<typeof mountSpringLens>>(null);
  useEffect(() => {
    const dialog = searchRowRef.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    const cycleFocus = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      const controls = [...dialog.querySelectorAll<HTMLElement>('input, button:not(:disabled)')]
        .filter((control) => control.tabIndex >= 0 && control.getClientRects().length > 0);
      const from = event.shiftKey ? controls.at(0) : controls.at(-1);
      const to = event.shiftKey ? controls.at(-1) : controls.at(0);
      if (event.target === from && to) {
        event.preventDefault();
        to.focus();
      }
    };
    dialog.addEventListener('keydown', cycleFocus);
    return () => {
      dialog.removeEventListener('keydown', cycleFocus);
      if (document.activeElement === document.body && opener instanceof HTMLElement) opener.focus({ preventScroll: true });
    };
  }, [opener]);
  const availableById = useMemo(() => {
    const liveDocuments = documents.filter((doc) => doc.trashedAt === null);
    const workspaceIds = new Set(liveDocuments.filter(isTopLevelWorkspace).map(({ id }) => id));
    return new Map(liveDocuments.filter((doc) => !doc.parentWorkspaceId || workspaceIds.has(doc.parentWorkspaceId))
      .map((doc) => [doc.id, doc]));
  }, [documents]);
  const availableIds = useMemo(() => new Set(availableById.keys()), [availableById]);
  const openWorkspaces = useMemo(() => {
    const ids = new Set([...(activeTabId ? [activeTabId] : []), ...openTabIds]);
    return [...ids].map((id) => availableById.get(id)).filter((doc): doc is InkDocument => Boolean(doc &&
      (doc.workspace || (doc.kind === 'board' && !doc.parentWorkspaceId))));
  }, [activeTabId, availableById, openTabIds]);
  const liveWorkspaces = useMemo(() => {
    const prioritized = [...openWorkspaces, ...[...availableById.values()].filter((doc) => (doc.workspace || (doc.kind === 'board' && !doc.parentWorkspaceId))
      && !openWorkspaces.some(({ id }) => id === doc.id))];
    return prioritized;
  }, [availableById, openWorkspaces]);
  const searchablePdfs = useMemo(() => {
    const ids = new Set<string>();
    if (activePdfProp?.kind === 'pdf') ids.add(activePdfProp.id);
    for (const id of [activeTabId, ...openTabIds]) {
      const doc = id ? availableById.get(id) : undefined;
      if (doc?.kind === 'pdf') ids.add(doc.id);
    }
    for (const workspace of openWorkspaces) {
      const config = resolveStudyWorkspace(workspace, documents);
      for (const resource of config.resources) {
        if (resource.kind !== 'pdf') continue;
        const doc = availableById.get(resource.docId ?? resource.id);
        if (doc?.kind === 'pdf') ids.add(doc.id);
      }
      for (const doc of availableById.values()) {
        if (doc.parentWorkspaceId === workspace.id && doc.kind === 'pdf') ids.add(doc.id);
      }
    }
    return [...ids].flatMap((id) => {
      const doc = availableById.get(id);
      return doc?.kind === 'pdf' && doc.sourceSha256 ? [doc] : [];
    });
  }, [activePdfProp, activeTabId, availableById, documents, openTabIds, openWorkspaces]);
  useEffect(() => {
    const normalizedQuery = query.trim();
    if (selectingDocRef || !isSearchableFtsQuery(normalizedQuery)) {
      setMatches({ query, entries: [] });
      return;
    }
    for (const pdf of searchablePdfs) void indexPdfDocument(pdf.id, pdf.sourceSha256!, pdf.updatedAt).catch(() => undefined);
    const filters = new Map<string, ReturnType<typeof workspaceTargetFilter>>();
    const visible = (entry: FtsEntry) => {
      const doc = availableById.get(entry.docId);
      const root = doc?.parentWorkspaceId ? availableById.get(doc.parentWorkspaceId) : doc;
      if (!root?.workspace) return true;
      if (!filters.has(root.id)) filters.set(root.id, workspaceTargetFilter(resolveStudyWorkspace(root, documents)));
      return filters.get(root.id)!(entry);
    };
    const subscription = liveQuery(() => searchFts(query, { docIds: availableIds, visible })).subscribe({
      next: (entries) => setMatches({ query, entries }), error: () => setMatches({ query, entries: [] }),
    });
    return () => subscription.unsubscribe();
  }, [searchablePdfs, availableIds, availableById, documents, query, selectingDocRef]);
  useEffect(() => {
    const workspaceIds = new Set(liveWorkspaces.map(({ id }) => id));
    const subscription = liveQuery(() => workspaceIds.size ? inkDb.spatialLinks.where('workspaceId').anyOf([...workspaceIds]).toArray() : []).subscribe({
      next: setPersistedLinks, error: () => setPersistedLinks([]),
    });
    return () => subscription.unsubscribe();
  }, [liveWorkspaces]);
  const results = useMemo<Result[]>(() => {
    const normalized = query.normalize('NFKC').toLowerCase().trim();
    const content: Result[] = !selectingDocRef && normalized && matches.query === query ? matches.entries.flatMap((entry) => {
      const doc = availableById.get(entry.docId);
      if (!doc || (filter !== 'all' && entry.source !== filter)) return [];
      const workspace = doc.parentWorkspaceId ? availableById.get(doc.parentWorkspaceId) : doc;
      const text = (entry.text.trim() || entry.latex || '').replace(/\s+/g, ' ');
      const position = text.toLowerCase().indexOf(normalized);
      const excerpt = position > 35 ? `…${text.slice(position - 30, position + 140)}` : text.slice(0, 170);
      return [{ id: entry.id, label: doc.title, excerpt, location: describeLocation(entry, workspace), group: entry.source, entry, run: () => onJump(entry) }];
    }) : [];
    if (filter !== 'all') return content.slice(0, 80);
    const available = [...availableById.values()];
    const open = (doc: InkDocument) => { void openDocument(doc).catch((error) => console.error('无法打开文档', error)); };
    const recents = recentDocuments(available, recentIds);
    const tags = [...new Set(available.flatMap((doc) => doc.tags))];
    const documentEntries: Result[] = available.map((doc) => ({ label: doc.title, keywords: `${doc.kind} ${doc.tags.join(' ')}`,
      id: doc.id, group: '文档', doc, run: () => selectingDocRef ? onInsertDocRef?.(doc.id) : open(doc) }));
    const workspace = availableById.get(activeTabId ?? '');
    const blockDocuments = workspace?.workspace?.resources.filter(({ kind }) => kind === 'blockdoc') ?? [];
    const resourceEntries: Result[] = liveWorkspaces.flatMap((root) => resolveStudyWorkspace(root, documents).resources.flatMap((resource) => {
      const linkedDoc = resource.docId ? availableById.get(resource.docId) : undefined;
      const hasExtraMetadata = Boolean(resource.url || resource.externalSource?.path || resource.externalOrigin?.remotePath || resource.externalOrigin?.fileName);
      const sameLabel = Boolean(linkedDoc && (resource.label.trim() === linkedDoc.title.trim() || resource.label.trim() === extractShortLabel(linkedDoc.title)));
      if (linkedDoc && !hasExtraMetadata && sameLabel) return [];
      const queryText = [resource.label, resource.url, resource.externalSource?.path, resource.externalOrigin?.remotePath,
        resource.externalOrigin?.fileName, resource.kind, resource.externalSource?.provider, resource.externalOrigin?.provider].filter(Boolean).join(' ');
      const keywords = `${queryText} ${resource.kind === 'video' ? 'video 视频 百度网盘 baidu' : ''} ${resource.kind === 'web' ? 'web 网页' : ''} ${resource.kind === 'image' ? 'image 图片' : ''} ${resource.kind === 'pdf' ? 'pdf' : ''} ${resource.kind === 'docx' ? 'docx' : ''} ${resource.kind === 'canvas' ? 'canvas 画布' : ''} ${resource.kind === 'blockdoc' ? 'blockdoc 块文档' : ''}`;
      if (!normalized || !queryText.toLowerCase().includes(normalized) && fuzzyScore(keywords, normalized) < 0) return [];
      const icons: Record<WorkspaceResource['kind'], LucideIcon> = { video: Video, web: Globe, image: ImageIcon, pdf: FileText, docx: FileText, canvas: Sparkles, blockdoc: FileCode2, companion: FileText };
      const Icon = icons[resource.kind];
      return [{ id: `resource:${root.id}:${resource.id}`, label: `${resource.label} · ${resource.kind}`, group: '工作区资源', location: root.title,
        keywords, icon: Icon, run: () => { openTab(root.id); void focusOrOpenDockResource(root.id, resource.id); } }];
    }));
    const liveWorkspaceIds = new Set(liveWorkspaces.map(({ id }) => id));
    const links = [...spatialLinks, ...persistedLinks].filter((link, position, all) => liveWorkspaceIds.has(link.workspaceId)
      && all.findIndex((candidate) => candidate.id === link.id) === position);
    const linkEntries: Result[] = links.flatMap((link) => {
      const root = availableById.get(link.workspaceId);
      if (!root) return [];
      const config = resolveStudyWorkspace(root, documents);
      const anchorLabel = formatSpatialAnchorLabel(link.to, config.resources, documents);
      const sourceLabel = formatSpatialAnchorLabel(link.from, config.resources, documents);
      const referenced = `${availableById.get(link.from.docId)?.title ?? ''} ${availableById.get(link.to.docId)?.title ?? ''}`;
      const text = `${link.label ?? ''} ${anchorLabel} ${sourceLabel} ${link.from.url ?? ''} ${link.to.url ?? ''} ${referenced}`;
      if (!normalized || !text.toLowerCase().includes(normalized) && fuzzyScore(text, normalized) < 0) return [];
      return [{ id: `spatial:${link.id}`, label: link.label || anchorLabel, group: '空间链接', location: `${root.title} · ${anchorLabel}`,
        keywords: text, run: () => {
          openTab(root.id);
          const anchor = link.to ?? link.from;
          if (anchor.resourceId) void openResourceAnchor(root.id, anchor);
          else onJump({ id: `spatial-jump:${link.id}`, docId: anchor.docId, targetId: anchor.targetId, source: 'handwriting',
            bbox: anchor.bbox, text: link.label ?? anchorLabel, updatedAt: link.createdAt });
        } }];
    });
    const entries: Result[] = selectingDocRef ? documentEntries : [
      ...resourceEntries, ...linkEntries,
      ...actions.map((action) => ({ ...action, id: `action:${action.label}`, group: '操作' as const })),
      ...blockDocuments.map((resource) => ({
        id: 'blockdoc:' + resource.id, label: '打开块文档 · ' + resource.label, group: '操作' as const,
        keywords: 'blockdoc ' + resource.label,
        run: () => { if (workspace) void focusOrOpenDockResource(workspace.id, resource.id); },
      })),
      ...(onInsertDocRef && available.length ? [{ id: 'action:doc-ref', label: '插入文档引用卡', keywords: 'docRef reference insert card 添加到画布',
        group: '操作' as const, keepOpen: true, run: () => { setSelectingDocRef(true); setQuery(''); setActiveResult(undefined); } }] : []),
      ...recents.map((doc) => ({ label: doc.title, id: `recent:${doc.id}`, group: '最近打开' as const, doc, run: () => open(doc) })),
      ...documentEntries,
      ...folders.map((folder) => ({ label: folder.name, id: folder.id, group: '文件夹' as const, run: () => onFilter({ kind: 'folder', value: folder.id }) })),
      ...tags.map((tag) => ({ label: `#${tag}`, id: `tag:${tag}`, group: '标签' as const, run: () => onFilter({ kind: 'tag', value: tag }) })),
    ];
    const ranked = normalized ? entries.map((entry) => ({ entry, score: Math.max(fuzzyScore(entry.label, normalized),
      fuzzyScore(entry.keywords ?? '', normalized) - 25) })).filter(({ score }) => score >= 0)
      .sort((a, b) => b.score - a.score).slice(0, 60).map(({ entry }) => entry) : entries.filter((entry) => selectingDocRef || entry.group !== '文档').slice(0, 40);
    return [...content.slice(0, 40), ...ranked].slice(0, 80);
  }, [activeTabId, availableById, folders, recentIds, actions, matches, onFilter, onJump, onInsertDocRef, query, filter, selectingDocRef, liveWorkspaces, documents, spatialLinks, persistedLinks]);
  const activeIndex = Math.max(0, results.findIndex((result) => resultKey(result) === activeResult));
  const current = results[activeIndex];
  const activeRecentDoc = !selectingDocRef && current?.group === '最近打开' ? current.doc : undefined;
  const preview = current?.entry ? current : results.find((result) => result.entry);
  const hasResults = results.length > 0;
  const canClearRecents = !query && recentIds.some((id) => !documents.find((doc) => doc.id === id)?.pinned);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const lens = mountSpringLens(list, {
      lensSelector: ':scope > .lg-sel-lens',
      activeSelector: '[role="option"][aria-selected="true"]',
      itemSelector: '[role="option"]',
      axis: 'y',
    });
    lensRef.current = lens;
    return () => {
      lens?.destroy();
      lensRef.current = null;
    };
  }, [hasResults]);
  useEffect(() => {
    lensRef.current?.sync(true);
  }, [activeIndex, results.length]);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  function run(result: Result | undefined) {
    if (!result) return;
    if (!result.keepOpen) onClose();
    result.run();
  }
  return <div className="ink-spotlight-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <LiquidSurface tier="modal" role="dialog" aria-modal="true" aria-label={selectingDocRef ? t('command.selectDocument') : t('topbar.searchCommands')} className="ink-command-dialog ink-spotlight-dialog">
    <div ref={searchRowRef} className="ink-spotlight-search">
      {selectingDocRef ? <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="返回命令"
        className="shrink-0" onClick={() => { setSelectingDocRef(false); setQuery(''); setActiveResult(undefined); }}>
        <ArrowLeft size={15} strokeWidth={1.5} aria-hidden="true" />
      </LiquidPillButton> : <Search className="ink-spotlight-search-icon" size={17} strokeWidth={1.5} aria-hidden="true" />}
      <input key={selectingDocRef ? 'doc-ref' : 'search'} ref={searchRef} autoFocus autoComplete="off"
        role="combobox" aria-autocomplete="list" aria-expanded={hasResults} aria-controls={hasResults ? listId : undefined}
        aria-activedescendant={hasResults ? `${listId}-${activeIndex}` : undefined}
        aria-label={selectingDocRef ? t('command.searchDocument') : t('command.search')}
        placeholder={selectingDocRef ? '搜索要引用的文档…' : '搜索文档、PDF 正文、Markdown 笔记或手写…'} value={query}
        className="ink-spotlight-input"
        onChange={(event) => { setQuery(event.currentTarget.value); setActiveResult(undefined); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !results.length) return;
          if (event.key === 'Enter') { event.preventDefault(); run(current ?? results[0]); }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
            setActiveResult(resultKey(results[next]));
            document.getElementById(`${listId}-${next}`)?.scrollIntoView?.({ block: 'nearest' });
          }
        }} />
      <kbd className="ink-spotlight-escape font-mono-tabular">ESC</kbd>
      <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="关闭" className="shrink-0" onClick={onClose} style={GLASS_BTN_STYLE}>
        <X size={15} strokeWidth={1.5} aria-hidden="true" />
      </LiquidPillButton>
    </div>
    {!selectingDocRef && <div className="ink-spotlight-filters">
      <div className="ink-spotlight-source-scroll">
        <LiquidSegmented compact ariaLabel="内容来源" value={filter} onChange={(next) => { setFilter(next); setActiveResult(undefined); }}
          options={sources.map((source) => ({ value: source.id, label: source.label }))} />
      </div>
      <span className="ink-spotlight-count font-mono-tabular">{results.length} 项</span>
    </div>}
    <div className={selectingDocRef ? 'ink-spotlight-body ink-spotlight-body-doc-ref' : 'ink-spotlight-body'}>
      <div className="ink-spotlight-results">
        {!results.length ? <div className="flex h-44 flex-col items-center justify-center text-center">
          <p className="m-0 text-[13px] font-medium text-[var(--ink-text-primary)]">{query ? `没有匹配「${query}」的结果` : '输入关键词开始搜索'}</p>
          {!selectingDocRef && <p className="mt-1 text-[12px] text-[var(--ink-text-secondary)]">支持 PDF 正文、Markdown / LaTeX 笔记与离线手写识别结果。</p>}
        </div> : <div className="ink-spotlight-list" ref={listRef} id={listId} role="listbox" aria-label={t('command.results')}>
          <span className="lg-sel-lens lg-sel-lens-nav ink-spotlight-lens" aria-hidden="true">
            <span className="lg-refract-backdrop" data-refract-bucket="lens" />
          </span>
          {results.map((result, position) => {
            const meta = groupMeta[result.group];
            const Icon = result.icon ?? (result.doc?.kind === 'board' && result.group !== '操作' ? Sparkles : meta.icon);
            const active = position === activeIndex;
            return <div key={resultKey(result)} id={`${listId}-${position}`} role="option" aria-selected={active}
              onClick={() => run(result)} onMouseEnter={() => setActiveResult(resultKey(result))}
              className="ink-spotlight-option flex w-full cursor-pointer items-start gap-2.5 px-2.5 py-2 text-left">
              <Icon strokeWidth={1.5} aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-text-secondary)]" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[12.5px] font-medium text-[var(--ink-text-primary)]">{result.label}</span>
                  <span className="font-mono-tabular shrink-0 text-[10.5px] text-[var(--ink-text-secondary)]">{result.location ?? meta.label}</span>
                </div>
                {result.excerpt && <p className={`mt-0.5 mb-0 line-clamp-2 text-[11.5px] leading-snug text-[var(--ink-text-secondary)] ${result.group === 'handwriting' ? 'font-handwriting text-[15px]' : ''}`}>{result.excerpt}</p>}
              </div>
            </div>;
          })}
        </div>}
        {!selectingDocRef && (activeRecentDoc || canClearRecents) && <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ink-border)] pt-2">
          {activeRecentDoc && <div className="flex items-center gap-1" role="group" aria-label={t('command.recentActions', { title: activeRecentDoc.title })}>
            <button type="button"
              onClick={() => void updateDocument(activeRecentDoc.id, { pinned: !activeRecentDoc.pinned })}
              className={`inline-flex items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px] transition-colors hover:bg-[var(--ink-subtle)] ${activeRecentDoc.pinned ? 'text-[var(--accent)]' : 'text-[var(--ink-text-secondary)] hover:text-[var(--ink-text-primary)]'}`}>
              <Pin className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
              <span>{t(activeRecentDoc.pinned ? 'command.unpinRecent' : 'command.pinRecent')}</span>
            </button>
            <button type="button" onClick={() => { searchRef.current?.focus(); removeRecent(activeRecentDoc.id); }}
              className="inline-flex items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px] text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]">
              <X className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
              <span>{t('command.removeRecent')}</span>
            </button>
          </div>}
          {canClearRecents && <button type="button" onClick={() => { searchRef.current?.focus(); removeRecent(); setActiveResult(undefined); }}
            className="rounded-[7px] px-2 py-1.5 text-[11.5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]">{t('command.clearRecents')}</button>}
        </div>}
      </div>
      {!selectingDocRef && <aside className="ink-spotlight-preview">
        {preview?.entry ? <>
          <div className="ink-spotlight-preview-well">
            <span className="ink-spotlight-preview-source">{groupMeta[preview.group].label}{preview.location ? ` · ${preview.location}` : ''}</span>
            <h3 className="m-0 mt-2 text-[13.5px] leading-snug font-semibold text-[var(--ink-text-primary)]">{preview.label}</h3>
            <p className={`ink-spotlight-preview-excerpt ${preview.group === 'handwriting' ? 'font-handwriting text-[17px]' : 'text-[12px]'}`}>
              {highlightExcerpt(preview.excerpt ?? '', query)}
            </p>
            {preview.entry.latex && <code className="ink-spotlight-preview-latex font-mono-tabular">{preview.entry.latex}</code>}
          </div>
          <LiquidPillButton size="sm" onClick={() => run(preview)} className="ink-spotlight-preview-jump">
            <span>跳转到{preview.location || '目标'}</span><ArrowRight size={14} strokeWidth={1.5} aria-hidden="true" className="text-[var(--accent)]" />
          </LiquidPillButton>
        </> : <p className="m-0 text-[12px] text-[var(--ink-text-secondary)]">
          按 <kbd className="font-mono-tabular">↑</kbd> <kbd className="font-mono-tabular">↓</kbd> 选择，<kbd className="font-mono-tabular">Enter</kbd> 打开。
        </p>}
      </aside>}
    </div>
    <CommandPaletteOcrHint selectingDocRef={selectingDocRef} />
    </LiquidSurface>
  </div>;
}
