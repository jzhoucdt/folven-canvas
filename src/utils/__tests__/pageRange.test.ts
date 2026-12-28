import { describe, expect, it } from 'vitest';
import { parsePageRange as parseExportModalPageRange } from '../../components/ExportModal';
import { parsePageRange, type PageRangeParseOptions } from '../pageRange';

const baseOptions: PageRangeParseOptions = {
  separator: ',',
  dash: /-/,
  bounds: 'clip',
  reversed: 'skip',
  invalidToken: 'skip',
};

describe('parsePageRange (shared utility)', () => {
  describe('tokenization, sorting, and deduplication', () => {
    it('parses single pages and inclusive ranges into sorted unique page numbers', () => {
      expect(parsePageRange('7, 2-4, 3, 1, 4-5', 10, baseOptions)).toEqual({
        pages: [1, 2, 3, 4, 5, 7],
      });
    });

    it('supports custom separator patterns including full-width commas and whitespace', () => {
      expect(
        parsePageRange('1，3 5-6,  8', 10, {
          ...baseOptions,
          separator: /[,，\s]+/,
        }),
      ).toEqual({ pages: [1, 3, 5, 6, 8] });
    });

    it('supports custom dash patterns as RegExp or string', () => {
      expect(
        parsePageRange('1-2, 4–5, 7~8', 10, {
          ...baseOptions,
          dash: /[-–~]/,
        }),
      ).toEqual({ pages: [1, 2, 4, 5, 7, 8] });

      expect(
        parsePageRange('2..4, 6', 10, {
          ...baseOptions,
          dash: '\\.\\.',
        }),
      ).toEqual({ pages: [2, 3, 4, 6] });
    });

    it('returns empty pages for empty or whitespace-only inputs', () => {
      expect(parsePageRange('', 10, baseOptions)).toEqual({ pages: [] });
      expect(parsePageRange('   ,  , ', 10, baseOptions)).toEqual({ pages: [] });
      expect(
        parsePageRange('   ', 10, {
          ...baseOptions,
          bounds: 'strict',
          reversed: 'error',
          invalidToken: 'error',
        }),
      ).toEqual({ pages: [] });
    });
  });

  describe('zero and invalid total pages', () => {
    it('returns empty pages for total <= 0 or non-integer totals in clip and clamp modes', () => {
      for (const bounds of ['clip', 'clamp'] as const) {
        for (const total of [0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          expect(parsePageRange('1-3', total, { ...baseOptions, bounds })).toEqual({ pages: [] });
        }
      }
    });

    it('validates syntax and lower bounds without upper-bound errors when total <= 0 in strict mode', () => {
      const strictOpts: PageRangeParseOptions = {
        ...baseOptions,
        bounds: 'strict',
        reversed: 'error',
        invalidToken: 'error',
      };
      expect(parsePageRange('1-3, 10', 0, strictOpts)).toEqual({ pages: [1, 2, 3, 10] });
      expect(parsePageRange('0-3', 0, strictOpts)).toEqual({
        pages: [],
        error: 'Invalid page range: "0-3"',
      });
      expect(parsePageRange('5-2', 0, strictOpts)).toEqual({
        pages: [],
        error: 'Invalid page range: "5-2"',
      });
      expect(parsePageRange('abc', 0, strictOpts)).toEqual({
        pages: [],
        error: 'Invalid page token: "abc"',
      });
    });
  });

  describe('bounds modes', () => {
    it('clip mode intersects intervals with [1, total] and drops fully out-of-range entries', () => {
      expect(parsePageRange('0, 0-2, 4-8, 9, 10-12', 5, { ...baseOptions, bounds: 'clip' })).toEqual({
        pages: [1, 2, 4, 5],
      });
    });

    it('clamp mode clamps every endpoint individually into [1, total]', () => {
      expect(parsePageRange('0, 3-9, 100', 5, { ...baseOptions, bounds: 'clamp' })).toEqual({
        pages: [1, 3, 4, 5],
      });
    });

    it('strict mode reports errors for pages below 1 or above total', () => {
      const strictOpts: PageRangeParseOptions = {
        ...baseOptions,
        bounds: 'strict',
        reversed: 'error',
        invalidToken: 'error',
      };
      expect(parsePageRange('0', 5, strictOpts)).toEqual({
        pages: [],
        error: 'Invalid page range: "0"',
      });
      expect(parsePageRange('0-3', 5, strictOpts)).toEqual({
        pages: [],
        error: 'Invalid page range: "0-3"',
      });
      expect(parsePageRange('1-6', 5, strictOpts)).toEqual({
        pages: [],
        error: 'Page exceeds total (5)',
      });
      expect(parsePageRange('1, 3-5', 5, strictOpts)).toEqual({
        pages: [1, 3, 4, 5],
      });
    });
  });

  describe('reversed range modes', () => {
    it('skip mode ignores reversed intervals across bounds modes', () => {
      expect(parsePageRange('5-2, 3', 10, { ...baseOptions, bounds: 'clip', reversed: 'skip' })).toEqual({
        pages: [3],
      });
      expect(parsePageRange('10-8, 2', 5, { ...baseOptions, bounds: 'clamp', reversed: 'skip' })).toEqual({
        pages: [2],
      });
      expect(parsePageRange('5-2, 3', 10, { ...baseOptions, bounds: 'strict', reversed: 'skip' })).toEqual({
        pages: [3],
      });
    });

    it('normalize mode swaps reversed endpoints before applying bounds', () => {
      expect(parsePageRange('5-2', 10, { ...baseOptions, bounds: 'clip', reversed: 'normalize' })).toEqual({
        pages: [2, 3, 4, 5],
      });
      expect(parsePageRange('9-3', 5, { ...baseOptions, bounds: 'clamp', reversed: 'normalize' })).toEqual({
        pages: [3, 4, 5],
      });
      expect(parsePageRange('4-2', 5, { ...baseOptions, bounds: 'strict', reversed: 'normalize' })).toEqual({
        pages: [2, 3, 4],
      });
      expect(parsePageRange('3-0', 5, { ...baseOptions, bounds: 'strict', reversed: 'normalize' })).toEqual({
        pages: [],
        error: 'Invalid page range: "3-0"',
      });
    });

    it('error mode reports an error on reversed ranges before checking upper bounds', () => {
      expect(parsePageRange('10-8', 5, { ...baseOptions, bounds: 'strict', reversed: 'error' })).toEqual({
        pages: [],
        error: 'Invalid page range: "10-8"',
      });
      expect(parsePageRange('4-2', 5, { ...baseOptions, bounds: 'clip', reversed: 'error' })).toEqual({
        pages: [],
        error: 'Invalid page range: "4-2"',
      });
      expect(parsePageRange('4-2', 5, { ...baseOptions, bounds: 'clamp', reversed: 'error' })).toEqual({
        pages: [],
        error: 'Invalid page range: "4-2"',
      });
    });
  });

  describe('invalidToken modes and custom error messages', () => {
    it('skip mode ignores malformed tokens while keeping valid ones', () => {
      expect(parsePageRange('abc, 1.5, -2, 1-2-3, 4', 10, { ...baseOptions, invalidToken: 'skip' })).toEqual({
        pages: [4],
      });
    });

    it('error mode returns an error on the first malformed token', () => {
      expect(parsePageRange('1, bad, 3', 10, { ...baseOptions, invalidToken: 'error' })).toEqual({
        pages: [],
        error: 'Invalid page token: "bad"',
      });
    });

    it('uses custom error message formatters when provided', () => {
      const customOpts: PageRangeParseOptions = {
        ...baseOptions,
        bounds: 'strict',
        reversed: 'error',
        invalidToken: 'error',
        messages: {
          invalidToken: (t) => `token:${t}`,
          invalidRange: (t) => `range:${t}`,
          outOfBounds: (max, t) => `max:${max}:${t}`,
        },
      };
      expect(parsePageRange('foo', 5, customOpts)).toEqual({ pages: [], error: 'token:foo' });
      expect(parsePageRange('4-2', 5, customOpts)).toEqual({ pages: [], error: 'range:4-2' });
      expect(parsePageRange('0-2', 5, customOpts)).toEqual({ pages: [], error: 'range:0-2' });
      expect(parsePageRange('2-8', 5, customOpts)).toEqual({ pages: [], error: 'max:5:2-8' });
    });
  });

  describe('ExportModal parsePageRange wrapper', () => {
    it('supports commas, full-width commas, whitespace, hyphens, en-dashes, and tildes', () => {
      expect(parseExportModalPageRange('1, 3-4，6–7 9~10', 12)).toEqual({
        pages: [1, 3, 4, 6, 7, 9, 10],
      });
      expect(parseExportModalPageRange('', 12)).toEqual({ pages: [] });
      expect(parseExportModalPageRange('1-3', 0)).toEqual({ pages: [1, 2, 3] });
    });

    it('preserves exact localized Chinese error messages', () => {
      expect(parseExportModalPageRange('1, abc', 10)).toEqual({
        pages: [],
        error: '无法识别「abc」',
      });
      expect(parseExportModalPageRange('1 - 3', 10)).toEqual({
        pages: [],
        error: '无法识别「-」',
      });
      expect(parseExportModalPageRange('0-3', 10)).toEqual({
        pages: [],
        error: '无效范围「0-3」',
      });
      expect(parseExportModalPageRange('5-3', 10)).toEqual({
        pages: [],
        error: '无效范围「5-3」',
      });
      expect(parseExportModalPageRange('1-12', 10)).toEqual({
        pages: [],
        error: '超出总页数 10',
      });
    });
  });
});
