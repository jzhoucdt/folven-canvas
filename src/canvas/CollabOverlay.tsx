import { memo, useEffect, useMemo, type CSSProperties, type RefObject } from 'react';
import { useCollabStore, type RemoteLiveStroke, type StrokeIdLookup } from '../store/collabStore';
import { hasStrokeId, useInkStore } from '../store/useInkStore';
import { documentIdForTarget } from '../sync/syncClient';
import type { BrushKind, CanvasTargetId } from '../types/ink';
import { CollaboratorAvatar } from '../components/CollabPresence';
import { screen, type Camera, type Point } from './geometry';
import { adaptStrokeColorForSurface } from './strokeRenderer';
import './collabOverlay.css';

const EMPTY_STROKES: never[] = [];
export const CURSOR_FLIP_X_MARGIN = 160;
export const CURSOR_FLIP_Y_MARGIN = 44;

export interface OverlayViewport {
  width: number;
  height: number;
}

const BRUSH_KINDS: ReadonlySet<string> = new Set<BrushKind>([
  'gel', 'fountain', 'ballpoint', 'pencil', 'highlighter', 'engineering', 'neon', 'eraser',
]);

type LayerProps = {
  targetId: CanvasTargetId;
  camera: Camera;
  cameraRef?: RefObject<Camera>;
  viewport?: OverlayViewport;
};
type OverlayProps = LayerProps & { darkPaper?: boolean };

function toBrushKind(tool: string): BrushKind {
  return BRUSH_KINDS.has(tool) ? (tool as BrushKind) : 'gel';
}

export function getCursorEdgeFlip(x: number, y: number, viewport?: OverlayViewport): { flipX: boolean; flipY: boolean } {
  if (!viewport || viewport.width <= 0 || viewport.height <= 0) return { flipX: false, flipY: false };
  return {
    flipX: x > Math.max(viewport.width - CURSOR_FLIP_X_MARGIN, viewport.width / 2),
    flipY: y > Math.max(viewport.height - CURSOR_FLIP_Y_MARGIN, viewport.height / 2),
  };
}

export function applyCursorEdgeFlip(element: HTMLElement, x: number, y: number, viewport?: OverlayViewport): void {
  const { flipX, flipY } = getCursorEdgeFlip(x, y, viewport);
  if (flipX) element.dataset.flipX = 'true';
  else delete element.dataset.flipX;
  if (flipY) element.dataset.flipY = 'true';
  else delete element.dataset.flipY;
}

function pointsAttribute(points: readonly Point[]): string {
  return points.map(({ x, y }) => `${x},${y}`).join(' ');
}

const StrokeBlock = memo(function StrokeBlock({ points }: { points: readonly Point[] }) {
  return <polyline points={pointsAttribute(points)} />;
});

const CompletedBlocks = memo(function CompletedBlocks({ blocks }: { blocks: RemoteLiveStroke['blocks'] }) {
  return blocks.map((block, index) => <StrokeBlock key={index} points={block} />);
});

const LiveStroke = memo(function LiveStroke({ stroke, darkPaper = false }: { stroke: RemoteLiveStroke; darkPaper?: boolean }) {
  const { strokeId, blocks, tail, tool, strokeColor, size, opacity, phase } = stroke;
  const brushKind = toBrushKind(tool);
  const displayColor = adaptStrokeColorForSurface(strokeColor, darkPaper, brushKind);
  const blendStyle = brushKind === 'highlighter'
    ? { mixBlendMode: (darkPaper ? 'screen' : 'multiply') as CSSProperties['mixBlendMode'] }
    : undefined;
  const [first] = tail;
  return <g data-live-stroke={strokeId} opacity={opacity} style={blendStyle}>
    <g className="collab-stroke" data-cancelled={phase === 'cancel' || undefined}>
      {!blocks.length && tail.length === 1
        ? <circle cx={first.x} cy={first.y} r={size * (first.p ?? 0.5) / 2} fill={displayColor} />
        : <g stroke={displayColor} strokeWidth={size}>
          <CompletedBlocks blocks={blocks} />
          <StrokeBlock points={tail} />
        </g>}
    </g>
  </g>;
});

