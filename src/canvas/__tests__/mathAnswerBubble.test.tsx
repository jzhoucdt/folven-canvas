// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, Children, isValidElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import * as handwrittenMath from '../../engine/handwrittenMath';
import { buildAnswerStrokes, detectTrailingEquals } from '../../engine/handwrittenMath';
import { buildMathNoteResult, evaluateMathNote } from '../../engine/mathNotes';
import type { MathResultFormat } from '../../engine/mathNotes';
import { computePointsBBox } from '../../engine/spatialIndex';
import { newDocument } from '../../store/library';
import { resolveMathAutoMode } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import type { BBox, Stroke } from '../../types/ink';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { emptySelection, getSelectionBounds } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import { MathAnswerEditor } from '../MathAnswerEditor';
import { computeMathBubblePosition, createComplexMathFallback, createMathAnswer, MathAnswerConfirmation,
  toggleMathAnswerPreview } from '../mathAnswerBubble';
import type { MathAnswerContext, ResolvedMathAnswer } from '../mathAnswerBubble';
import * as strokeRenderer from '../strokeRenderer';

const target = 'board:math';
const context: MathAnswerContext = {
  expressionBounds: { minX: 0, minY: 0, maxX: 58, maxY: 30 },
  equalsBounds: { minX: 40, minY: 10, maxX: 58, maxY: 18 },
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#573269', size: 2.4, opacity: .8, smoothing: .4 },
  layerId: 'annotation',
  input: [],
};

function answerFor(expression: string, preferredFormat: MathResultFormat) {
  const evaluation = evaluateMathNote(expression);
  if (!evaluation) throw new Error('Test expression did not evaluate');
  return createMathAnswer(context, evaluation, target, preferredFormat);
}

function controls(answer: ResolvedMathAnswer, onToggle = () => {}, onAccept = vi.fn()) {
  return { answer, onToggle, onAccept, onEdit: () => {}, onDismiss: () => {} };
}

function renderConfirmation(answer: ResolvedMathAnswer): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = renderToStaticMarkup(<MathAnswerConfirmation {...controls(answer)} />);
  return template.content;
}

function click(props: Parameters<typeof MathAnswerConfirmation>[0], className: string) {
  for (const child of Children.toArray(MathAnswerConfirmation(props).props.children)) {
    if (isValidElement<{ className: string; onClick(): void }>(child)
      && child.type === 'button' && child.props.className === className) {
      child.props.onClick();
      return;
    }
  }
  throw new Error('Expected the answer control to be rendered');
}

function expectPreview(answer: ResolvedMathAnswer, result: string) {
  const expected = buildAnswerStrokes(result, context.equalsBounds, context.brush, target, context.layerId);
  const geometry = (strokes: Stroke[]) => strokes.map(({ points }) => points.map(({ x, y }) => ({ x, y })));
  expect(answer.result).toBe(result);
  expect(answer.expressionBounds).toEqual(context.expressionBounds);
  expect(geometry(answer.strokes)).toEqual(geometry(expected));
  expect(answer.bounds).toEqual(getSelectionBounds({ ...emptySelection, strokes: expected }));
}

