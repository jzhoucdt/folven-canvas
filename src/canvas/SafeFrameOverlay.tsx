import { computeSafeFrameRect, type SafeFrameAspect } from './collabViewportSync';
import './collabOverlay.css';

const labels: Record<SafeFrameAspect, string> = { '16:10': '16:10', '4:3': '4:3', 'auto-min-aspect': '自适应' };

export function SafeFrameOverlay({ width, height, aspect = '16:10', minViewerAspect, darkPaper }: {
  width: number; height: number; aspect?: SafeFrameAspect; minViewerAspect?: number; darkPaper?: boolean;
}) {
  if (width <= 0 || height <= 0) return null;
  const frame = computeSafeFrameRect(width, height, aspect, minViewerAspect);
  const { left, top } = frame;
  const right = left + frame.width;
  const bottom = top + frame.height;
  const transform = (x: number, y: number, w: number, h: number) =>
    `translate(${x}px, ${y}px) scale(${w / width}, ${h / height})`;
  const bands = [
    ['top', transform(0, 0, width, top)], ['bottom', transform(0, bottom, width, height - bottom)],
    ['left', transform(0, top, left, frame.height)], ['right', transform(right, top, width - right, frame.height)],
  ] as const;
  const edges = [
    ['top', transform(left, top, frame.width, 1)], ['bottom', transform(left, bottom - 1, frame.width, 1)],
    ['left', transform(left, top, 1, frame.height)], ['right', transform(right - 1, top, 1, frame.height)],
  ] as const;
  return <div className="collab-safe-frame" data-testid="safe-frame-overlay" data-dark-paper={darkPaper || undefined} aria-hidden="true">
    {bands.map(([side, value]) => <div key={side} className="collab-safe-frame-band" style={{ transform: value }} />)}
    {edges.map(([side, value]) => <div key={side} className="collab-safe-frame-edge" style={{ transform: value }} />)}
    <span className="collab-safe-frame-badge" style={{ transform: `translate(${left + 5}px, ${top + 5}px)` }}>
      Safe Frame · {labels[aspect]}
    </span>
  </div>;
}
