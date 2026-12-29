import { memo, useEffect, useMemo, type CSSProperties } from 'react';
import { useCollabStore, type RemoteLiveStroke } from '../store/collabStore';
import { getIncrementalStrokeChanges, useInkStore } from '../store/useInkStore';
import { documentIdForTarget } from '../sync/syncClient';
import type { BrushKind, CanvasTargetId } from '../types/ink';
import { CollaboratorAvatar } from '../components/CollabPresence';
import { screen, type Camera, type Point } from './geometry';
import { adaptStrokeColorForSurface } from './strokeRenderer';
import './collabOverlay.css';

const EMPTY_STROKES: never[] = [];
const BRUSH_KINDS: ReadonlySet<string> = new Set<BrushKind>([
  'gel', 'fountain', 'ballpoint', 'pencil', 'highlighter', 'engineering', 'neon', 'eraser',
]);
type LayerProps = { targetId: CanvasTargetId; camera: Camera };
type OverlayProps = LayerProps & { darkPaper?: boolean };

function toBrushKind(tool: string): BrushKind {
  return BRUSH_KINDS.has(tool) ? (tool as BrushKind) : 'gel';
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

const StrokeLayer = memo(function StrokeLayer({ targetId, darkPaper = false }: {
  targetId: CanvasTargetId; darkPaper?: boolean;
}) {
  const visibleStrokes = useCollabStore((state) => state.remoteLiveStrokesByTarget[targetId]);
  const committedStrokeIds = useCollabStore((state) => state.committedStrokeIdsByTarget[targetId]);
  return visibleStrokes && Object.entries(visibleStrokes).map(([key, stroke]) => (
    committedStrokeIds?.has(stroke.strokeId) ? null : <LiveStroke key={key} stroke={stroke} darkPaper={darkPaper} />
  ));
});

const LaserLayer = memo(function LaserLayer({ targetId }: { targetId: CanvasTargetId }) {
  const visibleLasers = useCollabStore((state) => state.remoteLasersByTarget[targetId]);
  return visibleLasers && Object.entries(visibleLasers).map(([key, { trailId, points, strokeColor, size }]) => {
    const point = points.at(-1);
    if (!point) return null;
    const coordinates = pointsAttribute(points);
    return <g key={key} className="collab-laser" data-laser-trail={trailId}
      style={{ '--collab-color': strokeColor } as CSSProperties}>
      <polyline points={coordinates} stroke={strokeColor} strokeWidth={size} />
      <polyline points={coordinates} stroke="white" strokeWidth={size / 3} />
      <circle cx={point.x} cy={point.y} r={size / 2} fill={strokeColor} />
      <circle cx={point.x} cy={point.y} r={size / 5} fill="white" />
    </g>;
  });
});

const CursorLayer = memo(function CursorLayer({ targetId, camera }: LayerProps) {
  const visibleCursors = useCollabStore((state) => state.remoteCursorsByTarget[targetId]);
  const participants = useCollabStore((state) => state.participants);
  const participantsByClientId = useMemo(
    () => new Map(participants.map((peer) => [peer.clientId, peer] as const)),
    [participants],
  );
  return visibleCursors && Object.values(visibleCursors).map((cursor) => {
    const point = screen(cursor, camera);
    const participant = participantsByClientId.get(cursor.clientId);
    return <div key={cursor.clientId} className="collab-cursor" data-active={cursor.active || undefined}
      data-world-x={cursor.x} data-world-y={cursor.y}
      style={{ transform: `translate(${point.x}px, ${point.y}px)`, '--collab-color': cursor.color } as CSSProperties}>
      <svg viewBox="0 0 16 18" width="16" height="18">
        <path d="M1 1 L14 8 L8 10 L6 16 Z" fill="var(--collab-color)" stroke="var(--ink-surface)" strokeWidth="1" />
      </svg>
      {participant ? <CollaboratorAvatar participant={participant} size={16} /> : null}
      <span className="collab-cursor-name lg-control" data-glass-tone="dark">{cursor.nickname}</span>
    </div>;
  });
});

export const CollabOverlay = memo(function CollabOverlay({ targetId, camera, darkPaper = false }: OverlayProps) {
  const visible = useCollabStore((state) => Boolean(state.remoteCursorsByTarget[targetId] ||
    state.remoteLiveStrokesByTarget[targetId] || state.remoteLasersByTarget[targetId]));
  useEffect(() => {
    const documentId = documentIdForTarget(targetId);
    let previousStrokes = useInkStore.getState().strokesByTarget[targetId];
    const committedIds = new Set<string>();
    if (previousStrokes) {
      for (const stroke of previousStrokes) committedIds.add(stroke.id);
    }
    useCollabStore.getState().setCommittedStrokes(targetId, documentId, committedIds);

    const unsubscribeInk = useInkStore.subscribe((state) => {
      const nextStrokes = state.strokesByTarget[targetId];
      if (nextStrokes === previousStrokes) return;
      const { removed, inserted, changed } = getIncrementalStrokeChanges(previousStrokes, nextStrokes ?? EMPTY_STROKES);
      previousStrokes = nextStrokes;
      if (!changed) return;
      for (const stroke of removed) committedIds.delete(stroke.id);
      for (const stroke of inserted) committedIds.add(stroke.id);
      useCollabStore.getState().reconcileCommittedStrokes(targetId);
    });

    const unsubscribeCollab = useCollabStore.subscribe((state, previous) => {
      if (state.committedStrokeIdsByTarget === previous.committedStrokeIdsByTarget) return;
      if (state.committedStrokeIdsByTarget[targetId] === undefined) {
        state.setCommittedStrokes(targetId, documentId, committedIds);
      }
    });

    return () => {
      unsubscribeInk();
      unsubscribeCollab();
      useCollabStore.getState().clearCommittedStrokes(targetId);
    };
  }, [targetId]);
  if (!visible) return null;

  return <div className="collab-overlay" aria-hidden="true">
    <svg className="collab-ink" width="100%" height="100%">
      <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.zoom})`}>
        <StrokeLayer targetId={targetId} darkPaper={darkPaper} />
        <LaserLayer targetId={targetId} />
      </g>
    </svg>
    <CursorLayer targetId={targetId} camera={camera} />
  </div>;
});