describe('math answer confirmation', () => {
  it('shows a handwritten integral answer and all three confirmation actions', () => {
    const answer = answerFor('∫₀⁶ x² dx =', 'exact');
    expectPreview(answer, '72');
    expect(answer.strokes.length).toBeGreaterThan(0);
    const bubble = renderConfirmation(answer);
    expect(bubble.querySelector('.ink-math-result')?.getAttribute('data-value')).toBe('72');
    expect(bubble.querySelector('.ink-math-accept')).not.toBeNull();
    expect(bubble.querySelector('.ink-math-edit')?.textContent).toBe('编辑');
    expect(bubble.querySelector('.ink-math-dismiss')?.textContent).toBe('×');
  });

  it.each([
    ['1/2 + 1/3 =', 'exact', 'exact', '5/6'],
    ['1/2 + 1/3 =', 'decimal', 'decimal', '0.833333'],
    ['1÷3=', 'exact', 'decimal', '0.333333'],
  ] as const)('opens %s with the %s preference in %s format', (expression, preferred, format, result) => {
    const answer = answerFor(expression, preferred);
    expect(answer.displayFormat).toBe(format);
    expectPreview(answer, result);
    const markup = renderToStaticMarkup(<MathAnswerConfirmation {...controls(answer)} />);
    expect(markup).toContain('S⇔D');
    expect(markup).toContain('aria-pressed="' + (format === 'decimal') + '"');
  });

  it.each([
    [String.raw`\int_1^5 x^2 dx =`, '124/3', '41.333333'],
    ['1/2 + 1/3 =', '5/6', '0.833333'],
    ['1÷3=', '0.333333', '1/3'],
  ])('toggles the text and preview strokes for %s and accepts the active strokes', (expression, first, second) => {
    let answer = answerFor(expression, 'exact');
    const initial = answer;
    const onToggle = () => { answer = toggleMathAnswerPreview(answer, target); };
    const onAccept = vi.fn();
    expectPreview(answer, first);

    click(controls(answer, onToggle, onAccept), 'ink-math-sd');
    expectPreview(answer, second);
    expect(answer.strokes).not.toBe(initial.strokes);
    expect(renderConfirmation(answer).querySelector('.ink-math-result')?.getAttribute('data-value')).toBe(second);
    click(controls(answer, onToggle, onAccept), 'ink-math-accept');
    expect(onAccept).toHaveBeenCalledExactlyOnceWith(answer);
    expect(onAccept.mock.calls[0][0].strokes).toBe(answer.strokes);

    click(controls(answer, onToggle, onAccept), 'ink-math-sd');
    expectPreview(answer, first);
  });

  it('renders the expression and exact result as KaTeX fractions and switches the result to decimal', () => {
    let answer = answerFor(String.raw`\frac{2}{4} =`, 'exact');
    const fractions = renderConfirmation(answer);
    expect(fractions.querySelector('.ink-math-expr .katex mfrac')?.textContent).toBe('24');
    expect(fractions.querySelector('.ink-math-expr .katex-html')?.textContent).not.toContain(String.raw`\frac{2}{4}`);
    expect(fractions.querySelector('.ink-math-result')?.getAttribute('data-value')).toBe('1/2');
    expect(fractions.querySelector('.ink-math-result .katex mfrac')?.textContent).toBe('12');

    const onToggle = () => { answer = toggleMathAnswerPreview(answer, target); };
    click(controls(answer, onToggle), 'ink-math-sd');
    const decimal = renderConfirmation(answer);
    expect(decimal.querySelector('.ink-math-expr .katex mfrac')?.textContent).toBe('24');
    expect(decimal.querySelector('.ink-math-result')?.getAttribute('data-value')).toBe('0.5');
    expect(decimal.querySelector('.ink-math-result .katex mfrac')).toBeNull();
    expect(decimal.querySelector('.ink-math-result .katex-html')?.textContent).toBe('0.5');
  });

  it('typesets upright trigonometric functions in the expression and a plain-text result', () => {
    const expression = '-34*cos(6) + 12*sin(6) - 2';
    const evaluation = buildMathNoteResult({ expression, exactText: expression });
    const bubble = renderConfirmation(createMathAnswer(context, evaluation, target, 'exact'));
    for (const selector of ['.ink-math-expr', '.ink-math-result']) {
      const math = bubble.querySelector(`${selector} .katex`);
      expect(math?.querySelector('annotation')?.textContent).toBe(String.raw`-34\cos(6) + 12\sin(6) - 2`);
      expect(Array.from(math!.querySelectorAll('.katex-html .mop'), (operator) => operator.textContent)).toEqual(['cos', 'sin']);
      expect(math?.querySelector('.katex-html')?.textContent).not.toContain('*');
    }
  });

  it('places the format control between the answer and the action buttons', () => {
    const answer = answerFor('2÷4=', 'exact');
    const markup = renderToStaticMarkup(<MathAnswerConfirmation {...controls(answer)} />);
    expect(markup).toMatch(/ink-math-answer-text.*ink-math-sd.*ink-math-accept.*ink-math-edit.*忽略答案/);
  });

  it('hides the format control for an integer with no alternate representation', () => {
    const answer = answerFor('4÷2=', 'decimal');
    expectPreview(answer, '2');
    expect(toggleMathAnswerPreview(answer, target)).toBe(answer);
    expect(renderToStaticMarkup(<MathAnswerConfirmation {...controls(answer)} />)).not.toContain('ink-math-sd');
  });

  it.each([
    [true, String.raw`\int_{0}^{5} x`, '暂无法求值'],
    [false, undefined, '检测到复杂公式 · 请启动本地 OCR/Pix2Text 或点击编辑输入'],
  ] as const)('shows the corresponding fallback message and editor input when OCR availability is %s',
    (ocrAvailable, recognizedExpression, message) => {
      const answer = createComplexMathFallback(context, ocrAvailable, recognizedExpression);
      const markup = renderToStaticMarkup(<MathAnswerConfirmation {...controls(answerFor('2+3=', 'exact'))} answer={answer} />);
      expect(markup).toContain(message);
      expect(markup).not.toContain('ink-math-accept');
      if (recognizedExpression) {
        expect(markup).toContain('ink-math-expr');
        expect(markup).toContain('ink-math-fallback-status');
      }
      expect(answer.recognizedExpression).toBe(recognizedExpression);
      const editor = renderToStaticMarkup(<MathAnswerEditor expression={answer.recognizedExpression ?? ''} onResolve={() => {}} />);
      expect(editor).toContain(`value="${recognizedExpression ?? ''}"`);
    });

  it('renders SymPy trig results with upright functions and no raw multiplication asterisks in the bubble', () => {
    const exactText = '5*sin(5)*cos(5)/2 - 6*cos(5)**2 - 1/4 + 25*sin(5)**2/4';
    const evaluation = {
      expression: String.raw`\int_{0}^{5} x^{2} \sin x \cos x dx`,
      resultText: exactText,
      resultLatex: exactText.replaceAll('**', '^'),
      exactText,
      exactLatex: exactText.replaceAll('**', '^'),
      decimalText: '4.334287',
      hasAlternateFormat: true,
      defaultFormat: 'exact' as const,
    };
    const answer = createMathAnswer(context, evaluation, 'board:math', 'exact');
    const markup = renderToStaticMarkup(<MathAnswerConfirmation {...controls(answer)} />);
    const resultMarkup = (markup.split('class="ink-math-result"')[1] ?? '').replace(/ data-value="[^"]*"/, '');
    expect(answer.strokes.length).toBeGreaterThan(0);
    expect(resultMarkup).toContain('katex');
    expect(resultMarkup).toContain('\\sin');
    expect(resultMarkup).toContain('\\cos');
    expect(resultMarkup).not.toContain('*');
  });
});

