import { ArrowUpRight, GripHorizontal, X } from 'lucide-react';
import { memo, useEffect, useRef, useState, type PointerEvent } from 'react';
import type { BlockBounds, BlockNode, BlockQuoteCardData } from '../blocknote/blockModel';
import { BlockPreview } from '../blocknote/BlockPreview';
import { blockLabel } from '../blocknote/SlashCommandMenu';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { capturePointerSafely } from '../utils/pointerCapture';
import '../blocknote/blockDoc.css';

interface Props {
  card: BlockQuoteCardData;
  block: BlockNode;
  title: string;
  zoom?: number;
  getZoom?: () => number;
  onMove?: (bounds: BlockBounds) => void;
  onJump: () => void;
  onRemove?: () => void;
  onDragActiveChange?: (active: boolean) => void;
}

/** The overlay resolves blockId against the live resource for each store update. */
export const BlockQuoteCard = memo(function BlockQuoteCard({ card, block, title, zoom = 1, getZoom, onMove, onJump, onRemove, onDragActiveChange }: Props) {
  const drag = useRef<{ id: number; x: number; y: number; bounds: BlockBounds } | null>(null);
  const [preview, setPreview] = useState<BlockBounds>();
  const { x, y, width, height } = preview ?? card.bounds;

  useEffect(() => () => {
    if (drag.current) {
      drag.current = null;
      onDragActiveChange?.(false);
    }
  }, [onDragActiveChange]);

  function position(event: PointerEvent) {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    const currentZoom = getZoom ? getZoom() : zoom;
    const safeZoom = Number.isFinite(currentZoom) && currentZoom > 0 ? currentZoom : 1;
    return {
      ...start.bounds,
      x: start.bounds.x + (event.clientX - start.x) / safeZoom,
      y: start.bounds.y + (event.clientY - start.y) / safeZoom,
    };
  }

  function cancel(event: PointerEvent) {
    event.stopPropagation();
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setPreview(undefined);
    onDragActiveChange?.(false);
  }

  const isMath = block.type === 'math';
  const cardStyle = isMath
    ? { left: x, top: y, minWidth: Math.max(width, 420), width: 'max-content', maxWidth: Math.max(width, 620), minHeight: height, height: 'auto' }
    : { left: x, top: y, width, height };

  return <LiquidSurface className="block-quote-card" data-card-id={card.id} style={cardStyle}
    onPointerDown={(event) => event.stopPropagation()} onPointerMove={(event) => event.stopPropagation()}
    onPointerUp={(event) => event.stopPropagation()} onPointerCancel={cancel} onDoubleClick={(event) => event.stopPropagation()}>
    <header data-draggable={!!onMove}
      onPointerDown={(event) => {
        if (!onMove || event.button !== 0 || drag.current || (event.target as Element).closest('button')) return;
        capturePointerSafely(event.currentTarget, event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, bounds: card.bounds };
        onDragActiveChange?.(true);
      }}
      onPointerMove={(event) => {
        const next = position(event);
        if (next) setPreview(next);
      }}
      onPointerUp={(event) => {
        const next = position(event);
        cancel(event);
        if (next && (next.x !== card.bounds.x || next.y !== card.bounds.y)) onMove?.(next);
      }}
      onLostPointerCapture={cancel}>
      {onMove && <GripHorizontal size={16} aria-hidden />}
      <strong title={title}>{title}</strong>
      <span className="block-badge">{blockLabel(block.type)}</span>
      {onRemove && <button type="button" aria-label="移除实时卡片" title="移除实时卡片" onClick={onRemove}>
        <X size={14} />
      </button>}
    </header>
    <div className="block-body" data-type={block.type} data-wheel-zone="">
      <BlockPreview block={block} />
    </div>
    <button className="block-origin" type="button" onClick={onJump}>跳转到源块<ArrowUpRight size={14} aria-hidden /></button>
  </LiquidSurface>;
});
