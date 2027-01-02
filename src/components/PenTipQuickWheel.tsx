import { Eraser, Highlighter, Lasso, Pen, PenLine, PenTool, Undo2 } from 'lucide-react';
import type { CSSProperties, Ref, SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { useI18n, type MessageKey } from '../i18n';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import {
  QUICK_WHEEL_INNER_DEADZONE, QUICK_WHEEL_RADIUS,
  type PenTipQuickWheelColor, type PenTipQuickWheelSlot, type QuickWheelPoint,
} from './penTipQuickWheelModel';
import './penTipQuickWheel.css';

const wedgeContent = {
  fountain: { icon: PenTool, label: 'penTipQuickWheel.fountain' },
  gel: { icon: PenLine, label: 'penTipQuickWheel.gel' },
  ballpoint: { icon: Pen, label: 'penTipQuickWheel.ballpoint' },
  highlighter: { icon: Highlighter, label: 'settings.input.action.highlighter' },
  eraser: { icon: Eraser, label: 'settings.input.action.eraser' },
  'select-lasso': { icon: Lasso, label: 'settings.input.action.lasso' },
  undo: { icon: Undo2, label: 'settings.input.action.undo' },
} as const satisfies Record<PenTipQuickWheelSlot['id'], { icon: typeof Pen; label: MessageKey }>;

export interface PenTipQuickWheelProps {
  open: boolean;
  center: QuickWheelPoint;
  slots: readonly PenTipQuickWheelSlot[];
  colors: readonly PenTipQuickWheelColor[];
  hoveredSlotId?: PenTipQuickWheelSlot['id'] | null;
  surfaceRef?: Ref<HTMLElement>;
  onSelectSlot(slot: PenTipQuickWheelSlot): void;
  onSelectColor(color: PenTipQuickWheelColor): void;
  onDismiss(): void;
}

function point(radius: number, angle: number) {
  return { x: 50 + radius * Math.cos(angle), y: 50 + radius * Math.sin(angle) };
}

function wedgeStyle(angle: number, count: number): CSSProperties {
  const halfAngle = Math.PI / count - 0.025;
  const innerRadius = 50 * QUICK_WHEEL_INNER_DEADZONE / QUICK_WHEEL_RADIUS;
  const outerRadius = 48;
  const arc = Array.from({ length: 13 }, (_, index) => angle - halfAngle + index * (2 * halfAngle / 12));
  const corners = [
    ...arc.map((edge) => point(outerRadius, edge)),
    ...arc.reverse().map((edge) => point(innerRadius, edge)),
  ];
  const icon = point((innerRadius + outerRadius) / 2, angle);
  return {
    clipPath: `polygon(${corners.map(({ x, y }) => `${x}% ${y}%`).join(', ')})`,
    '--quick-wheel-icon-x': `${icon.x}%`,
    '--quick-wheel-icon-y': `${icon.y}%`,
  } as CSSProperties;
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

export function PenTipQuickWheel({
  open, center, slots, colors, hoveredSlotId, surfaceRef, onSelectSlot, onSelectColor, onDismiss,
}: PenTipQuickWheelProps) {
  const { t } = useI18n();
  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <LiquidSurface
      ref={surfaceRef}
      tier="lens"
      className="ink-pen-tip-quick-wheel"
      data-pen-tip-quick-wheel=""
      data-flicking={hoveredSlotId ? '' : undefined}
      aria-label={t('penTipQuickWheel.label')}
      role="group"
      style={{ left: center.x, top: center.y, '--quick-wheel-diameter': `${2 * QUICK_WHEEL_RADIUS}px` } as CSSProperties}
      onPointerDown={stopPropagation}
      onPointerMove={stopPropagation}
      onPointerUp={stopPropagation}
      onClick={stopPropagation}
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }}
    >
      {slots.map((slot) => {
        const { icon: Icon, label } = wedgeContent[slot.id];
        const title = slot.kind === 'brush' ? slot.preset.name : t(label);
        return <button
          key={slot.id}
          type="button"
          className="ink-pen-tip-quick-wheel-wedge"
          data-quick-wheel-slot={slot.id}
          data-hovered={hoveredSlotId === slot.id ? '' : undefined}
          aria-label={t(label)}
          aria-pressed={slot.kind === 'undo' ? undefined : slot.active}
          title={title}
          style={wedgeStyle(slot.angle, slots.length)}
          onClick={() => onSelectSlot(slot)}
        >
          <Icon className="ink-pen-tip-quick-wheel-icon" aria-hidden="true" strokeWidth={1.8} />
        </button>;
      })}
      {colors.map((ink, index) => {
        const angle = -Math.PI / 2 + index * (2 * Math.PI / colors.length);
        const { x, y } = colors.length === 1 ? { x: 50, y: 50 } : point(13, angle);
        const label = t('penTipQuickWheel.color', { color: ink.color });
        return <button
          key={ink.id}
          type="button"
          className="ink-pen-tip-quick-wheel-color"
          data-quick-wheel-color={ink.color}
          aria-label={label}
          aria-pressed={ink.active}
          title={label}
          style={{ left: `${x}%`, top: `${y}%`, '--quick-wheel-ink': ink.color } as CSSProperties}
          onClick={() => onSelectColor(ink)}
        ><span aria-hidden="true" /></button>;
      })}
    </LiquidSurface>,
    document.body,
  );
}
