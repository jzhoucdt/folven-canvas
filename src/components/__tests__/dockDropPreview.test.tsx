// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DockNode, DockTabGroupNode } from '../../store/dockLayout';
import type { WorkspaceResource } from '../../types/ink';
import { DockGroup } from '../DockGroup';
import { DockViewport } from '../DockViewport';
import workspaceStyles from '../studyWorkspace.css?raw';
import explorerStyles from '../workspaceExplorer.css?raw';
import coreTokensCss from '@folven/tokens/core.css?raw';
import appTokensCss from '../../styles/tokens.css?raw';
import { WORKSPACE_RESOURCE_MIME } from '../WorkspaceExplorer';

const video: WorkspaceResource = { id: 'playing', kind: 'video', label: '01.mp4', createdAt: 1 };
const dragged: WorkspaceResource = { ...video, id: 'dragged', label: '02.mp4' };
const group: DockTabGroupNode = {
  type: 'group', id: 'lower-left', activeTabId: 'video-tab',
  tabs: [{ id: 'video-tab', kind: 'video', resourceId: video.id }],
};

function declarations(selector: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = workspaceStyles.match(new RegExp(`^${escaped}\\s*\\{([^{}]*)\\}`, 'm'));
  expect(rule, selector).not.toBeNull();
  return rule![1];
}

