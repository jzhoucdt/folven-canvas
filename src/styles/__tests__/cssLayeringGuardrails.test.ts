import { describe, expect, it } from 'vitest';
import coreTokensCss from '@folven/tokens/core.css?raw';
import appTokensCss from '../tokens.css?raw';

const cssModules = import.meta.glob<string>('../../**/*.css', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const APPROVED_IMPORTANT_RULES: Record<string, RegExp[]> = {
  '../../components/cloudAuthModal.css': [
    /^z-index:\s*2147483645\s*!important;$/,
    /^z-index:\s*2147483646\s*!important;$/,
  ],
  '../../ui/glass/glassOptics.css': [
    /^animation-duration:\s*0\.01ms\s*!important;$/,
    /^animation-iteration-count:\s*1\s*!important;$/,
    /^transition-duration:\s*0\.01ms\s*!important;$/,
  ],
};

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function collectDefinedZTokens(): Map<string, number> {
  const rawDefs = new Map<string, string>();
  for (const sheet of [coreTokensCss, appTokensCss]) {
    for (const [, name, value] of stripComments(sheet).matchAll(/(--(?:fv|ink)-z-[\w-]+)\s*:\s*([^;]+);/g)) {
      rawDefs.set(name, value.trim());
    }
  }

  const resolved = new Map<string, number>();
  const evaluate = (name: string): number => {
    const cached = resolved.get(name);
    if (cached !== undefined) return cached;
    const expr = rawDefs.get(name);
    if (!expr) throw new Error(`Undefined layering token: ${name}`);
    let value: number;
    if (/^-?\d+$/.test(expr)) {
      value = Number(expr);
    } else {
      const direct = expr.match(/^var\((--[\w-]+)\)$/);
      const calc = expr.match(/^calc\(var\((--[\w-]+)\)\s*([+-])\s*(\d+)\)$/);
      if (direct) {
        value = evaluate(direct[1]);
      } else if (calc) {
        const base = evaluate(calc[1]);
        value = calc[2] === '+' ? base + Number(calc[3]) : base - Number(calc[3]);
      } else {
        throw new Error(`Unsupported layering token expression for ${name}: ${expr}`);
      }
    }
    resolved.set(name, value);
    return value;
  };

  for (const name of rawDefs.keys()) {
    evaluate(name);
  }
  return resolved;
}

describe('CSS layering tokens and !important guardrails', () => {
  const definedZTokens = collectDefinedZTokens();

  it('derives app-level --ink-z-* tokens from --fv-z-* without exceeding 200', () => {
    expect(definedZTokens.get('--fv-z-dropdown')).toBe(40);
    expect(definedZTokens.get('--fv-z-modal')).toBe(60);
    expect(definedZTokens.get('--fv-z-toast')).toBe(80);
    expect(definedZTokens.get('--ink-z-dropdown')).toBe(40);
    expect(definedZTokens.get('--ink-z-modal')).toBe(60);
    expect(definedZTokens.get('--ink-z-toast')).toBe(80);

    for (const [name, value] of definedZTokens.entries()) {
      expect(value, `${name} must stay within bounded scale`).toBeLessThanOrEqual(200);
    }
  });

  it('rejects raw overlay z-index numbers (>= 10) outside Aliyun CAPTCHA overrides', () => {
    const violations: string[] = [];

    for (const [filePath, rawCss] of Object.entries(cssModules)) {
      if (filePath.endsWith('/styles/tokens.css')) continue;
      const lines = stripComments(rawCss).split(/\r?\n/);
      lines.forEach((line, index) => {
        for (const match of line.matchAll(/z-index\s*:\s*([^;}\n]+)/g)) {
          const expr = match[1].trim();
          const numMatch = expr.match(/^(-?\d+)(?:\s*!important)?$/);
          if (numMatch) {
            const value = Number(numMatch[1]);
            const isAliyunCaptcha =
              filePath === '../../components/cloudAuthModal.css' &&
              (value === 2147483645 || value === 2147483646);
            if (value >= 10 && !isAliyunCaptcha) {
              violations.push(`${filePath}:${index + 1} -> z-index: ${expr}`);
            }
          } else {
            const varMatch = expr.match(/^var\((--(?:fv|ink)-z-[\w-]+)\)$/);
            if (!varMatch || !definedZTokens.has(varMatch[1])) {
              violations.push(`${filePath}:${index + 1} -> invalid z-index token: ${expr}`);
            }
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('rejects unapproved !important declarations across src/**/*.css', () => {
    const violations: string[] = [];
    let approvedMatches = 0;

    for (const [filePath, rawCss] of Object.entries(cssModules)) {
      const lines = stripComments(rawCss).split(/\r?\n/);
      const allowlist = APPROVED_IMPORTANT_RULES[filePath] ?? [];
      lines.forEach((line, index) => {
        if (!line.includes('!important')) return;
        const trimmed = line.trim();
        if (allowlist.some((pattern) => pattern.test(trimmed))) {
          approvedMatches += 1;
        } else {
          violations.push(`${filePath}:${index + 1} -> ${trimmed}`);
        }
      });
    }

    expect(violations).toEqual([]);
    // 2 Aliyun CAPTCHA overrides + 3 reduced-motion resets
    expect(approvedMatches).toBe(5);
  });
});
