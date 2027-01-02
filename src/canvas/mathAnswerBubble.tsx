import { Check, Pencil, Sparkles, Undo2 } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { buildAnswerStrokes } from '../engine/handwrittenMath';
import { getCachedPersonalGlyphBank } from '../engine/personalGlyphBank';
import { formatMathResultForDisplay, resolveMathResultFormat } from '../engine/mathNotes';
import type { MathNoteResult, MathResultFormat } from '../engine/mathNotes';
import type { BBox, BrushPreset, CanvasTargetId, LayerId, Stroke } from '../types/ink';
import { emptySelection, getSelectionBounds, screen } from './geometry';
import type { Camera } from './geometry';
import { isKatexLoaded, loadKatex, renderKatexToString, subscribeKatexLoaded } from './katexLoader';
import { expressionToLatex } from './markdown';

export type MathAnswerContext = {
  expressionBounds: BBox;
  equalsBounds: BBox;
  brush: BrushPreset;
  layerId: LayerId;
  input: readonly Stroke[];
  expressionStrokes?: readonly Stroke[];
};
type MathEvaluation = MathNoteResult & { displayFormat: MathResultFormat; result: string };
export type MathAnswerOutputIds = { strokeIds: readonly string[]; noteId?: string };
export type ResolvedMathAnswer = MathAnswerContext & MathEvaluation & {
  kind: 'resolved';
  strokes: Stroke[];
  bounds: BBox;
  committed?: MathAnswerOutputIds;
};
type ComplexMathFallback = MathAnswerContext & { kind: 'complex-fallback'; message: string; recognizedExpression?: string; evalStatus?: string; evalError?: string | null; source?: 'auto' | 'manual' };
export type MathAnswer = ResolvedMathAnswer | ComplexMathFallback;

export function createComplexMathFallback(
  context: MathAnswerContext,
  ocrAvailable: boolean,
  recognizedExpression?: string,
  evalStatus?: string,
  evalError?: string | null,
): ComplexMathFallback {
  let message: string;

  if (recognizedExpression) {
    // OCR recognized a formula but couldn't evaluate it
    if (evalStatus === 'timeout') {
      message = '求值超时';
    } else if (evalStatus === 'syntax_error' || evalStatus === 'parse_error') {
      message = '式子不完整或有语法歧义';
    } else if (evalError && evalError.length <= 24) {
      message = evalError;
    } else {
      message = '暂无法求值';
    }
  } else {
    // OCR failed or no formula recognized
    message = ocrAvailable ? '未识别出完整算式 · 点击编辑' : '检测到复杂公式 · 请启动本地 OCR/Pix2Text 或点击编辑输入';
  }

  return { ...context, kind: 'complex-fallback', message, recognizedExpression, evalStatus, evalError };
}

interface MathBubblePositionInput {
  kind: MathAnswer['kind'];
  expressionBounds: BBox;
  equalsBounds: BBox;
  answerBounds?: BBox;
  camera: Camera;
  viewport: { width: number; height?: number };
  bubbleWidth: number;
  bubbleHeight?: number;
  anchorToAnswer?: boolean;
}

function screenBounds(bounds: BBox, camera: Camera): BBox {
  const min = screen({ x: bounds.minX, y: bounds.minY }, camera);
  const max = screen({ x: bounds.maxX, y: bounds.maxY }, camera);
  return { minX: min.x, minY: min.y, maxX: max.x, maxY: max.y };
}