describe('math answer bubble positioning', () => {
  const expressionBounds: BBox = { minX: 20, minY: 80, maxX: 210, maxY: 260 };
  const equalsBounds: BBox = { minX: 180, minY: 150, maxX: 210, maxY: 180 };
  const answerBounds: BBox = { minX: 220, minY: 62, maxX: 330, maxY: 285 };
  const camera = { x: 0, y: 0, zoom: 1 };
  const viewport = { width: 650, height: 480 };
  const bubbleWidth = 280;
  const bubbleHeight = 40;
  const input = { expressionBounds, equalsBounds, camera, viewport, bubbleWidth, bubbleHeight };

  function expectNoOverlap(position: ReturnType<typeof computeMathBubblePosition>, bounds: BBox) {
    const minY = position.top - (position.placement === 'right' ? bubbleHeight / 2 :
      position.placement === 'above' ? bubbleHeight : 0);
    expect(position.left >= bounds.maxX || position.left + bubbleWidth <= bounds.minX ||
      minY >= bounds.maxY || minY + bubbleHeight <= bounds.minY).toBe(true);
  }

  it('places a fallback beside the equals sign once 260px of space is available', () => {
    const position = computeMathBubblePosition({ ...input, kind: 'complex-fallback', viewport: { ...viewport, width: 482 } });
    expect(position).toEqual({ left: 222, top: 165, placement: 'right' });
    expectNoOverlap(position, expressionBounds);
  });

  it('places a fallback over the entire formula when space on the right is limited', () => {
    const position = computeMathBubblePosition({ ...input, kind: 'complex-fallback', viewport: { ...viewport, width: 350 } });
    expect(position).toEqual({ left: 62, top: 70, placement: 'above' });
    expectNoOverlap(position, expressionBounds);
  });

  it('places a fallback below the entire formula when the right and top edges are close', () => {
    const position = computeMathBubblePosition({ ...input, kind: 'complex-fallback',
      viewport: { ...viewport, width: 350 }, camera: { ...camera, y: -64 } });
    expect(position).toEqual({ left: 62, top: 206, placement: 'below' });
    expectNoOverlap(position, { ...expressionBounds, minY: 16, maxY: 196 });
  });

  it('places a resolved bubble above both the expression and handwritten answer', () => {
    const position = computeMathBubblePosition({ ...input, kind: 'resolved', answerBounds });
    expect(position).toEqual({ left: 218, top: 52, placement: 'above' });
    expectNoOverlap(position, expressionBounds);
    expectNoOverlap(position, answerBounds);
  });

  it('accounts for pan and zoom when a resolved bubble needs to go below the answer', () => {
    const position = computeMathBubblePosition({ ...input, kind: 'resolved', answerBounds,
      viewport: { width: viewport.width }, camera: { x: 20, y: -90, zoom: 2 } });
    expect(position).toEqual({ left: 362, top: 490, placement: 'below' });
    expectNoOverlap(position, { minX: 60, minY: 70, maxX: 440, maxY: 430 });
    expectNoOverlap(position, { minX: 460, minY: 34, maxX: 680, maxY: 480 });
  });

  it('clamps a below placement to the bottom viewport margin', () => {
    const position = computeMathBubblePosition({ ...input, kind: 'resolved', answerBounds, camera: { x: 20, y: -90, zoom: 2 } });
    expect(position).toEqual({ left: 362, top: 432, placement: 'below' });
    expect(position.top + bubbleHeight).toBe(viewport.height - 8);
  });

  it('avoids the right side when part of the expression extends past the equals sign', () => {
    const bounds = { ...expressionBounds, maxX: 260 };
    const position = computeMathBubblePosition({ ...input, kind: 'complex-fallback', expressionBounds: bounds });
    expect(position).toEqual({ left: 218, top: 70, placement: 'above' });
    expectNoOverlap(position, bounds);
  });
});

