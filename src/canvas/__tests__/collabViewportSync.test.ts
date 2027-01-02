import { afterEach, describe, expect, it, vi } from 'vitest';
import * as collabStore from '../../store/collabStore';
import { CollabRoomClient } from '../../sync/collabClient';
import { canvasViewport, fitCanvasViewport, publishRoomViewport } from '../collabViewport';
import {
  computeEffectiveViewerScale, computeSafeFrameRect, computeSafeFrameWorldRect, fitSmartFocusCamera,
  fitWorldRectContain, isSmallScreenScale,
} from '../collabViewportSync';

const board = { minX: -4000, minY: 600, maxX: 8000, maxY: 5640 };

afterEach(() => {
  collabStore.useCollabStore.setState(collabStore.useCollabStore.getInitialState(), true);
  vi.restoreAllMocks();
});

describe('contain fit', () => {
  it.each([
    ['21:9', 2560, 1080],
    ['16:10', 1440, 900],
    ['4:3', 1024, 768],
    ['9:19.5', 390, 844],
  ])('projects all four board corners inside the padded %s viewport', (_aspect, width, height) => {
    const padding = 18;
    const { x, y, zoom } = fitWorldRectContain(board, width, height, padding);
    const epsilon = 1e-9;
    for (const worldX of [board.minX, board.maxX]) {
      for (const worldY of [board.minY, board.maxY]) {
        const screenX = x + worldX * zoom;
        const screenY = y + worldY * zoom;
        expect(screenX).toBeGreaterThanOrEqual(padding - epsilon);
        expect(screenX).toBeLessThanOrEqual(width - padding + epsilon);
        expect(screenY).toBeGreaterThanOrEqual(padding - epsilon);
        expect(screenY).toBeLessThanOrEqual(height - padding + epsilon);
      }
    }
    expect(zoom).toBeCloseTo(Math.min((width - 2 * padding) / 12000, (height - 2 * padding) / 5040));
    expect(x + 2000 * zoom).toBeCloseTo(width / 2);
    expect(y + 3120 * zoom).toBeCloseTo(height / 2);
  });

  it('permits a zoom below 0.1 for a large board on a small screen', () => {
    const { zoom } = fitWorldRectContain(board, 390, 844);
    expect(zoom).toBeLessThan(0.1);
    expect(zoom * (board.maxX - board.minX)).toBeCloseTo(390);
  });

  it('guards empty, inverted and non-finite inputs', () => {
    const fallback = { x: 0, y: 0, zoom: 1 };
    expect(fitWorldRectContain({ ...board, maxX: board.minX }, 390, 844)).toEqual(fallback);
    expect(fitWorldRectContain({ ...board, maxY: Infinity }, 390, 844)).toEqual(fallback);
    expect(fitWorldRectContain(board, 0, 844)).toEqual(fallback);
    expect(fitWorldRectContain(board, 390, NaN)).toEqual(fallback);
    expect(fitWorldRectContain(board, 390, 844, -20)).toEqual(fitWorldRectContain(board, 390, 844));
  });
});

describe('smart focus', () => {
  it('centers the live tip at readable scale on mobile', () => {
    const tip = { x: 950, y: 1300 };
    const camera = fitSmartFocusCamera(tip, board, 390, 844, { presenterZoom: 1.2 });
    expect(camera?.zoom).toBe(0.85);
    expect(camera && camera.x + tip.x * camera.zoom).toBeCloseTo(195);
    expect(camera && camera.y + tip.y * camera.zoom).toBeCloseTo(422);
  });

  it('falls back to contain if the tip is unavailable or invalid', () => {
    const contain = fitWorldRectContain(board, 390, 844);
    expect(fitSmartFocusCamera(undefined, board, 390, 844)).toEqual(contain);
    expect(fitSmartFocusCamera({ x: NaN, y: 1 }, board, 390, 844)).toEqual(contain);
    expect(fitSmartFocusCamera(undefined, undefined, 390, 844)).toBeNull();
  });

  it('keeps the contain zoom when a board already fits at higher magnification', () => {
    const small = { minX: 0, minY: 0, maxX: 100, maxY: 100 };
    expect(fitSmartFocusCamera({ x: 20, y: 35 }, small, 400, 500, { presenterZoom: 1, maxZoom: 2 })?.zoom).toBe(4);
  });
});

