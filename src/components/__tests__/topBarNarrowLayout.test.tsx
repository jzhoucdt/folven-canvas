// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import workspaceStyles from '../../workspace.css?raw';
import suiteControlsStyles from '../suiteControls.css?raw';

function extractMediaBlock(css: string, query: string): string {
  const start = css.indexOf(query);
  if (start === -1) return '';
  const openBrace = css.indexOf('{', start);
  if (openBrace === -1) return '';
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBrace + 1, i);
    }
  }
  return '';
}

describe('Narrow top bar capsule and popover clamping', () => {
  it('restores viewport-clamped fixed popover positioning at max-width: 760px with safe-area margins', () => {
    const block760 = extractMediaBlock(workspaceStyles, '@media (max-width: 760px)');
    expect(block760).not.toBe('');

    expect(block760).toContain('.ink-top-bar .ws-capsule .ink-popover-panel');
    expect(block760).toMatch(/position:\s*fixed;/);
    expect(block760).toContain('--ws-popover-top: calc(56px * var(--ink-ui-scale) + env(safe-area-inset-top, 0px));');
    expect(block760).toContain('--ws-popover-left: max(8px, env(safe-area-inset-left, 0px));');
    expect(block760).toContain('--ws-popover-right: max(8px, env(safe-area-inset-right, 0px));');
    expect(block760).toContain('transform: none;');
    expect(block760).toContain('max-width: var(--ws-popover-width);');
    expect(block760).not.toMatch(/position:\s*absolute;/);
    expect(block760).toMatch(/\.ink-top-bar \.ws-capsule\s*\{[^}]*backdrop-filter:\s*none;/s);
  });

  it('keeps nested popovers inside compact menus at position: static', () => {
    const block760 = extractMediaBlock(workspaceStyles, '@media (max-width: 760px)');
    const nestedRule = block760.match(
      /\.ink-top-bar \.ws-capsule \.ink-popover-panel \.ink-popover-panel\s*\{([^}]*)\}/,
    );
    expect(nestedRule).not.toBeNull();
    expect(nestedRule?.[1]).toMatch(/position:\s*static;/);
    expect(nestedRule?.[1]).toMatch(/max-width:\s*100%;/);
  });

  it('prevents capsule crushing and removes hardcoded negative popover offsets at max-width: 479px', () => {
    const block479 = extractMediaBlock(workspaceStyles, '@media (max-width: 479px)');
    expect(block479).not.toBe('');
    expect(block479).not.toContain('left: -52px');
    expect(block479).not.toContain('right: -48px');

    const rightRule = [...block479.matchAll(/\.ws-capsule-right\s*\{([^}]*)\}/g)].at(-1);
    expect(rightRule).not.toBeNull();
    expect(rightRule?.[1]).not.toMatch(/flex:\s*none;/);
    expect(rightRule?.[1]).toContain('min-width: 0;');
    expect(rightRule?.[1]).toContain('flex: 0 1 auto;');
    expect(block479).toContain('overflow-x: auto;');
    expect(block479).toContain('scrollbar-width: none;');

    const leftRule = block479.match(/\.ink-top-bar\[data-workspace-stage="true"\] \.ws-capsule-left\s*\{([^}]*)\}/);
    expect(leftRule).not.toBeNull();
    expect(leftRule?.[1]).toContain('min-width: min(148px, 44%);');

    const centerRule = block479.match(/\.ink-top-bar\[data-workspace-stage="true"\] \.ws-capsule-center\s*\{([^}]*)\}/);
    expect(centerRule).not.toBeNull();
    expect(centerRule?.[1]).toMatch(/min-width:\s*\d+px;/);
  });

  it('keeps the suite switcher hidden below 480px', () => {
    const narrowSuiteBlock = extractMediaBlock(suiteControlsStyles, '@media (width < 480px)');
    expect(narrowSuiteBlock).not.toBe('');
    expect(narrowSuiteBlock).not.toMatch(/\.ws-primary-app-switcher\s*\{[^}]*display:\s*block/s);
    const block479 = extractMediaBlock(workspaceStyles, '@media (max-width: 479px)');
    expect(block479).toContain('.ws-capsule-left .ws-primary-app-switcher');
    expect(block479).toContain('display: none;');
  });

  it('preserves desktop top bar layout rules', () => {
    expect(workspaceStyles).toMatch(
      /\.ink-top-bar\[data-workspace-stage="true"\] :is\(\.ws-capsule-left, \.ws-capsule-right\)\s*\{\s*max-width:\s*calc\(\(100% - var\(--ws-context-width\)\) \/ 2 - var\(--ws-capsule-gap\)\);\s*\}/,
    );
    expect(workspaceStyles).toMatch(
      /\.ink-top-bar\[data-workspace-stage="true"\] \.ws-capsule-center\s*\{\s*position:\s*absolute;\s*left:\s*50%;\s*transform:\s*translateX\(-50%\);\s*max-width:\s*var\(--ws-context-width\);\s*\}/,
    );
  });
});