describe('math mode UX and integral eval handling', () => {
  it('renders recognized expression with KaTeX and correct fallback status for indefinite integrals', () => {
    const answer = createComplexMathFallback(context, true, String.raw`\int \sin(x^2) dx`);
    const markup = renderToStaticMarkup(<MathAnswerConfirmation {...controls(answerFor('2+3=', 'exact'))} answer={answer} />);
    expect(markup).toContain('暂无法求值');
    expect(markup).not.toContain('未识别出完整算式');
    expect(markup).toContain('katex');
    expect(markup).toContain(String.raw`\int`);
    expect(markup).toContain('>编辑<');
    expect(markup).toContain('>×<');
  });

  it('renders fallback for unrecognized expression without recognized LaTeX', () => {
    const answer = createComplexMathFallback(context, true, undefined);
    const markup = renderToStaticMarkup(<MathAnswerConfirmation {...controls(answerFor('2+3=', 'exact'))} answer={answer} />);
    expect(markup).toContain('未识别出完整算式');
    expect(markup).not.toContain('暂无法求值');
    expect(markup).not.toContain('katex');
  });

  it('resolves math auto mode from explicit mathAutoMode or legacy mathAutoEval', () => {
    expect(resolveMathAutoMode({ mathAutoMode: 'silent-suggest', mathAutoEval: true })).toBe('silent-suggest');
    expect(resolveMathAutoMode({ mathAutoMode: 'off', mathAutoEval: false })).toBe('off');
    expect(resolveMathAutoMode({ mathAutoMode: 'always', mathAutoEval: true })).toBe('always');
    expect(resolveMathAutoMode({ mathAutoMode: undefined as any, mathAutoEval: false })).toBe('off');
    expect(resolveMathAutoMode({ mathAutoMode: undefined as any, mathAutoEval: true })).toBe('silent-suggest');
  });
});

