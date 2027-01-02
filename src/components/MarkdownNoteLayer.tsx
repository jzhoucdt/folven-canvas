import { ArrowUpRight, Check, Eye, EyeOff, FileText, GripHorizontal, Image as ImageIcon, Minus, Plus, Trash2 } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent } from 'react';
import { isMarkdownLoaded, renderMarkdown, subscribeMarkdownLoaded } from '../canvas/markdown';
import { notePaperSpacing, paperBlockPadding, paperLineStep, paperTextMargin } from '../canvas/notePaper';
import { isDarkPaper } from '../canvas/paperRenderer';
import { subscribeHandwritingFontChange } from '../runtime/handwritingFont';
import { useInkStore } from '../store/useInkStore';
import { DOC_REF_TITLE_HEIGHT, docRefPreviewHeight } from '../store/docRefCards';
import type { CanvasImage, DocRefCard, InkDocument, InkSelection, MarkdownNote, PaperConfig, PdfClipCard } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { useEntityImageState } from '../sync/clipBlobStorage';
import { capturePointerSafely } from '../utils/pointerCapture';
import './markdownNoteLayer.css';

interface Props {
  objects: InkSelection;
  interactive: boolean;
  notesInteractive?: boolean;
  readOnly?: boolean;
  locked?: boolean;
  opacity?: number;
  selectedIds?: ReadonlySet<string>;
  zoom?: number;
  paper?: PaperConfig;
  onNoteUpdate: (id: string, patch: Partial<MarkdownNote>) => void;
  onNoteDelete?: (id: string) => void;
  onClipUpdate: (id: string, patch: Partial<PdfClipCard>) => void;
  onImageUpdate?: (id: string, patch: Partial<CanvasImage>) => void;
  onClipSource?: (docId: string, page: number) => void;
  onDocRefUpdate?: (id: string, patch: Partial<DocRefCard>) => void;
  onDocRefOpen?: (card: DocRefCard) => void;
  editNoteId?: string | null;
  onEditNote?: (id: string) => void;
  onFinishNote?: () => void;
  onGestureActiveChange?: (id: string, active: boolean) => void;
}

type Positioned = Pick<MarkdownNote, 'x' | 'y' | 'width' | 'height' | 'rotation' | 'skew'>;
type GesturePatch = Partial<Pick<Positioned, 'x' | 'y' | 'width' | 'height'>> & Pick<DocRefCard, 'previewHeight'>;
type GestureMode = 'move' | 'resize' | 'resize-x' | 'resize-preview';

const noteColors = [
  { label: '默认墨色', value: '' },
  { label: '鸢尾紫', value: '#5A4FD8' },
  { label: '朱砂红', value: '#C93B3B' },
  { label: '松柏绿', value: '#2F6F4E' },
  { label: '石板灰', value: '#64748B' },
] as const;

const lineHeightPresets: readonly (number | undefined)[] = [undefined, 1.3, 1.5, 1.8, 2.0];
const livePreviewSideGap = 12;

function snapYToPaper(y: number, spacing: number): number {
  return spacing > 0 ? Math.round(y / spacing) * spacing : y;
}

export function positionStyle(object: Positioned): CSSProperties {
  return {
    width: object.width,
    height: object.height,
    transform: `translate(${object.x}px, ${object.y}px) rotate(${object.rotation ?? 0}rad) skewX(${object.skew ?? 0}rad)`,
  };
}