export function computeMathBubblePosition({ kind, expressionBounds, equalsBounds, answerBounds, camera, viewport,
  bubbleWidth, bubbleHeight = 40, anchorToAnswer }: MathBubblePositionInput): { left: number; top: number; placement: 'right' | 'above' | 'below' } {
  const expression = screenBounds(expressionBounds, camera);
  const equals = screenBounds(equalsBounds, camera);
  const right = equals.maxX + 12;
  if (kind === 'complex-fallback' && right >= expression.maxX && viewport.width - right >= Math.min(bubbleWidth, 260)) {
    return { left: right, top: (equals.minY + equals.maxY) / 2, placement: 'right' };
  }

  const answer = kind === 'resolved' && answerBounds ? screenBounds(answerBounds, camera) : expression;
  const anchorX = anchorToAnswer ? answer.maxX : equals.maxX;
  const left = Math.max(8, Math.min(anchorX + 8, viewport.width - bubbleWidth - 8));
  const above = Math.min(expression.minY, answer.minY) - 10;
  if (above >= bubbleHeight + 8) return { left, top: above, placement: 'above' };
  const below = Math.max(expression.maxY, answer.maxY) + 10;
  const top = viewport.height === undefined ? below : Math.min(Math.max(8, viewport.height - bubbleHeight - 8), below);
  return { left, top, placement: 'below' };
}

function mathAnswerPreview(evaluation: MathNoteResult, displayFormat: MathResultFormat, context: MathAnswerContext,
  targetId: CanvasTargetId): ResolvedMathAnswer {
  const { equalsBounds, expressionBounds, brush, layerId, input, expressionStrokes } = context;
  const result = formatMathResultForDisplay(evaluation, displayFormat).text;
  const strokes = buildAnswerStrokes(result, equalsBounds, brush, targetId, layerId, {
    expressionStrokes, personalGlyphs: getCachedPersonalGlyphBank(), seed: `${evaluation.expression}=${result}`,
  });
  const bounds = getSelectionBounds({ ...emptySelection, strokes }) ?? equalsBounds;
  return { ...evaluation, kind: 'resolved', equalsBounds, expressionBounds, brush, layerId, input, expressionStrokes,
    displayFormat, result, strokes, bounds };
}

export function createMathAnswer(context: MathAnswerContext, evaluation: MathNoteResult, targetId: CanvasTargetId,
  preferredFormat: MathResultFormat): ResolvedMathAnswer {
  return mathAnswerPreview(evaluation, resolveMathResultFormat(evaluation, preferredFormat), context, targetId);
}

export function toggleMathAnswerPreview(answer: ResolvedMathAnswer, targetId: CanvasTargetId): ResolvedMathAnswer {
  if (!answer.hasAlternateFormat) return answer;
  return mathAnswerPreview(answer, answer.displayFormat === 'exact' ? 'decimal' : 'exact', answer, targetId);
}

export function DismissMathAnswerButton({ onDismiss }: { onDismiss(): void }) {
  return <button type="button" className="ink-math-dismiss" aria-label="忽略答案" title="忽略答案" onClick={onDismiss}>×</button>;
}

export function MathAnswerMicroTrigger({ position, onAccept, onPreviewChange }: {
  position: ReturnType<typeof computeMathBubblePosition>;
  onAccept(): void;
  onPreviewChange(visible: boolean): void;
}) {
  const hovered = useRef(false);
  const focused = useRef(false);
  function updatePreview() {
    onPreviewChange(hovered.current || focused.current);
  }
  return <button type="button"
    className="lg-control ink-canvas-pill ink-math-answer ink-math-micro-trigger ink-math-accept"
    aria-label="填入结果" title="填入结果" data-math-state="trigger" data-placement={position.placement}
    style={{ left: position.left, top: position.top }} onClick={onAccept}
    onPointerDown={(event) => event.stopPropagation()}
    onPointerEnter={(event) => { hovered.current = event.pointerType !== 'touch'; updatePreview(); }}
    onPointerLeave={() => { hovered.current = false; updatePreview(); }}
    onFocus={() => { focused.current = true; updatePreview(); }}
    onBlur={() => { focused.current = false; updatePreview(); }}>
    <span aria-hidden="true">=</span><Sparkles size={10} strokeWidth={1.5} aria-hidden="true" />
  </button>;
}