describe('video pane docking preview', () => {
  afterEach(() => cleanup());

  it('uses the content rectangle as the drop target, with equal center insets and a centered badge', () => {
    expect(declarations('.study-dock-body')).toContain('position: relative;');
    expect(declarations('.study-dock-frame[data-resource-id] .study-dock-body')).toContain(
      'margin: calc(var(--pane-chrome-top) + 38px) 8px 8px var(--pane-sidebar-inset, 8px);',
    );
    expect(declarations('.study-dock-frame[data-resource-id] .study-pane-content')).not.toMatch(/\bmargin\s*:/);
    const preview = declarations('.study-dock-body > .study-pane-drop-preview');
    expect(preview).toContain('position: absolute;');
    expect(preview).toContain('--dock-preview-gap: 4px;');
    expect(preview).toContain('inset: var(--dock-preview-gap);');
    expect(preview).toContain('display: grid;');
    expect(preview).toContain('place-items: center;');
    expect(preview).toContain('pointer-events: none;');

    function resolveZIndex(cssBlock: string): number {
      const match = cssBlock.match(/z-index:\s*([^;]+)/);
      expect(match, cssBlock).not.toBeNull();
      const raw = match![1].trim();
      if (/^\d+$/.test(raw)) return Number(raw);
      const tokenName = raw.match(/^var\((--[\w-]+)\)$/)?.[1];
      expect(tokenName, raw).toBeTruthy();
      const defs = new Map<string, string>();
      for (const sheet of [coreTokensCss, appTokensCss]) {
        const cleaned = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
        for (const [, name, val] of cleaned.matchAll(/(--(?:fv|ink)-z-[\w-]+):\s*([^;]+);/g)) {
          defs.set(name, val.trim());
        }
      }
      const evalExpr = (expr: string): number => {
        if (/^-?\d+$/.test(expr)) return Number(expr);
        const direct = expr.match(/^var\((--[\w-]+)\)$/);
        if (direct) return evalExpr(defs.get(direct[1])!);
        const calc = expr.match(/^calc\(var\((--[\w-]+)\)\s*([+-])\s*(\d+)\)$/);
        if (calc) {
          const base = evalExpr(defs.get(calc[1])!);
          return calc[2] === '+' ? base + Number(calc[3]) : base - Number(calc[3]);
        }
        throw new Error(`Unsupported z-index expression: ${expr}`);
      };
      return evalExpr(defs.get(tokenName!)!);
    }

    const previewZ = resolveZIndex(preview);
    const headerZ = resolveZIndex(declarations('.study-pane-header'));
    const sidebarRule = explorerStyles.match(/\.workspace-explorer\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const sidebarZ = resolveZIndex(sidebarRule);
    expect(previewZ).toBeLessThan(headerZ);
    expect(previewZ).toBeLessThan(sidebarZ);
  });

  it('insets non-resource pane drop previews (upper-left PDF / canvas) to avoid the sidebar and top chrome', () => {
    const nonResourcePreview = declarations('.study-dock-frame:not([data-resource-id]) .study-dock-body > .study-pane-drop-preview');
    expect(nonResourcePreview).toContain('--dock-preview-top: calc(var(--pane-chrome-top) + 38px + var(--dock-preview-gap));');
    expect(nonResourcePreview).toContain('--dock-preview-left: calc(var(--pane-sidebar-inset, 10px) + var(--dock-preview-gap));');
    expect(nonResourcePreview).toContain('inset: var(--dock-preview-top) var(--dock-preview-right) var(--dock-preview-bottom) var(--dock-preview-left);');
    expect(declarations(".study-dock-frame:not([data-resource-id]) .study-dock-body > .study-pane-drop-preview[data-dock-zone='left']")).toContain(
      'right: calc(50% + (var(--dock-preview-right) - var(--dock-preview-left)) / 2 + var(--dock-preview-gap));',
    );
    expect(declarations(".study-dock-frame:not([data-resource-id]) .study-dock-body > .study-pane-drop-preview[data-dock-zone='right']")).toContain(
      'left: calc(50% + (var(--dock-preview-left) - var(--dock-preview-right)) / 2 + var(--dock-preview-gap));',
    );

    const pdfGroup: DockTabGroupNode = {
      type: 'group', id: 'upper-left-pdf', activeTabId: 'pdf-tab',
      tabs: [{ id: 'pdf-tab', kind: 'pdf', docId: 'doc-1' }],
    };
    const view = render(<div className="study-workspace" data-sidebar-open="true">
      <div className="study-dock-frame" data-left-edge="true">
        <DockGroup group={pdfGroup} resources={[dragged]} workspaceId="course"
          tabDetails={[{ title: '线性代数.pdf' }]} focused browseOnly={false} onError={vi.fn()}>
          <div className="study-pane-content">
            <div className="pdf-scroll-stage" />
          </div>
        </DockGroup>
      </div>
    </div>);
    const body = view.getByRole('tabpanel');
    const stage = body.querySelector<HTMLElement>('.pdf-scroll-stage')!;
    // Full-bleed body starts at x=0 behind the 270px sidebar, while visible PDF stage starts at x=270.
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 480));
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(270, 98, 520, 370));

    const makeDragOver = (clientX: number, clientY: number) => {
      const event = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX, clientY });
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          types: [WORKSPACE_RESOURCE_MIME],
          dropEffect: 'none',
          getData: (type: string) => type === WORKSPACE_RESOURCE_MIME
            ? JSON.stringify({ workspaceId: 'course', resourceId: dragged.id }) : '',
        },
      });
      return event;
    };

    // Center of visible PDF stage (270 + 260 = 530, 98 + 185 = 283) -> center merge
    fireEvent(body, makeDragOver(530, 283));
    expect(body.querySelector(':scope > .study-pane-drop-preview')?.getAttribute('data-dock-zone')).toBe('center');

    // Left quarter of visible PDF stage beside the sidebar (270 + 40 = 310) -> left split
    fireEvent(body, makeDragOver(310, 283));
    expect(body.querySelector(':scope > .study-pane-drop-preview')?.getAttribute('data-dock-zone')).toBe('left');
  });

  it('marks left-edge vertical split dividers and centers their handle and ratio on the visible pane area', () => {
    const layout: DockNode = {
      type: 'split',
      id: 'root',
      direction: 'horizontal',
      sizes: [60, 40],
      children: [
        {
          type: 'split',
          id: 'left-stack',
          direction: 'vertical',
          sizes: [47, 53],
          children: [
            { type: 'group', id: 'upper-left', activeTabId: 'pdf-tab', tabs: [{ id: 'pdf-tab', kind: 'pdf', docId: 'doc-1' }] },
            group,
          ],
        },
        { type: 'group', id: 'right-canvas', activeTabId: 'canvas-tab', tabs: [{ id: 'canvas-tab', kind: 'canvas', docId: 'doc-2' }] },
      ],
    };
    const view = render(<div className="study-workspace" data-sidebar-open="true">
      <DockViewport root={layout} preset="custom" layoutReadOnly={false}
        onResize={vi.fn()}
        renderGroup={(node) => <div data-testid={node.id} />} />
    </div>);

    const dividers = view.getAllByRole('separator');
    const verticalLeft = dividers.find((el) => el.getAttribute('data-dock-direction') === 'vertical');
    const horizontalCenter = dividers.find((el) => el.getAttribute('data-dock-direction') === 'horizontal');
    expect(verticalLeft?.getAttribute('data-left-edge')).toBe('true');
    expect(horizontalCenter?.getAttribute('data-left-edge')).toBeNull();

    const dividerSidebarRule = declarations(
      '.study-workspace[data-sidebar-open="true"] .study-dock-divider[data-dock-direction=\'vertical\'][data-left-edge="true"]',
    );
    expect(dividerSidebarRule).toContain('padding-inline: var(--pane-sidebar-inset) 10px;');

    const ratioSidebarRule = declarations(
      '.study-workspace[data-sidebar-open="true"] .study-dock-divider[data-dock-direction=\'vertical\'][data-left-edge="true"] .dock-divider-ratio',
    );
    expect(ratioSidebarRule).toContain('left: calc(50% + (var(--pane-sidebar-inset) - 10px) / 2);');
  });

  it.each([
    { zone: 'center', x: 531, y: 319, label: '合并到标签组' },
    { zone: 'left', x: 385, y: 319, label: '向左拆分', edge: 'right' },
    { zone: 'right', x: 677, y: 319, label: '向右拆分', edge: 'left' },
    { zone: 'top', x: 531, y: 161, label: '向上拆分', edge: 'bottom' },
    { zone: 'bottom', x: 531, y: 477, label: '向下拆分', edge: 'top' },
  ])('renders the $zone preview in the lower-left video drop target', ({ zone, x, y, label, edge }) => {
    const view = render(<div className="study-workspace" data-sidebar-open="true">
      <div className="study-dock-frame" data-resource-id={video.id} data-left-edge="true">
        <DockGroup group={group} resources={[video, dragged]} workspaceId="course" isLowerPane
          tabDetails={[{ title: video.label }]} focused browseOnly={false} onError={vi.fn()}>
          <div className="study-pane-content" />
        </DockGroup>
      </div>
    </div>);
    const body = view.getByRole('tabpanel');
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(370, 146, 322, 346));
    const dragOver = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: x, clientY: y });
    Object.defineProperty(dragOver, 'dataTransfer', {
      value: {
        types: [WORKSPACE_RESOURCE_MIME],
        dropEffect: 'none',
        getData: (type: string) => type === WORKSPACE_RESOURCE_MIME
          ? JSON.stringify({ workspaceId: 'course', resourceId: dragged.id }) : '',
      },
    });
    fireEvent(body, dragOver);

    const badge = view.getByRole('status');
    expect(badge.textContent?.trim()).toBe(`${label} · ${dragged.label}`);
    const preview = badge.parentElement;
    expect(preview).toBe(body.querySelector(`:scope > .study-pane-drop-preview[data-dock-zone='${zone}']`));
    if (edge) {
      expect(declarations(`.study-dock-body > .study-pane-drop-preview[data-dock-zone='${zone}']`).trim()).toBe(
        `${edge}: calc(50% + var(--dock-preview-gap));`,
      );
    }
  });
});