function useObjectGesture(
  id: string,
  object: Positioned & Pick<DocRefCard, 'previewHeight'>,
  getZoom: () => number,
  onCommit?: (patch: GesturePatch) => void,
  onGestureActiveChange?: (id: string, active: boolean) => void,
) {
  const gesture = useRef<{ id: number; x: number; y: number; mode: GestureMode; patch?: GesturePatch } | null>(null);
  const [preview, setPreview] = useState<GesturePatch>();
  const enabled = !!onCommit;

  useLayoutEffect(() => {
    if (!enabled && gesture.current?.mode === 'resize-preview') {
      gesture.current = null;
      setPreview(undefined);
      onGestureActiveChange?.(id, false);
    }
  }, [enabled, id, onGestureActiveChange]);

  useEffect(() => () => {
    if (gesture.current) {
      gesture.current = null;
      onGestureActiveChange?.(id, false);
    }
  }, [id, onGestureActiveChange]);

  function start(event: PointerEvent, mode: GestureMode) {
    if (!onCommit || event.button !== 0 || gesture.current) return;
    event.stopPropagation();
    event.preventDefault();
    capturePointerSafely(event.currentTarget, event.pointerId);
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, mode };
    onGestureActiveChange?.(id, true);
  }

  function move(event: PointerEvent) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    event.stopPropagation();
    const currentZoom = getZoom();
    const safeZoom = Number.isFinite(currentZoom) && currentZoom > 0 ? currentZoom : 1;
    const dx = (event.clientX - drag.x) / safeZoom;
    const dy = (event.clientY - drag.y) / safeZoom;
    if (drag.mode === 'move') {
      drag.patch = { x: object.x + dx, y: object.y + dy };
    } else {
      const cosine = Math.cos(object.rotation ?? 0);
      const sine = Math.sin(object.rotation ?? 0);
      const localY = -dx * sine + dy * cosine;
      const localX = dx * cosine + dy * sine;
      if (drag.mode === 'resize-preview') {
        const initialHeight = docRefPreviewHeight(object);
        const previewHeight = docRefPreviewHeight({
          height: object.height,
          previewHeight: initialHeight + localY,
        });
        drag.patch = previewHeight === initialHeight ? undefined : { previewHeight };
      } else if (drag.mode === 'resize-x') {
        drag.patch = { width: Math.max(120, object.width + localX) };
      } else {
        const unskewedX = localX - Math.tan(object.skew ?? 0) * localY;
        drag.patch = { width: Math.max(120, object.width + unskewedX), height: Math.max(36, object.height + localY) };
      }
    }
    setPreview(drag.patch);
  }

  function finish(event: PointerEvent, commit: boolean) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    event.stopPropagation();
    gesture.current = null;
    setPreview(undefined);
    onGestureActiveChange?.(id, false);
    if (commit && drag.patch) onCommit?.(drag.patch);
  }

  const handlers = {
    onPointerMove: move,
    onPointerUp: (event: PointerEvent) => finish(event, true),
    onPointerCancel: (event: PointerEvent) => finish(event, false),
    onLostPointerCapture: (event: PointerEvent) => finish(event, false),
  };
  return { style: positionStyle({ ...object, ...preview }), preview, start, handlers };
}

function stop(event: { stopPropagation(): void }) {
  event.stopPropagation();
}

