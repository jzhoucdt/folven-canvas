// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MathPreview } from '../../blocknote/BlockPreview';
import { evaluateMathNote } from '../../engine/mathNotes';
import { isKatexLoaded, loadKatex, resetKatexLoaderForTest } from '../katexLoader';
import { isMarkdownLoaded, loadMarkdown, renderMarkdown, resetMarkdownLoaderForTest } from '../markdown';
import { createMathAnswer, MathAnswerConfirmation } from '../mathAnswerBubble';

describe('on-demand KaTeX and Markdown loading', () => {
  afterEach(async () => {
    cleanup();
    await Promise.all([loadKatex(), loadMarkdown()]);
  });

  it('renders safe escaped fallback HTML for renderMarkdown before the chunk loads, then upgrades once loaded', async () => {
    resetMarkdownLoaderForTest();
    resetKatexLoaderForTest();
    expect(isMarkdownLoaded()).toBe(false);

    const fallback = renderMarkdown('**Hello** <script>alert(1)</script>\n$x^2$');
    expect(fallback).toContain('ink-markdown-fallback');
    expect(fallback).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(fallback).not.toContain('<script>');

    await loadMarkdown();
    expect(isMarkdownLoaded()).toBe(true);
    expect(isKatexLoaded()).toBe(true);

    const rendered = renderMarkdown('**Hello** $x^2$');
    expect(rendered).toContain('<strong>Hello</strong>');
    expect(rendered).toContain('class="katex"');
  });

  it('renders plain-text fallback in MathPreview before KaTeX loads and upgrades automatically', async () => {
    resetKatexLoaderForTest();
    expect(isKatexLoaded()).toBe(false);

    const { container } = render(<MathPreview text={String.raw`\frac{1}{2}`} />);
    expect(container.querySelector('.block-equation')?.textContent).toContain(String.raw`\frac{1}{2}`);

    await waitFor(() => {
      expect(container.querySelector('.block-equation .katex')).toBeTruthy();
    });
  });

  it('renders plain-text fallback in MathAnswerConfirmation before KaTeX loads and upgrades automatically', async () => {
    resetKatexLoaderForTest();
    expect(isKatexLoaded()).toBe(false);

    const evaluation = evaluateMathNote('1/2 + 1/3 =')!;
    const answer = createMathAnswer({
      expressionBounds: { minX: 0, minY: 0, maxX: 50, maxY: 20 },
      equalsBounds: { minX: 40, minY: 5, maxX: 50, maxY: 15 },
      brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#000', size: 2, opacity: 1, smoothing: 0.4 },
      layerId: 'annotation',
      input: [],
    }, evaluation, 'board:lazy', 'exact');

    const { container } = render(
      <MathAnswerConfirmation
        answer={answer}
        onToggle={() => {}}
        onAccept={() => {}}
        onEdit={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(container.querySelector('.ink-math-result')?.getAttribute('data-value')).toBe('5/6');

    await waitFor(() => {
      expect(container.querySelector('.ink-math-result .katex')).toBeTruthy();
    });
  });
});
