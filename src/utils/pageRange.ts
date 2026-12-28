export type PageRangeBoundsMode = 'clip' | 'clamp' | 'strict';
export type PageRangeReversedMode = 'skip' | 'normalize' | 'error';
export type PageRangeInvalidTokenMode = 'skip' | 'error';

export interface PageRangeErrorMessages {
  invalidToken?: (token: string) => string;
  invalidRange?: (token: string) => string;
  outOfBounds?: (total: number, token: string) => string;
}

export interface PageRangeParseOptions {
  /** Pattern or string used to split the input into raw tokens. */
  separator: RegExp | string;
  /** Pattern or string fragment matching the range dash (e.g. `/-/`, `/[-–]/`, `/[-–~]/`). */
  dash: RegExp | string;
  /**
   * How out-of-bounds page numbers are handled:
   * - `'clip'`: intersect `[start, end]` with `[1, total]` (ranges entirely outside `[1, total]` yield no pages).
   * - `'clamp'`: clamp each endpoint individually into `[1, total]`.
   * - `'strict'`: return an error if `start < 1` or (`total > 0 && end > total`).
   */
  bounds: PageRangeBoundsMode;
  /** How reversed intervals (`end < start`) are handled. */
  reversed: PageRangeReversedMode;
  /** How syntactically invalid tokens are handled. */
  invalidToken: PageRangeInvalidTokenMode;
  /** Optional custom error message formatters used when `bounds: 'strict'`, `reversed: 'error'`, or `invalidToken: 'error'`. */
  messages?: PageRangeErrorMessages;
}

export interface PageRangeResult {
  pages: number[];
  error?: string;
}

const defaultMessages: Required<PageRangeErrorMessages> = {
  invalidToken: (token) => `Invalid page token: "${token}"`,
  invalidRange: (token) => `Invalid page range: "${token}"`,
  outOfBounds: (total) => `Page exceeds total (${total})`,
};

/**
 * Parses a page range string into sorted, deduplicated 1-based page numbers
 * according to caller-specified tokenization, bounds, reversed-range, and error rules.
 */
export function parsePageRange(
  input: string,
  total: number,
  options: PageRangeParseOptions,
): PageRangeResult {
  if (options.bounds !== 'strict' && (!Number.isSafeInteger(total) || total < 1)) {
    return { pages: [] };
  }

  const dashSource = typeof options.dash === 'string' ? options.dash : options.dash.source;
  const tokenPattern = new RegExp(`^(\\d+)(?:\\s*(?:${dashSource})\\s*(\\d+))?$`);
  const invalidTokenMessage = options.messages?.invalidToken ?? defaultMessages.invalidToken;
  const invalidRangeMessage = options.messages?.invalidRange ?? defaultMessages.invalidRange;
  const outOfBoundsMessage = options.messages?.outOfBounds ?? defaultMessages.outOfBounds;

  const pages = new Set<number>();
  for (const rawPart of input.split(options.separator)) {
    const token = rawPart.trim();
    if (!token) continue;

    const match = tokenPattern.exec(token);
    if (!match) {
      if (options.invalidToken === 'error') {
        return { pages: [], error: invalidTokenMessage(token) };
      }
      continue;
    }

    let start = Number(match[1]);
    let end = match[2] !== undefined ? Number(match[2]) : start;

    if (end < start) {
      if (options.reversed === 'skip') continue;
      if (options.reversed === 'error') {
        return { pages: [], error: invalidRangeMessage(token) };
      }
      [start, end] = [end, start];
    }

    if (options.bounds === 'strict') {
      if (start < 1) {
        return { pages: [], error: invalidRangeMessage(token) };
      }
      if (total > 0 && end > total) {
        return { pages: [], error: outOfBoundsMessage(total, token) };
      }
    } else if (options.bounds === 'clip') {
      start = Math.max(1, start);
      end = Math.min(total, end);
      if (start > end) continue;
    } else {
      start = Math.min(total, Math.max(1, start));
      end = Math.min(total, Math.max(1, end));
    }

    for (let page = start; page <= end; page += 1) {
      pages.add(page);
    }
  }

  return { pages: [...pages].sort((a, b) => a - b) };
}
