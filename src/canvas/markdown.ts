import { loadKatex } from './katexLoader';

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const latexOperators = new Map([
  ['*', '\\cdot '], ['×', '\\times '], ['÷', '\\div '], ['−', '-'], ['%', '\\bmod '],
  ['π', '\\pi '], ['∫', '\\int '], ['²', '^2'], ['³', '^3'], ['≤', '\\le '], ['≥', '\\ge '],
  ['pi', '\\pi '], ['int', '\\int '],
]);

const numericPower = String.raw`\^\s*[+−-]?\s*(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?`;
const uprightFunction = String.raw`(?:sin|cos|tan|sec|csc|cot|arcsin|arccos|arctan|sinh|cosh|tanh|ln|log|exp)`;
const mathTokens = new RegExp([
  String.raw`\\(?:operatorname\*?|text|mathrm)\s*\{[^{}]*\}`,
  String.raw`\\(?:[a-z]+|[^a-z])`,
  String.raw`(?<=[a-z\dπ)\]}])\s*(\*)\s*(?=[a-zπ√(]|\\(?:pi|sqrt|${uprightFunction})\b|\\left\s*\()`,
  String.raw`(?<!\w)sqrt\s*\(|√\s*\(|\^\s*\(`,
  String.raw`${numericPower}(?:\s*${numericPower})*`,
  String.raw`\b(${uprightFunction})\b`,
  String.raw`\bpi\b|\bint(?=\s*_)|[()*×÷−%π∫²³≤≥]`,
].join('|'), 'gi');

export function expressionToLatex(expression: string): string {
  const closingParens: string[] = [];
  return expression.replace(mathTokens, (token, implicitProduct: string | undefined, fn: string | undefined, offset: number) => {
    if (token.startsWith('\\')) return token;
    if (implicitProduct) {
      // An omitted product after a LaTeX control word must leave its name delimited.
      return /\\[a-z]+$/i.test(expression.slice(0, offset)) ? ' ' : '';
    }
    if (fn) return `\\${fn.toLowerCase()}`;
    if (token === ')') return closingParens.pop() ?? token;
    if (token.endsWith('(')) {
      closingParens.push(token === '(' ? ')' : '}');
      if (token.startsWith('^')) return '^{';
      return token === '(' ? token : '\\sqrt{';
    }
    if (token.startsWith('^')) {
      if (/^\^\s*\d$/.test(token)) return token;
      const exponents = token.slice(1).split('^').map((exponent) => exponent.replaceAll('−', '-').trim());
      return `^{${exponents.join('^{')}${'}'.repeat(exponents.length)}`;
    }
    return latexOperators.get(token.toLowerCase()) ?? token;
  });
}

type MarkdownRenderer = (content: string, autoEvaluate?: boolean) => string;

let cachedRenderer: MarkdownRenderer | null = null;
let loadingPromise: Promise<MarkdownRenderer> | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) listener();
}

export function isMarkdownLoaded(): boolean {
  return cachedRenderer !== null;
}

export function subscribeMarkdownLoaded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function loadMarkdown(): Promise<MarkdownRenderer> {
  if (cachedRenderer) return Promise.resolve(cachedRenderer);
  if (!loadingPromise) {
    loadingPromise = Promise.all([
      import('./markdownRuntime'),
      loadKatex(),
    ]).then(([runtime]) => {
      cachedRenderer = runtime.renderMarkdownSync;
      notifyListeners();
      return cachedRenderer;
    }).catch((error) => {
      loadingPromise = null;
      throw error;
    });
  }
  return loadingPromise;
}

export function renderMarkdownFallback(content: string): string {
  if (!content) return '';
  return `<p class="ink-markdown-fallback">${escapeHtml(content).replaceAll('\n', '<br>')}</p>`;
}

export function renderMarkdown(content: string, autoEvaluate = true): string {
  if (!cachedRenderer) {
    void loadMarkdown().catch(() => undefined);
    return renderMarkdownFallback(content);
  }
  return cachedRenderer(content, autoEvaluate);
}

export async function renderMarkdownAsync(content: string, autoEvaluate = true): Promise<string> {
  const render = await loadMarkdown();
  return render(content, autoEvaluate);
}

export function resetMarkdownLoaderForTest() {
  cachedRenderer = null;
  loadingPromise = null;
}