describe('inline math actions on the canvas', () => {
  const board = newDocument('board', 'Math actions', 'math');
  const noop = () => undefined;
  let mount: HTMLDivElement;
  let root: Root;
  let canvas: HTMLElement;
  let timestamp: number;
  const currentStrokes = () => useInkStore.getState().strokesByTarget[target];

  function handwrittenStroke(id: string, coordinates: [number, number][]): Stroke {
    const points = coordinates.map(([x, y], timestamp) => ({ x, y, pressure: .22, timestamp, tiltX: 0, tiltY: 0 }));
    return { id, targetId: target, layerId: 'tool:gel', brush: context.brush, points, bbox: computePointsBBox(points),
      pointerType: 'pen', cluster_id: null, createdAt: 0, updatedAt: 0, dirty: true };
  }

  function pointer(type: string, x: number, y: number) {
    const event = new PointerEvent(type, {
      pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      pressure: .5, bubbles: true, cancelable: true,
    });
    Object.defineProperty(event, 'timeStamp', { value: timestamp += 16 });
    canvas.dispatchEvent(event);
  }

  function writeLine(fromX: number, toX: number, y: number) {
    pointer('pointerdown', fromX, y);
    pointer('pointermove', toX, y);
    pointer('pointerup', toX, y);
  }

  async function suggest() {
    await act(() => writeLine(54, 72, 16));
    vi.mocked(strokeRenderer.drawStroke).mockClear();
    await act(() => vi.advanceTimersByTimeAsync(450));
    const trigger = mount.querySelector<HTMLButtonElement>('button[data-math-state="trigger"]');
    expect(trigger).not.toBeNull();
    return trigger!;
  }

  function action(label: string) {
    const button = mount.querySelector<HTMLButtonElement>(`[data-math-state="committed"] button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    return button!;
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.classList.contains('ink-active-canvas')
        ? { canvas: this, resetTransform: noop, clearRect: noop, setTransform: noop }
        : null;
    } as HTMLCanvasElement['getContext']);
    vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(noop);
    vi.spyOn(handwrittenMath, 'resolveHandwrittenMathPipeline').mockResolvedValue({
      answer: evaluateMathNote('1/2 + 1/3 ='), complexFallback: false, ocrAvailable: false,
    });
    await inkDb.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const state = useInkStore.getInitialState();
    useInkStore.setState({ ...state, documents: [board], activeTabId: board.id, activeTool: 'gel', activeBrushPreset: context.brush,
      workspaceSettings: { ...state.workspaceSettings, autoLearnHandwriting: false, mathResultFormat: 'exact' },
      strokesByTarget: { [target]: [
        handwrittenStroke('first-one', [[12, 1], [10, 24]]),
        handwrittenStroke('plus-bar', [[20, 12], [35, 12]]),
        handwrittenStroke('plus-stem', [[27, 4], [27, 20]]),
        handwrittenStroke('second-one', [[47, 1], [45, 24]]),
        handwrittenStroke('upper-equals', [[54, 8], [72, 8]]),
      ] },
    }, true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <InkCanvas targetId={target} zoom={1} />
    </CanvasInteractionProvider>));
    canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    timestamp = 0;
  });

  afterEach(async () => {
    await act(() => root.unmount());
    vi.useRealTimers();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps the result out of the markup and only paints a ghost while hovered or focused', async () => {
    const trigger = await suggest();
    expect(trigger.classList.contains('ink-math-micro-trigger')).toBe(true);
    expect(trigger.getAttribute('aria-label')).toBe('填入结果');
    expect(trigger.title).toBe('填入结果');
    expect(mount.innerHTML).not.toContain('5/6');
    expect(mount.querySelector('.ink-math-result')).toBeNull();
    expect(strokeRenderer.drawStroke).not.toHaveBeenCalled();

    await act(() => trigger.dispatchEvent(new PointerEvent('pointerover', { pointerType: 'pen', bubbles: true })));
    expect(strokeRenderer.drawStroke).toHaveBeenCalled();
    await act(() => trigger.dispatchEvent(new PointerEvent('pointerout', { pointerType: 'pen', bubbles: true })));
    vi.mocked(strokeRenderer.drawStroke).mockClear();
    await act(() => trigger.focus());
    expect(strokeRenderer.drawStroke).toHaveBeenCalled();
    expect(currentStrokes()).toHaveLength(6);
    expect(mount.innerHTML).not.toContain('5/6');
  });

  it.each(['write', 'Escape'])('dismisses an ignored suggestion on %s without accepting any answer strokes', async (action) => {
    await suggest();
    const before = currentStrokes();
    await act(() => {
      if (action === 'write') writeLine(160, 185, 60);
      else canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(mount.querySelector('[data-math-state]')).toBeNull();
    expect(currentStrokes().slice(0, before.length)).toEqual(before);
    expect(currentStrokes()).toHaveLength(before.length + (action === 'write' ? 1 : 0));
  });

  it('commits inline with the source brush and baseline, swaps format, edits, and removes only the answer on undo', async () => {
    const trigger = await suggest();
    const original = currentStrokes();
    const priorHistory = useInkStore.getState().undoByTarget[target]?.length ?? 0;
    const equals = detectTrailingEquals(original, original.at(-1)!.id)!;
    const expressionStrokes = vi.mocked(handwrittenMath.resolveHandwrittenMathPipeline).mock.calls[0][0].strokes;
    const expected = buildAnswerStrokes('5/6', equals, original.at(-1)!.brush, target, 'tool:gel', {
      expressionStrokes, seed: '1/2+1/3=5/6',
    });
    await act(() => trigger.click());
    const accepted = currentStrokes().slice(original.length);
    expect(useInkStore.getState().undoByTarget[target]).toHaveLength(priorHistory + 1);
    expect(accepted).toHaveLength(expected.length);
    expect(accepted.every(({ brush }) => brush.color === context.brush.color && brush.size === context.brush.size)).toBe(true);
    expect(getSelectionBounds({ ...emptySelection, strokes: accepted })?.minX).toBeGreaterThan(equals.maxX);
    expect(getSelectionBounds({ ...emptySelection, strokes: accepted })?.maxY)
      .toBeCloseTo(getSelectionBounds({ ...emptySelection, strokes: expected })!.maxY, 0);
    expect(mount.querySelector('[data-math-state="trigger"]')).toBeNull();
    expect(action('忽略答案')).toBeTruthy();
    const toggle = action('切换分数与小数格式');
    await act(() => toggle.click());
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(currentStrokes().slice(original.length).map(({ id }) => id))
      .not.toContain(accepted[0].id);

    const decimalIds = currentStrokes().slice(original.length).map(({ id }) => id);
    await act(() => action('编辑算式').click());
    const editor = mount.querySelector<HTMLInputElement>('[data-math-state="committed"] input[aria-label="算式"]')!;
    expect(editor).not.toBeNull();
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(editor, '2+3=');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = editor.form!;
    await act(() => form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true })));
    const edited = currentStrokes().slice(original.length);
    expect(edited.length).toBeGreaterThan(0);
    expect(edited.some(({ id }) => decimalIds.includes(id))).toBe(false);
    expect(mount.querySelector('.ink-math-sd')).toBeNull();
    await act(() => action('撤销填入结果').click());
    expect(currentStrokes()).toEqual(original);
    expect(mount.querySelector('[data-math-state]')).toBeNull();
  });

  it('removes only the committed note when a result cannot be drawn with handwritten glyphs', async () => {
    const exactText = String.raw`\alpha`;
    vi.mocked(handwrittenMath.resolveHandwrittenMathPipeline).mockResolvedValueOnce({
      answer: buildMathNoteResult({ expression: '1+1', exactText }), complexFallback: false, ocrAvailable: false,
    });
    const trigger = await suggest();
    const original = currentStrokes();
    expect(mount.innerHTML).not.toContain(exactText);
    await act(() => trigger.click());
    expect(useInkStore.getState().notesByTarget[target]?.map(({ content }) => content)).toEqual([exactText]);
    expect(currentStrokes()).toEqual(original);
    await act(() => action('撤销填入结果').click());
    expect(useInkStore.getState().notesByTarget[target] ?? []).toEqual([]);
    expect(currentStrokes()).toEqual(original);
  });

  it.each(['write', 'Escape', 'dismiss'])('keeps committed ink when the action pill closes on %s', async (actionName) => {
    const trigger = await suggest();
    await act(() => trigger.click());
    const committed = currentStrokes();
    await act(() => {
      if (actionName === 'write') writeLine(240, 260, 70);
      else if (actionName === 'dismiss') action('忽略答案').click();
      else canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(mount.querySelector('[data-math-state]')).toBeNull();
    expect(currentStrokes().slice(0, committed.length)).toEqual(committed);
  });
});
