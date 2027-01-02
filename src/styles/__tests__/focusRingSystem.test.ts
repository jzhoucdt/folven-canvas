import { describe, expect, it } from 'vitest';
// @ts-expect-error The standalone Node guard is not a TypeScript module.
import { checkFocusRingsInText, scanDirectory } from '../../../scripts/check-focus-rings.mjs';
import indexCss from '../../index.css?raw';
import glassOpticsCss from '../../ui/glass/glassOptics.css?raw';
import tokensCss from '../tokens.css?raw';

function luminance(hex: string): number {
  const [red, green, blue] = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

describe('Two-color focus indicators', () => {
  it('uses colors that can each contrast with the surfaces the other color blends into', () => {
    const neutralPairs = [...tokensCss.matchAll(/--fv-(?:fixed-dark-)?focus-outer:\s*(#[a-f\d]{6});\s*--fv-(?:fixed-dark-)?focus-inner:\s*(#[a-f\d]{6});/gi)];
    expect(neutralPairs).toHaveLength(3);

    for (const [, outer, inner] of neutralPairs) {
      const ringLuminances = [luminance(outer), luminance(inner)];
      const contrast = (Math.max(...ringLuminances) + 0.05) / (Math.min(...ringLuminances) + 0.05);
      // A 9:1 ratio between the two colors guarantees at least 3:1 for one ring against any solid backdrop.
      expect(contrast).toBeGreaterThanOrEqual(9);
    }
  });

  it('draws a native focus-visible outline and gives transparent inputs a focus indicator on their visible tracks', () => {
    expect(indexCss).toMatch(/:focus-visible\s*\{[^}]*outline: 2px solid var\(--fv-focus-outer\)[^}]*box-shadow: 0 0 0 2px var\(--fv-focus-inner\)/);
    expect(indexCss + glassOpticsCss).not.toContain('is-kbd-nav');
    expect(glassOpticsCss).toContain('@supports selector(:has(*))');
    expect(glassOpticsCss).toContain('.lg-switch:has(> .lg-switch-input:focus-visible)');
    expect(glassOpticsCss).toContain('.lg-glass-slider:has(> input[type="range"]:focus-visible)');
    expect(tokensCss).toMatch(/@media \(forced-colors: active\)\s*\{[^}]*--fv-focus-outer: Highlight;/);
  });
});

describe('Focus ring guard', () => {
  it('passes on the application source', () => {
    expect(scanDirectory()).toEqual([]);
  });

  it.each([
    '.btn { outline: none; }',
    '.btn { outline:\n  0 !important; }',
    '.btn { outline-width: 0px; }',
    '<button className="focus-visible:outline-hidden">Save</button>',
    '<button className="dark:focus:outline-none">Save</button>',
  ])('flags an undocumented outline removal in %s', (fixture) => {
    expect(checkFocusRingsInText(fixture, 'fixture')).toHaveLength(1);
  });

  it('allows a documented replacement and leaves fractional outlines alone', () => {
    expect(checkFocusRingsInText([
      '/* focus-guard-allow: use a custom SVG focus stroke */',
      '.rail:focus-visible { outline: none; stroke: currentColor; }',
      '.card { outline: 0.5px solid var(--lg-outer-border); }',
    ].join('\n'), 'fixture.css')).toEqual([]);
  });
});
