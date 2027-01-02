// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { createDockGroup } from '../../store/dockLayout';
import { createStudyWorkspace, flushLibrary } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { InkDocument } from '../../types/ink';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

const noop = () => undefined;

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe('empty-canvas quick-start overlay and empty dock pane actions', () => {
  let root: Root;
  let mount: HTMLDivElement;
  const originalLanguage = document.documentElement.lang;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    document.documentElement.lang = 'en-US';
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    mount.remove();
    document.documentElement.lang = originalLanguage;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await useInkStore.getState().flushPersistence();
    await flushLibrary();
    await inkDb.delete();
  });

  async function renderWorkspace(doc: InkDocument, extra: Partial<Parameters<typeof StudyWorkspaceView>[0]> = {}) {
    await useInkStore.getState().hydrateWorkspace(doc.id);
    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <StudyWorkspaceView
          doc={doc}
          documents={useInkStore.getState().documents}
          onImport={vi.fn()}
          {...extra}
        />
      </CanvasInteractionProvider>,
    ));
  }

  it('shows quick-start overlay on an empty canvas and auto-dismisses on first stroke', async () => {
    const workspace = await createStudyWorkspace('Fresh Board');
    await renderWorkspace(workspace);

    const overlay = mount.querySelector('[data-testid="canvas-quickstart-overlay"]');
    expect(overlay).toBeTruthy();
    expect(overlay?.textContent).toContain('Draw with the pen wheel');
    expect(overlay?.textContent).toContain('Import PDF');
    expect(overlay?.textContent).toContain('Add block note');

    await act(() => {
      const now = Date.now();
      useInkStore.getState().addStroke({
        id: 'stroke-1',
        targetId: `board:${workspace.id}`,
        layerId: 'base',
        brush: {
          id: 'fountain-test',
          name: 'Fountain',
          kind: 'fountain',
          color: '#18181b',
          size: 2,
          opacity: 1,
          smoothing: 0.5,
        },
        points: [
          { x: 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
          { x: 40, y: 40, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
        ],
        bbox: { minX: 10, minY: 10, maxX: 40, maxY: 40 },
        cluster_id: null,
        dirty: false,
        createdAt: now,
        updatedAt: now,
      });
    });

    expect(mount.querySelector('[data-testid="canvas-quickstart-overlay"]')).toBeNull();
  });

  it('auto-dismisses the quick-start overlay on first inserted note item', async () => {
    const workspace = await createStudyWorkspace('Note Board');
    await renderWorkspace(workspace);

    expect(mount.querySelector('[data-testid="canvas-quickstart-overlay"]')).toBeTruthy();

    await act(() => {
      const now = Date.now();
      useInkStore.getState().addNote({
        id: 'note-1',
        targetId: `board:${workspace.id}`,
        x: 100,
        y: 120,
        width: 200,
        height: 120,
        content: 'First note',
        collapsed: false,
        color: '#18181b',
        fontSize: 16,
        createdAt: now,
        updatedAt: now,
      });
    });

    expect(mount.querySelector('[data-testid="canvas-quickstart-overlay"]')).toBeNull();
  });

  it('dismisses the quick-start overlay on explicit close click', async () => {
    const workspace = await createStudyWorkspace('Dismiss Board');
    await renderWorkspace(workspace);

    const dismiss = mount.querySelector<HTMLButtonElement>('[aria-label="Dismiss quick-start hints"]');
    expect(dismiss).toBeTruthy();
    await act(() => dismiss!.click());

    expect(mount.querySelector('[data-testid="canvas-quickstart-overlay"]')).toBeNull();
  });

  it('renders inline action buttons in an empty dock pane', async () => {
    const workspace = await createStudyWorkspace('Empty Pane Workspace');
    const resolved = resolveStudyWorkspace(workspace, useInkStore.getState().documents);
    const emptyDockDoc: InkDocument = {
      ...workspace,
      workspace: {
        ...resolved,
        dockRoot: createDockGroup('group-empty', [], undefined),
        activeGroupId: 'group-empty',
      },
    };
    useInkStore.setState({ documents: [emptyDockDoc] });

    await renderWorkspace(emptyDockDoc);

    const emptyPane = mount.querySelector('[data-testid="empty-dock-pane"]');
    expect(emptyPane).toBeTruthy();
    expect(emptyPane?.textContent).toContain('Import file');
    expect(emptyPane?.textContent).toContain('New canvas');
    expect(emptyPane?.textContent).toContain('New block note');
  });
});
