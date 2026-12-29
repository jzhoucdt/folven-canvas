// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

const { convertToHtml } = vi.hoisted(() => ({ convertToHtml: vi.fn() }));

vi.mock('mammoth', () => ({
  default: {
    convertToHtml,
    images: { imgElement: (convert: unknown) => convert },
  },
}));

const originalSegmenter = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');

afterEach(() => {
  if (originalSegmenter) Object.defineProperty(Intl, 'Segmenter', originalSegmenter);
  else Reflect.deleteProperty(Intl, 'Segmenter');
  if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
  vi.resetModules();
});

it('imports and paginates without Intl.Segmenter', async () => {
  Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true });
  // Simulate a page height budget that requires splitting both paragraphs.
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent.length * 15;
    },
  });

  const sentence = Array.from({ length: 30 }, (_, index) => `word${index}`).join(' ');
  const unbroken = 'a'.repeat(160);
  convertToHtml.mockResolvedValue({ value: `<p>${sentence}</p><p>${unbroken}</p>`, messages: [] });

  const { convertDocx, DOCX_PAGE_HEIGHT } = await import('../docxConverter');
  const { pages } = await convertDocx(new Uint8Array([1, 2, 3]));
  const pageTexts = pages.map((html) => {
    const page = document.createElement('div');
    page.innerHTML = html;
    expect(page.scrollHeight).toBeLessThanOrEqual(DOCX_PAGE_HEIGHT);
    return page.textContent;
  });

  expect(pages.length).toBeGreaterThan(2);
  expect(pageTexts.join('')).toBe(sentence + unbroken);
});
