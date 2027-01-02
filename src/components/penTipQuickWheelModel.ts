import { defaultBrushes } from '../store/toolSets';
import type { BrushPreset, InkPreferences, InkTool } from '../types/ink';
import { normalizeHex } from './colorWheelPalette';

export const QUICK_WHEEL_RADIUS = 96;
export const QUICK_WHEEL_INNER_DEADZONE = 42;
export const QUICK_WHEEL_OUTER_MAX = 132;

export interface QuickWheelPoint { x: number; y: number }

const brushKinds = ['fountain', 'gel', 'ballpoint', 'highlighter'] as const;
type QuickWheelBrushKind = typeof brushKinds[number];
type QuickWheelTool = 'eraser' | 'select-lasso';

type Wedge = {
  /** Radians measured clockwise from the positive x-axis. */
  angle: number;
  active: boolean;
};
export type PenTipQuickWheelSlot = Wedge & (
  | { id: QuickWheelBrushKind; kind: 'brush'; preset: BrushPreset }
  | { id: QuickWheelTool; kind: 'tool'; tool: QuickWheelTool }
  | { id: 'undo'; kind: 'undo' }
);

export interface PenTipQuickWheelColor { id: string; color: string; active: boolean }

type QuickWheelInput = Pick<InkPreferences, 'brushSlots' | 'activeBrushPreset' | 'activeTool' | 'quickInkSlots' | 'recentColors'>;

const ballpoint: BrushPreset = {
  id: 'ballpoint', name: '圆珠笔', kind: 'ballpoint', color: '#202124', size: 1.6, opacity: 1, smoothing: 0.28,
};
const fallbackBrushes = [...defaultBrushes, ballpoint];
const wheelTools: readonly QuickWheelTool[] = ['eraser', 'select-lasso'];
const wedgeCount = brushKinds.length + wheelTools.length + 1;
const wedgeAngle = (index: number) => -Math.PI / 2 + index * (2 * Math.PI / wedgeCount);

export function buildPenTipQuickWheelModel({ brushSlots, activeBrushPreset, activeTool, quickInkSlots, recentColors }: QuickWheelInput) {
  const slots: PenTipQuickWheelSlot[] = brushKinds.map((kind, index) => {
    const preset = activeBrushPreset.kind === kind ? activeBrushPreset
      : brushSlots.find((brush) => brush.kind === kind) ?? fallbackBrushes.find((brush) => brush.kind === kind)!;
    return { id: kind, kind: 'brush', preset, angle: wedgeAngle(index), active: activeTool === kind };
  });
  for (const [index, tool] of wheelTools.entries()) {
    const active = activeTool === tool || (tool === 'select-lasso' && activeTool === 'lasso');
    slots.push({ id: tool, kind: 'tool', tool, angle: wedgeAngle(brushKinds.length + index), active });
  }
  slots.push({ id: 'undo', kind: 'undo', angle: wedgeAngle(wedgeCount - 1), active: false });

  const palette = quickInkSlots?.[activeTool === 'highlighter' ? 'highlighter' : 'writing'] ?? [];
  const currentColor = normalizeHex(activeBrushPreset.color);
  const uniqueColors = new Set([...palette, ...recentColors, currentColor]
    .map(normalizeHex)
    .filter((color): color is string => color !== null));
  const colors: PenTipQuickWheelColor[] = [...uniqueColors].slice(0, 5)
    .map((color) => ({ id: color, color, active: color === currentColor }));
  return { slots, colors };
}

export function clampQuickWheelCenter(x: number, y: number, viewportWidth: number, viewportHeight: number, radius: number): QuickWheelPoint {
  const clamp = (point: number, extent: number) => {
    const inset = Math.min(radius, extent / 2);
    return Math.max(inset, Math.min(extent - inset, point));
  };
  return { x: clamp(x, viewportWidth), y: clamp(y, viewportHeight) };
}

export function resolveQuickWheelHover(
  center: QuickWheelPoint, pointer: QuickWheelPoint, slots: readonly PenTipQuickWheelSlot[], innerDeadzonePx: number, outerMaxPx: number,
): PenTipQuickWheelSlot | null {
  const dx = pointer.x - center.x;
  const dy = pointer.y - center.y;
  const distance = Math.hypot(dx, dy);
  if (!Number.isFinite(distance) || distance <= innerDeadzonePx || distance > outerMaxPx) return null;

  const angle = Math.atan2(dy, dx);
  let closest: PenTipQuickWheelSlot | null = null;
  let closestAngle = Infinity;
  for (const slot of slots) {
    const difference = angle - slot.angle;
    const separation = Math.abs(Math.atan2(Math.sin(difference), Math.cos(difference)));
    if (separation >= closestAngle) continue;
    closest = slot;
    closestAngle = separation;
  }
  return closest;
}