const MarkdownContent = memo(function MarkdownContent({ content, paperSpacing, fontSize, width }: {
  content: string;
  paperSpacing: number;
  fontSize: number;
  width: number;
}) {
  const autoEvaluate = useInkStore((state) => state.workspaceSettings.mathAutoEval);
  const markdownReady = useSyncExternalStore(subscribeMarkdownLoaded, isMarkdownLoaded, isMarkdownLoaded);
  const html = useMemo(() => {
    void markdownReady;
    return renderMarkdown(content, autoEvaluate);
  }, [content, autoEvaluate, markdownReady]);
  const markup = useMemo(() => ({ __html: html }), [html]);
  const containerRef = useRef<HTMLDivElement>(null);
  const aligned = useRef<{ html: string; paperSpacing: number; fontSize: number; clientWidth: number }>(undefined);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const previous = aligned.current;
    if (previous?.html !== html || previous.paperSpacing !== paperSpacing || previous.fontSize !== fontSize) {
      aligned.current = undefined;
    }
    const alignBlocks = () => {
      const { clientWidth } = root;
      if (aligned.current?.clientWidth === clientWidth) return;
      const children = Array.from(root.children).filter((child): child is HTMLElement | SVGElement =>
        child instanceof HTMLElement || child instanceof SVGElement);
      for (const { style, dataset } of children) {
        if (style.paddingTop) style.paddingTop = '';
        if (style.paddingBottom) style.paddingBottom = '';
        if (style.marginBottom) style.marginBottom = '';
        if (style.minHeight) style.minHeight = '';
        if (style.lineHeight) style.lineHeight = '';
        if (dataset.paperTall !== undefined) delete dataset.paperTall;
        if (dataset.paperWrappedHeading !== undefined) delete dataset.paperWrappedHeading;
      }
      if (paperSpacing <= 0) {
        aligned.current = { html, paperSpacing, fontSize, clientWidth };
        return;
      }

      const lineStep = paperLineStep(fontSize, paperSpacing);
      const tallContent = '.katex-display, svg, pre, table, img';
      // Computed border-box heights retain subpixels in canvas coordinates under zoom and rotation.
      const blocks = children.map((child) => {
        const style = getComputedStyle(child);
        const height = parseFloat(style.height);
        if (!(height > 0)) return undefined;
        const isHeading = child.matches('h1, h2, h3, h4, h5, h6');
        const simpleHeading = isHeading && height <= paperSpacing && height <= parseFloat(style.lineHeight) + 3.5;
        const hasMath = !simpleHeading && child.querySelector('.katex') !== null;
        const hasTallStrut = hasMath && Array.from(child.querySelectorAll('.katex-strut'), (strut) =>
          parseFloat(getComputedStyle(strut).height)).some((strutHeight) => strutHeight > paperSpacing - 4);
        const tallInlineMath = !isHeading && hasMath && (paperTextMargin(height, lineStep) !== 0 || hasTallStrut);
        const isTall = !simpleHeading && (tallInlineMath || child.matches(tallContent) || child.querySelector(tallContent) !== null);
        const compactMath = tallInlineMath && height <= lineStep && child.matches('p, .ink-math-result');
        return { child, height, isHeading, simpleHeading, hasMath, hasTallStrut, isTall, compactMath };
      }).filter((block) => block !== undefined);
      for (const { child, height, isHeading, simpleHeading, isTall, compactMath } of blocks) {
        if (simpleHeading) {
          const { top, targetHeight } = paperBlockPadding(height, paperSpacing, child.tagName === 'H1' ? 'h1' : 'heading');
          child.style.paddingTop = `${top}px`;
          child.style.minHeight = `${targetHeight}px`;
        } else if (isHeading) {
          child.dataset.paperWrappedHeading = 'true';
        } else if (compactMath) {
          child.style.lineHeight = '1.15';
        } else if (!isTall) {
          const margin = paperTextMargin(height, paperSpacing);
          if (margin !== 0) child.style.marginBottom = `${margin}px`;
        }
      }

      // Wrapped headings and compact math change line height before padding is calculated.
      for (const block of blocks) {
        if ((block.isHeading && !block.simpleHeading) || block.compactMath) {
          block.height = parseFloat(getComputedStyle(block.child).height);
        }
      }
      for (const { child, height, isHeading, simpleHeading, hasMath, hasTallStrut, isTall } of blocks) {
        if (simpleHeading) continue;
        const tallHeadingMath = isHeading && hasMath && (paperTextMargin(height, lineStep) !== 0 || hasTallStrut);
        if (isTall || tallHeadingMath) {
          child.dataset.paperTall = 'true';
          const { top, bottom, targetHeight } = paperBlockPadding(height, paperSpacing, isHeading ? 'heading' : 'tall');
          child.style.paddingTop = `${top}px`;
          child.style.paddingBottom = `${bottom}px`;
          child.style.minHeight = `${targetHeight}px`;
        } else if (isHeading) {
          const margin = paperTextMargin(height, paperSpacing);
          if (margin !== 0) child.style.marginBottom = `${margin}px`;
        }
      }
      aligned.current = { html, paperSpacing, fontSize, clientWidth };
    };

    alignBlocks();
    if (paperSpacing <= 0) return;
    let frame: number | undefined;
    const scheduleAlignment = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        alignBlocks();
      });
    };
    const onContentMetricsChange = () => {
      aligned.current = undefined;
      scheduleAlignment();
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleAlignment) : undefined;
    observer?.observe(root);
    const unsubscribeHandwritingFont = subscribeHandwritingFontChange(onContentMetricsChange);
    document.fonts?.addEventListener('loadingdone', onContentMetricsChange);
    root.addEventListener('load', onContentMetricsChange, true);
    root.addEventListener('error', onContentMetricsChange, true);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer?.disconnect();
      unsubscribeHandwritingFont();
      document.fonts?.removeEventListener('loadingdone', onContentMetricsChange);
      root.removeEventListener('load', onContentMetricsChange, true);
      root.removeEventListener('error', onContentMetricsChange, true);
    };
  }, [html, paperSpacing, fontSize, width]);

  return <div ref={containerRef} className="ink-markdown-content" dangerouslySetInnerHTML={markup} />;
});

