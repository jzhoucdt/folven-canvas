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
    expect(block760).toContain('top: calc(56px * var(--ink-ui-scale));');
    expect(block760).toContain('left: max(8px, env(safe-area-inset-left));');
    expect(block760).toContain('right: max(8px, env(safe-area-inset-right));');
    expect(block760).toContain('transform: none;');
    expect(block760).toContain('max-width: calc(100vw - 16px);');
    expect(block760).not.toMatch(/position:\s*absolute;/);

    // Neutralizes backdrop-filter only while a popover is open so position: fixed escapes to the viewport
    expect(block760).toMatch(/\.ink-top-bar \.ws-capsule:has\(\.ink-popover-panel\)\s*\{[^}]*backdrop-filter:\s*none;/s);
  });

  it('keeps nested popovers inside compact menus at position: static', () => {
    const block760 = extractMediaBlock(workspaceStyles, '@media (max-width: 760px)');
    const nestedRule = block760.match(
      /\.ink-top-bar \.ws-capsule :is\(\.ws-more-actions, \.ink-topbar-compact-document-tools, \.ws-compact-tabs\) \.ink-popover-panel \.ink-popover-panel\s*\{([^}]*)\}/,
    );
    expect(nestedRule).not.toBeNull();
    expect(nestedRule?.[1]).toMatch(/position:\s*static;/);
    expect(nestedRule?.[1]).toMatch(/max-width:\s*100%;/);
  });

  it('prevents capsule crushing and removes hardcoded negative popover offsets at max-width: 479px (360x640 / 375x667)', () => {
    const block479 = extractMediaBlock(workspaceStyles, '@media (max-width: 479px)');
    expect(block479).not.toBe('');

    // No hardcoded negative offsets that clip popovers off-screen
    expect(block479).not.toContain('left: -52px');
    expect(block479).not.toContain('right: -48px');

    // Right capsule compacts/scrolls instead of flex: none
    const rightRule = block479.match(/\.ink-top-bar\[data-workspace-stage="true"\] \.ws-capsule-right\s*\{([^}]*)\}/);
    expect(rightRule).not.toBeNull();
    expect(rightRule?.[1]).not.toMatch(/flex:\s*none;/);
    expect(rightRule?.[1]).toContain('overflow-x: auto;');
    expect(rightRule?.[1]).toContain('scrollbar-width: none;');
    expect(rightRule?.[1]).toContain('min-width: 0;');
    expect(rightRule?.[1]).toContain('flex-shrink: 1;');

    // Left and center capsules reserve minimum widths so neither crushes below visible controls
    const leftRule = block479.match(/\.ink-top-bar\[data-workspace-stage="true"\] \.ws-capsule-left\s*\{([^}]*)\}/);
    expect(leftRule).not.toBeNull();
    expect(leftRule?.[1]).toMatch(/min-width:\s*\d+px;/);

    const centerRule = block479.match(/\.ink-top-bar\[data-workspace-stage="true"\] \.ws-capsule-center\s*\{([^}]*)\}/);
    expect(centerRule).not.toBeNull();
    expect(centerRule?.[1]).toMatch(/min-width:\s*\d+px;/);
  });

  it('does not force .ws-primary-app-switcher back to display: block below 480px in suiteControls.css', () => {
    const narrowSuiteBlock = extractMediaBlock(suiteControlsStyles, '@media (width < 480px)');
    expect(narrowSuiteBlock).not.toBe('');
    expect(narrowSuiteBlock).not.toMatch(/\.ws-primary-app-switcher\s*\{[^}]*display:\s*block/s);

    // Compact switcher hiding rule in workspace.css remains present below 480px
    const block479 = extractMediaBlock(workspaceStyles, '@media (max-width: 479px)');
    expect(block479).toContain('.ws-capsule-left .ws-primary-app-switcher');
    expect(block479).toContain('display: none;');
  });

  it('preserves desktop (>= 860px) top bar layout rules unchanged', () => {
    expect(workspaceStyles).toMatch(
      /\.ink-top-bar\[data-workspace-stage="true"\] :is\(\.ws-capsule-left, \.ws-capsule-right\)\s*\{\s*max-width:\s*calc\(\(100% - var\(--ws-context-width\)\) \/ 2 - var\(--ws-capsule-gap\)\);\s*\}/,
    );
    expect(workspaceStyles).toMatch(
      /\.ink-top-bar\[data-workspace-stage="true"\] \.ws-capsule-center\s*\{\s*position:\s*absolute;\s*left:\s*50%;\s*transform:\s*translateX\(-50%\);\s*max-width:\s*var\(--ws-context-width\);\s*\}/,
    );
  });
});