const StrokeLayer = memo(function StrokeLayer({ targetId, committedStrokeIds, darkPaper = false }: {
  targetId: CanvasTargetId; committedStrokeIds: StrokeIdLookup; darkPaper?: boolean;
}) {
  const visibleStrokes = useCollabStore((state) => state.remoteLiveStrokesByTarget[targetId]);
  return visibleStrokes && Object.entries(visibleStrokes).map(([key, stroke]) => (
    committedStrokeIds.has(stroke.strokeId) ? null : <LiveStroke key={key} stroke={stroke} darkPaper={darkPaper} />
  ));
});

const LaserLayer = memo(function LaserLayer({ targetId }: { targetId: CanvasTargetId }) {
  const visibleLasers = useCollabStore((state) => state.remoteLasersByTarget[targetId]);
  return visibleLasers && Object.entries(visibleLasers).map(([key, { trailId, points, strokeColor, size, version }]) => {
    const point = points.at(-1);
    if (!point) return null;
    const coordinates = pointsAttribute(points);
    const animationName = version && version % 2 === 0 ? 'collab-laser-fade-alt' : 'collab-laser-fade';
    return <g key={key} className="collab-laser" data-laser-trail={trailId}
      style={{ '--collab-color': strokeColor, animationName } as CSSProperties}>
      <polyline points={coordinates} stroke={strokeColor} strokeWidth={size} />
      <polyline points={coordinates} stroke="white" strokeWidth={size / 3} />
      <circle cx={point.x} cy={point.y} r={size / 2} fill={strokeColor} />
      <circle cx={point.x} cy={point.y} r={size / 5} fill="white" />
    </g>;
  });
});

const CursorLayer = memo(function CursorLayer({ targetId, camera, cameraRef, viewport }: LayerProps) {
  const visibleCursors = useCollabStore((state) => state.remoteCursorsByTarget[targetId]);
  const participants = useCollabStore((state) => state.participants);
  const activeCamera = cameraRef?.current ?? camera;
  return visibleCursors && Object.values(visibleCursors).map((cursor) => {
      const point = screen(cursor, activeCamera);
      const { flipX, flipY } = getCursorEdgeFlip(point.x, point.y, viewport);
      return <div key={cursor.clientId} className="collab-cursor" data-active={cursor.active || undefined}
        data-flip-x={flipX || undefined} data-flip-y={flipY || undefined}
        data-world-x={cursor.x} data-world-y={cursor.y}
        style={{ transform: `translate(${point.x}px, ${point.y}px)`, '--collab-color': cursor.color } as CSSProperties}>
        <svg viewBox="0 0 16 18" width="16" height="18">
          <path d="M1 1 L14 8 L8 10 L6 16 Z" fill="var(--collab-color)" stroke="var(--ink-surface)" strokeWidth="1" />
        </svg>
        {(() => { const participant = participants.find((peer) => peer.clientId === cursor.clientId); return participant
          ? <CollaboratorAvatar participant={participant} size={16} /> : null; })()}
        <span className="collab-cursor-name lg-control" data-glass-tone="dark">{cursor.nickname}</span>
      </div>;
  });
});

export const CollabOverlay = memo(function CollabOverlay({ targetId, camera, cameraRef, viewport, darkPaper = false }: OverlayProps) {
  const visible = useCollabStore((state) => Boolean(state.remoteCursorsByTarget[targetId] ||
    state.remoteLiveStrokesByTarget[targetId] || state.remoteLasersByTarget[targetId]));
  const strokes = useInkStore((state) => state.strokesByTarget[targetId] ?? EMPTY_STROKES);
  const committedStrokeIds = useMemo((): StrokeIdLookup => ({ has: (id) => hasStrokeId(strokes, id) }), [strokes]);
  useEffect(() => {
    useCollabStore.getState().setCommittedStrokes(targetId, documentIdForTarget(targetId), committedStrokeIds);
  }, [targetId, committedStrokeIds]);
  useEffect(() => () => useCollabStore.getState().clearCommittedStrokes(targetId), [targetId]);
  if (!visible) return null;

  const activeCamera = cameraRef?.current ?? camera;

  return <div className="collab-overlay" aria-hidden="true">
    <svg className="collab-ink" width="100%" height="100%">
      <g transform={`translate(${activeCamera.x} ${activeCamera.y}) scale(${activeCamera.zoom})`}>
        <StrokeLayer targetId={targetId} committedStrokeIds={committedStrokeIds} darkPaper={darkPaper} />
        <LaserLayer targetId={targetId} />
      </g>
    </svg>
    <CursorLayer targetId={targetId} camera={activeCamera} cameraRef={cameraRef} viewport={viewport} />
  </div>;
});