describe('Safe Frame and viewer scale', () => {
  it.each([
    ['16:10', undefined, 1.6],
    ['4:3', undefined, 4 / 3],
    ['auto-min-aspect', undefined, 1.6],
    ['auto-min-aspect', 1.5, 1.5],
    ['auto-min-aspect', 390 / 844, 9 / 16],
    ['auto-min-aspect', 2.5, 1.6],
  ] as const)('projects the centered, inset %s frame (viewer aspect %s) to world coordinates', (aspect, viewerAspect, targetAspect) => {
    const camera = { x: -210, y: 75, zoom: 2 };
    const frame = computeSafeFrameRect(1440, 900, aspect, viewerAspect);
    expect(frame.aspectRatio).toBe(targetAspect);
    expect(frame.width / frame.height).toBeCloseTo(targetAspect);
    expect(frame.left).toBeGreaterThan(0);
    expect(frame.top).toBeGreaterThan(0);
    expect(frame.left + frame.width / 2).toBeCloseTo(720);
    expect(frame.top + frame.height / 2).toBeCloseTo(450);
    expect(frame.height).toBeCloseTo(900 * 0.92);
    const rect = computeSafeFrameWorldRect(camera, 1440, 900, aspect, viewerAspect);
    expect(rect.minX * camera.zoom + camera.x).toBeCloseTo(frame.left);
    expect(rect.minY * camera.zoom + camera.y).toBeCloseTo(frame.top);
    expect(rect.maxX * camera.zoom + camera.x).toBeCloseTo(frame.left + frame.width);
    expect(rect.maxY * camera.zoom + camera.y).toBeCloseTo(frame.top + frame.height);
  });

  it('detects only valid effective scales strictly under 0.5', () => {
    const rect = { minX: 0, minY: 0, maxX: 1440, maxY: 900 };
    const mobileScale = computeEffectiveViewerScale(rect, 1.25, 390, 844);
    expect(mobileScale).toBeCloseTo(390 / 1440 / 1.25);
    expect(isSmallScreenScale(mobileScale)).toBe(true);
    expect(isSmallScreenScale(computeEffectiveViewerScale(rect, 1, 720, 450))).toBe(false);
    expect(computeEffectiveViewerScale(rect, 0, 390, 844)).toBe(1);
    for (const scale of [undefined, 0, -0.1, NaN, Infinity]) expect(isSmallScreenScale(scale)).toBe(false);
  });
});

describe('collab canvas viewport', () => {
  it('publishes full world bounds by default and Safe Frame bounds when specified', () => {
    const camera = { x: -240, y: 30, zoom: 2 };
    const size = { width: 1600, height: 900 };
    const metadata = { focusPoint: { x: 300, y: 110 }, signalTier: 'strong' as const };
    const full = canvasViewport(camera, size);
    const framed = canvasViewport(camera, size, { ...metadata, safeFrame: { aspect: '4:3' } });
    expect(full.visibleWorldRect).toEqual({ minX: 120, minY: -15, maxX: 920, maxY: 435 });
    expect(framed).toEqual({ ...full, ...metadata, visibleWorldRect: computeSafeFrameWorldRect(camera, 1600, 900, '4:3') });
  });

  it('prefers world bounds while retaining both legacy camera fallbacks', () => {
    const size = { width: 800, height: 600 };
    const legacy = { x: -200, y: 30, zoom: 2 };
    const normalized = { ...legacy, centerX: 500, centerY: 210, visibleWidth: 800, visibleHeight: 450 };
    expect(fitCanvasViewport(legacy, size)).toEqual(legacy);
    expect(fitCanvasViewport(normalized, size)).toEqual({ x: -100, y: 90, zoom: 1 });
    expect(fitCanvasViewport({ ...normalized, visibleWorldRect: board }, size)).toEqual(fitWorldRectContain(board, 800, 600));
  });

  it('uses a live focus point ahead of the viewport snapshot', () => {
    const view = { x: 0, y: 0, zoom: 1, visibleWorldRect: board, focusPoint: { x: 100, y: 150 } };
    const size = { width: 390, height: 844 };
    const live = { x: 400, y: 550 };
    expect(fitCanvasViewport(view, size, { mode: 'smart-focus', focusPoint: live }))
      .toEqual(fitSmartFocusCamera(live, board, size.width, size.height));
  });

  it('publishes the pinned stage and suppresses viewport updates from other panes', () => {
    const client = new CollabRoomClient({ mode: 'owner', serverUrl: 'https://example.test', shareId: 'share', nickname: 'host', authToken: 'token' });
    const send = vi.spyOn(client, 'sendViewport').mockImplementation(() => {});
    const remember = vi.spyOn(client, 'rememberViewport');
    vi.spyOn(collabStore, 'getCollabRoomClient').mockReturnValue(client);
    const stage = { paneId: 'stage', kind: 'canvas', title: 'Board' };
    const reference = { paneId: 'reference', kind: 'pdf', title: 'Reading' };
    collabStore.useCollabStore.setState({
      workspaceId: 'workspace', selfClientId: 'host', presenterClientId: 'host', presentationMode: true,
      stagePinnedPaneId: stage.paneId, presenterActivePane: reference, presenterOpenPanes: [stage, reference],
    });
    const viewport = { x: 0, y: 0, zoom: 1 };
    publishRoomViewport('workspace', 'pdf-page:doc:1', { ...viewport, paneId: reference.paneId });
    expect(send).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
    publishRoomViewport('workspace', 'board:board', { ...viewport, paneId: stage.paneId });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      activeTargetId: 'board:board', page: undefined,
      viewport: { ...viewport, paneId: stage.paneId, stagePinnedPaneId: stage.paneId, activePane: stage, openPanes: [stage, reference] },
    });
  });
});