const MarkdownCard = memo(function MarkdownCard({ note, getZoom, toolbarZoom, paper, paperTone, interactive, edit, readOnly, opacity, selected, onUpdate, onDelete, onEdit, onFinish, onGestureActiveChange }: {
  note: MarkdownNote;
  getZoom: () => number;
  toolbarZoom?: number;
  paper?: PaperConfig;
  paperTone?: 'light' | 'dark';
  interactive: boolean;
  edit: boolean;
  readOnly: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: (id: string, patch: Partial<MarkdownNote>) => void;
  onDelete?: (id: string) => void;
  onEdit?: (id: string) => void;
  onFinish?: () => void;
  onGestureActiveChange?: Props['onGestureActiveChange'];
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [dismissAutoEdit, setDismissAutoEdit] = useState(false);
  const [showLivePreview, setShowLivePreview] = useState(true);
  const [previewBelow, setPreviewBelow] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const livePreviewRef = useRef<HTMLElement>(null);
  const editing = interactive && (draft !== null || (edit && !dismissAutoEdit));
  const content = readOnly ? note.content : draft ?? note.content;
  const hasLivePreview = editing && showLivePreview && !!content.trim();
  const effectiveZoom = toolbarZoom ?? getZoom();
  const safeZoom = Number.isFinite(effectiveZoom) && effectiveZoom > 0 ? effectiveZoom : 1;
  const invZoom = 1 / safeZoom;
  const mathNote = note.layerId === 'ai-notes';
  const fontSize = note.fontSize ?? 15;
  const spacing = notePaperSpacing(paper);
  const customLineHeight = typeof note.lineHeight === 'number' ? note.lineHeight : undefined;
  const autoPaperLineHeight = customLineHeight === undefined && spacing > 0;
  const lineStep = paperLineStep(fontSize, spacing);
  const resolvedLineHeight = autoPaperLineHeight
    ? `${lineStep}px`
    : String(customLineHeight ?? 1.55);
  const placeholder = mathNote ? '2 + 3 * 4 =' : '输入文字、Markdown 或 $LaTeX$...';
  const gesture = useObjectGesture(note.id, note, getZoom, interactive ? (patch) => {
    if (autoPaperLineHeight && patch.y !== undefined) {
      onUpdate(note.id, { ...patch, y: snapYToPaper(patch.y, spacing) });
    } else {
      onUpdate(note.id, patch);
    }
  } : undefined, onGestureActiveChange);

  useEffect(() => {
    if (!edit) setDismissAutoEdit(false);
  }, [edit]);
  useEffect(() => {
    if (readOnly) setDraft(null);
  }, [readOnly]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!editing || !el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(28, el.scrollHeight)}px`;
  }, [editing, content, fontSize, resolvedLineHeight, gesture.style.width]);

  const updatePreviewPlacement = useCallback(() => {
    const article = articleRef.current;
    const preview = livePreviewRef.current;
    if (!article || !preview) return;
    const canvas = article.closest('.ink-canvas');
    const reader = canvas?.closest('.pdf-viewport');
    const viewportRight = Math.min(window.innerWidth,
      canvas?.getBoundingClientRect().right ?? Infinity,
      reader ? reader.getBoundingClientRect().left + reader.clientWidth : Infinity);
    const sideRight = article.getBoundingClientRect().right + livePreviewSideGap + preview.getBoundingClientRect().width;
    setPreviewBelow(sideRight > viewportRight);
  }, []);

  // Canvas pan and zoom can move the editor even when the note itself has not changed.
  useLayoutEffect(updatePreviewPlacement);
  useEffect(() => {
    if (!hasLivePreview) return;
    window.addEventListener('resize', updatePreviewPlacement);
    window.addEventListener('scroll', updatePreviewPlacement, true);
    return () => {
      window.removeEventListener('resize', updatePreviewPlacement);
      window.removeEventListener('scroll', updatePreviewPlacement, true);
    };
  }, [hasLivePreview, updatePreviewPlacement]);

  function cycleLineHeight() {
    const currentIdx = lineHeightPresets.findIndex((preset) => preset === customLineHeight);
    const next = lineHeightPresets[(currentIdx + 1) % lineHeightPresets.length];
    onUpdate(note.id, {
      lineHeight: next,
      ...(next === undefined && spacing > 0 ? { y: snapYToPaper(note.y, spacing) } : {}),
    });
  }

  function syncMeasuredHeight() {
    const measured = articleRef.current?.scrollHeight;
    if (measured && Math.abs(measured - note.height) > 8) {
      onUpdate(note.id, { height: Math.max(32, measured) });
    }
  }

  function finish(commit: boolean) {
    if (readOnly) return;
    const finalContent = commit ? content : note.content;
    setDraft(null);
    if (edit) setDismissAutoEdit(true);
    if (edit) onFinish?.();
    if (!finalContent.trim()) {
      onDelete?.(note.id);
      return;
    }
    if (commit && content !== note.content) {
      const measured = textareaRef.current ? Math.max(32, textareaRef.current.scrollHeight + 8) : note.height;
      onUpdate(note.id, { content, height: measured });
    } else {
      syncMeasuredHeight();
    }
  }

  function begin() {
    if (!interactive || editing) return;
    setDraft(note.content);
    onEdit?.(note.id);
  }

  const textStyle = {
    fontSize: `${fontSize}px`,
    lineHeight: resolvedLineHeight,
    color: note.color || undefined,
    ...(autoPaperLineHeight ? { '--paper-spacing': `${spacing}px`, '--paper-line-step': `${lineStep}px` } : {}),
  } as CSSProperties;

  return <article
    ref={articleRef}
    className={`ink-object ink-note${editing ? ' is-editing' : ''}${autoPaperLineHeight ? ' is-paper-aligned' : ''}`}
    data-interactive={interactive}
    data-selected={selected || undefined}
    data-note-paper-tone={paperTone}
    style={{ ...gesture.style, height: 'auto', minHeight: 28, opacity, ...textStyle }}
    onPointerDown={interactive ? stop : undefined}
    onDoubleClick={interactive ? stop : undefined}
    onBlur={(event) => {
      if (editing && !event.currentTarget.contains(event.relatedTarget)) finish(true);
    }}
  >
    {editing && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" darkTone={paperTone === 'dark'}
      className="ink-note-toolbar" role="toolbar" aria-label="文字样式"
      style={{ transform: `scale(${invZoom})`, transformOrigin: 'bottom left', bottom: `calc(100% + ${6 * invZoom}px)` }}
      onPointerDown={(event) => event.stopPropagation()}>
      <button type="button" className="ink-note-drag" title="拖动位置" aria-label="拖动文字"
        onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers}>
        <GripHorizontal size={13} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <span className="ink-note-sep" aria-hidden="true" />
      <button type="button" title="缩小字号" aria-label="缩小字号"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onUpdate(note.id, { fontSize: Math.max(10, fontSize - 2) })}>
        <Minus size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <span className="ink-note-size">{fontSize}</span>
      <button type="button" title="增大字号" aria-label="增大字号"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onUpdate(note.id, { fontSize: Math.min(36, fontSize + 2) })}>
        <Plus size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <span className="ink-note-sep" aria-hidden="true" />
      <button type="button" className={`ink-note-leading${autoPaperLineHeight ? ' is-auto' : ''}`}
        title={autoPaperLineHeight ? '贴线（跟随纸面行距）· 点击切换自定义行距' : '切换行距'} aria-label="切换行距"
        onMouseDown={(e) => e.preventDefault()}
        onClick={cycleLineHeight}>
        {autoPaperLineHeight ? '贴线' : customLineHeight === undefined ? '自动' : `${customLineHeight.toFixed(1)}×`}
      </button>
      <span className="ink-note-sep" aria-hidden="true" />
      <span className="ink-note-colors" role="group" aria-label="文字颜色">
        {noteColors.map((swatch) => {
          const active = (note.color ?? '') === swatch.value;
          return <button key={swatch.label} type="button" className={`ink-note-swatch${active ? ' is-active' : ''}`}
            title={swatch.label} aria-label={swatch.label} aria-pressed={active}
            style={{ backgroundColor: swatch.value || 'var(--ink-note-default-ink)' }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onUpdate(note.id, { color: swatch.value || undefined })} />;
        })}
      </span>
      <span className="ink-note-sep" aria-hidden="true" />
      <button type="button" className={showLivePreview ? 'is-active' : ''}
        title={showLivePreview ? '隐藏侧边实时预览' : '显示侧边实时预览'}
        aria-label={showLivePreview ? '隐藏侧边实时预览' : '显示侧边实时预览'}
        aria-pressed={showLivePreview}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setShowLivePreview((prev) => !prev)}>
        {showLivePreview ? <Eye size={13} strokeWidth={1.5} aria-hidden="true" /> : <EyeOff size={13} strokeWidth={1.5} aria-hidden="true" />}
      </button>
      <button type="button" className="ink-note-done" title="完成编辑" aria-label="完成编辑"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => finish(true)}>
        <Check size={13} strokeWidth={1.5} aria-hidden="true" />
      </button>
      {onDelete && <button type="button" className="ink-note-delete" title="删除文字" aria-label="删除文字"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setDraft(null);
          if (edit) onFinish?.();
          onDelete(note.id);
        }}>
        <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>}
    </LiquidSurface>}
    {editing ? <>
      <textarea
        ref={textareaRef}
        autoFocus
        rows={1}
        aria-label={mathNote ? 'Math Notes 笔记' : 'Markdown 笔记'}
        placeholder={placeholder}
        value={content}
        style={textStyle}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.key === 'Enter')) {
            event.preventDefault();
            event.stopPropagation();
            finish(true);
          }
        }}
      />
      <button type="button" className="ink-note-resize-x" title="拖动调节宽度" aria-label="调节文字宽度"
        onPointerDown={(event) => gesture.start(event, 'resize-x')} {...gesture.handlers} />
      {hasLivePreview && <LiquidSurface as="aside" tier="modal" bucket="lg-refract-card" darkTone={paperTone === 'dark'}
        ref={livePreviewRef}
        className={`ink-note-live-preview${previewBelow ? ' is-below' : ''}`}
        style={{
          transform: `scale(${invZoom})`, transformOrigin: 'top left',
          '--ink-note-preview-side-offset': `${livePreviewSideGap * invZoom}px`,
          '--ink-note-preview-below-offset': `${8 * invZoom}px`,
        } as CSSProperties}
        aria-label="实时公式与 Markdown 预览"
        onMouseDown={(e) => e.preventDefault()}>
        <MarkdownContent content={content} paperSpacing={0} fontSize={14} width={320} />
      </LiquidSurface>}
    </> : <div className="ink-note-preview ink-note-content"
      onPointerDown={(event) => {
        if (!interactive) return;
        if (event.altKey) gesture.start(event, 'move');
      }}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('a, input')) return;
        if (!window.getSelection()?.toString()) begin();
      }}>
      {content ? <MarkdownContent content={content} paperSpacing={autoPaperLineHeight ? spacing : 0} fontSize={fontSize} width={note.width} />
        : <span className="ink-note-placeholder">{placeholder}</span>}
    </div>}
  </article>;
});

const ClipCard = memo(function ClipCard({ clip, getZoom, interactive, opacity, selected, onUpdate, onSource, onGestureActiveChange }: {
  clip: PdfClipCard;
  getZoom: () => number;
  interactive: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: Props['onClipUpdate'];
  onSource: Props['onClipSource'];
  onGestureActiveChange?: Props['onGestureActiveChange'];
}) {
  const gesture = useObjectGesture(clip.id, clip, getZoom, interactive ? (patch) => onUpdate(clip.id, patch) : undefined, onGestureActiveChange);
  const imageState = useEntityImageState(clip);
  return <figure className="ink-object ink-pdf-clip" style={{ ...gesture.style, opacity }} data-interactive={interactive}
    data-selected={selected || undefined}
    onDoubleClick={interactive ? stop : undefined}>
    {imageState.status === 'ready' && imageState.url ? <img src={imageState.url} alt={`第 ${clip.sourcePage} 页摘录`} draggable={false}
      onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers} /> : <ImageLoadSurface kind="clip" status={imageState.status} retry={imageState.retry} />}
    <button type="button" className="ink-clip-page" title={`返回第 ${clip.sourcePage} 页`} disabled={!onSource}
      aria-label={`返回第 ${clip.sourcePage} 页`} onPointerDown={stop}
      onClick={() => onSource?.(clip.sourceDocId, clip.sourcePage)}>P.{clip.sourcePage}</button>
  </figure>;
});

const DocumentReferenceCard = memo(function DocumentReferenceCard({ card, document, getZoom, interactive, opacity, selected, onUpdate, onOpen, onGestureActiveChange }: {
  card: DocRefCard;
  document?: InkDocument;
  getZoom: () => number;
  interactive: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: Props['onDocRefUpdate'];
  onOpen: Props['onDocRefOpen'];
  onGestureActiveChange?: Props['onGestureActiveChange'];
}) {
  const title = document?.title ?? card.titleSnapshot;
  const gesture = useObjectGesture(card.id, card, getZoom, interactive && onUpdate ? (patch) => onUpdate(card.id, patch) : undefined, onGestureActiveChange);
  return <figure className="ink-object ink-material-l1 ink-doc-ref" style={{ ...gesture.style, opacity }} data-interactive={interactive}
    data-selected={selected || undefined} onDoubleClick={interactive ? stop : undefined}>
    <div className="ink-doc-ref-title" style={{ height: DOC_REF_TITLE_HEIGHT }}>
      {document && onOpen ? <button type="button" title={title} aria-label={`打开 ${title}`}
        onPointerDown={stop} onDoubleClick={stop} onClick={() => onOpen(card)}>
        <span>{title}</span><ArrowUpRight size={13} aria-hidden />
      </button> : <span title={title}>{title}</span>}
    </div>
    <div className="ink-doc-ref-preview" style={{ height: docRefPreviewHeight({ ...card, ...gesture.preview }) }}
      onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers}>
      {document?.coverDataUrl ? <img src={document.coverDataUrl} alt="" draggable={false}
        style={{ objectFit: card.previewMode === 'fit' ? 'contain' : 'cover' }} /> : <FileText size={24} aria-hidden />}
      {interactive && onUpdate && <button type="button" className="ink-doc-ref-preview-grip"
        title="拖动调节预览高度" aria-label="调节预览高度"
        onPointerDown={(event) => gesture.start(event, 'resize-preview')} {...gesture.handlers} />}
    </div>
  </figure>;
});

const DocumentReferenceList = memo(function DocumentReferenceList({ cards, getZoom, interactive, opacity, selectedIds, onUpdate, onOpen, onGestureActiveChange }: {
  cards: readonly DocRefCard[];
  getZoom: () => number;
  interactive: boolean;
  opacity: number;
  selectedIds?: ReadonlySet<string>;
  onUpdate: Props['onDocRefUpdate'];
  onOpen: Props['onDocRefOpen'];
  onGestureActiveChange?: Props['onGestureActiveChange'];
}) {
  const documents = useInkStore((state) => state.documents);
  const activeDocsById = useMemo(() => {
    const map = new Map<string, InkDocument>();
    for (const doc of documents) {
      if (doc.trashedAt === null) map.set(doc.id, doc);
    }
    return map;
  }, [documents]);
  return <>{cards.map((card) => <DocumentReferenceCard key={card.id} card={card} document={activeDocsById.get(card.docId)}
    getZoom={getZoom} interactive={interactive} selected={selectedIds?.has(card.id)} opacity={opacity}
    onUpdate={onUpdate} onOpen={onOpen} onGestureActiveChange={onGestureActiveChange} />)}</>;
});

export function imageCropStyle(crop: CanvasImage['crop']): CSSProperties | undefined {
  if (!crop || crop.width <= 0 || crop.height <= 0) return undefined;
  return {
    width: `${100 / crop.width}%`,
    height: `${100 / crop.height}%`,
    left: `${-100 * crop.x / crop.width}%`,
    top: `${-100 * crop.y / crop.height}%`,
  };
}

const ImageCard = memo(function ImageCard({ image, getZoom, interactive, opacity, selected, onUpdate, onGestureActiveChange }: {
  image: CanvasImage;
  getZoom: () => number;
  interactive: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: Props['onImageUpdate'];
  onGestureActiveChange?: Props['onGestureActiveChange'];
}) {
  const gesture = useObjectGesture(image.id, image, getZoom, interactive && onUpdate ? (patch) => onUpdate(image.id, patch) : undefined, onGestureActiveChange);
  const imageState = useEntityImageState(image);
  return <figure className="ink-object ink-canvas-image" style={{ ...gesture.style, opacity }} data-interactive={interactive && !!onUpdate}
    data-selected={selected || undefined}
    onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers}
    onDoubleClick={interactive ? stop : undefined}>
    {imageState.status === 'ready' && imageState.url ? <img src={imageState.url} alt="画布图片" draggable={false} style={imageCropStyle(image.crop)} /> :
      <ImageLoadSurface kind="image" status={imageState.status} retry={imageState.retry} />}
  </figure>;
});

function ImageLoadSurface({ kind, status, retry }: {
  kind: 'clip' | 'image';
  status: 'ready' | 'loading' | 'error';
  retry: () => void;
}) {
  if (status === 'error') {
    return <div className="ink-image-state is-error" role="status">
      <ImageIcon size={17} aria-hidden />
      <button type="button" className="ink-image-retry" onPointerDown={stop}
        onClick={(event) => { stop(event); retry(); }}>加载失败 · 点击重试</button>
    </div>;
  }
  return <div className="ink-image-state is-loading" role="status" aria-live="polite" aria-busy="true">
    <ImageIcon size={17} aria-hidden />
    <span>{kind === 'clip' ? '正在加载摘录…' : '正在加载图片…'}</span>
  </div>;
}

export const MarkdownNoteLayer = memo(function MarkdownNoteLayer({ objects, interactive, notesInteractive = interactive, locked = false, readOnly = false, opacity = 1, selectedIds, zoom = 1, paper, onNoteUpdate,
  onNoteDelete, onClipUpdate, onImageUpdate, onClipSource, onDocRefUpdate, onDocRefOpen, editNoteId, onEditNote, onFinishNote, onGestureActiveChange }: Props) {
  const editable = !readOnly && !locked;
  const paperTone = paper ? (isDarkPaper(paper) ? 'dark' : 'light') : undefined;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const getZoom = useCallback(() => zoomRef.current, []);
  return <div className="ink-object-layer">
    {objects.images.map((image) => <ImageCard key={image.id} image={image} getZoom={getZoom} interactive={editable && interactive}
      selected={selectedIds?.has(image.id)} opacity={opacity} onUpdate={onImageUpdate} onGestureActiveChange={onGestureActiveChange} />)}
    {objects.clips.map((clip) => <ClipCard key={clip.id} clip={clip} getZoom={getZoom} interactive={editable && interactive}
      selected={selectedIds?.has(clip.id)} opacity={opacity}
      onUpdate={onClipUpdate} onSource={onClipSource} onGestureActiveChange={onGestureActiveChange} />)}
    {objects.docRefs?.length ? <DocumentReferenceList cards={objects.docRefs} getZoom={getZoom} interactive={editable && interactive}
      selectedIds={selectedIds} opacity={opacity} onUpdate={onDocRefUpdate} onOpen={onDocRefOpen}
      onGestureActiveChange={onGestureActiveChange} /> : null}
    {objects.notes.map((note) => <MarkdownCard key={note.id} note={note} getZoom={getZoom}
      toolbarZoom={editable && editNoteId === note.id ? zoom : undefined} paper={paper} paperTone={paperTone}
      interactive={editable && (notesInteractive || editNoteId === note.id)} edit={editable && editNoteId === note.id} readOnly={readOnly}
      selected={selectedIds?.has(note.id)} opacity={opacity}
      onUpdate={onNoteUpdate} onDelete={onNoteDelete} onEdit={onEditNote} onFinish={onFinishNote}
      onGestureActiveChange={onGestureActiveChange} />)}
  </div>;
});