export function MathAnswerPostCommit({ answer, onUndo, onToggle, onEdit, onDismiss }: {
  answer: ResolvedMathAnswer;
  onUndo(): void;
  onToggle(): void;
  onEdit(): void;
  onDismiss(): void;
}) {
  return <>
    <button type="button" className="ink-math-undo" aria-label="撤销填入结果" title="撤销填入结果" onClick={onUndo}>
      <Undo2 size={13} strokeWidth={1.5} aria-hidden="true" />
    </button>
    {answer.hasAlternateFormat && mathAnswerFormatButton(answer, onToggle)}
    <button type="button" className="ink-math-edit" aria-label="编辑算式" title="编辑算式" onClick={onEdit}>
      <Pencil size={12} strokeWidth={1.5} aria-hidden="true" />
    </button>
    <DismissMathAnswerButton onDismiss={onDismiss} />
  </>;
}

function mathAnswerFormatButton(answer: ResolvedMathAnswer, onToggle: () => void) {
  return <button type="button" className="ink-math-sd"
    aria-label="切换分数与小数格式" aria-pressed={answer.displayFormat === 'decimal'}
    title={answer.displayFormat === 'exact' ? '切换为小数 (S⇔D)' : '切换为精确分数 (S⇔D)'}
    onClick={onToggle}>S⇔D</button>;
}

const katexOptions = { throwOnError: false, trust: false };

function KatexSpan({ className, latex, fallback, dataValue }: {
  className: string;
  latex: string;
  fallback: string;
  dataValue?: string;
}) {
  const katexReady = useSyncExternalStore(subscribeKatexLoaded, isKatexLoaded, isKatexLoaded);
  const html = katexReady ? renderKatexToString(latex, katexOptions) : null;
  useEffect(() => {
    if (!katexReady) void loadKatex().catch(() => undefined);
  }, [katexReady]);
  if (html === null) return <span className={className} data-value={dataValue}>{fallback}</span>;
  return <span className={className} data-value={dataValue} dangerouslySetInnerHTML={{ __html: html }} />;
}

function mathAnswerResultLatex(answer: ResolvedMathAnswer): { latex: string; fallback: string } {
  const { text, latex } = formatMathResultForDisplay(answer, answer.displayFormat);
  return { latex: expressionToLatex(latex || text), fallback: text };
}

export function MathAnswerConfirmation({ answer, onToggle, onAccept, onEdit, onDismiss }: {
  answer: MathAnswer;
  onToggle(): void;
  onAccept(answer: ResolvedMathAnswer): void;
  onEdit(): void;
  onDismiss(): void;
}) {
  const resolved = answer.kind === 'resolved';
  const result = resolved ? mathAnswerResultLatex(answer) : null;
  return <>
    {resolved && result ? <span className="ink-math-answer-text">
      <KatexSpan className="ink-math-expr" latex={expressionToLatex(answer.expression)} fallback={answer.expression} />
      <span className="ink-math-eq">=</span>
      <KatexSpan className="ink-math-result" latex={result.latex} fallback={result.fallback} dataValue={answer.result} />
    </span> : <span className="ink-math-answer-text ink-math-fallback-msg">
      {!resolved && answer.recognizedExpression ? <>
        <KatexSpan className="ink-math-expr" latex={expressionToLatex(answer.recognizedExpression)}
          fallback={answer.recognizedExpression} />
        <span className="ink-math-fallback-status">{answer.message}</span>
      </> : !resolved ? answer.message : null}
    </span>}
    {resolved && answer.hasAlternateFormat && mathAnswerFormatButton(answer, onToggle)}
    {resolved && <button type="button" className="ink-math-accept" aria-label="接受答案" title="接受答案"
      onClick={() => onAccept(answer)}><Check size={15} strokeWidth={1.5} aria-hidden="true" /></button>}
    <button type="button" className="ink-math-edit" onClick={onEdit}>
      <Pencil size={12} strokeWidth={1.5} aria-hidden="true" />编辑
    </button>
    <DismissMathAnswerButton onDismiss={onDismiss} />
  </>;
}
