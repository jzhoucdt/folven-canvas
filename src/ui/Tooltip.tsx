import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import './tooltip.css';

export type TooltipPlacement = 'top' | 'bottom' | 'left' | 'right';
export type TooltipAlign = 'start' | 'center' | 'end';

export interface TooltipTriggerProps {
  ref?: Ref<HTMLElement>;
  'aria-describedby'?: string;
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
  onMouseEnter?: (event: MouseEvent<HTMLElement>) => void;
  onMouseLeave?: (event: MouseEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
}

export interface TooltipProps {
  content: ReactNode;
  children: ReactElement<TooltipTriggerProps>;
  placement?: TooltipPlacement;
  align?: TooltipAlign;
  gap?: number;
  dismissDelayMs?: number;
  disabled?: boolean;
  contentClassName?: string;
}

export const DISMISS_GRACE_MS = 160;
const VIEWPORT_EDGE = 8;
const DEFAULT_GAP = 8;

let closeActiveTooltip: (() => void) | null = null;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

function alignCoordinate(start: number, end: number, size: number, align: TooltipAlign): number {
  if (align === 'start') return start;
  if (align === 'end') return end - size;
  return (start + end - size) / 2;
}

/** Places a tooltip relative to its trigger, flipping if needed and clamping inside the viewport. */
export function placeTooltip(
  trigger: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  tooltip: { width: number; height: number },
  viewport: { width: number; height: number },
  placement: TooltipPlacement = 'bottom',
  align: TooltipAlign = 'center',
  gap = DEFAULT_GAP,
): { left: number; top: number; placement: TooltipPlacement } {
  let resolvedPlacement = placement;
  let left = 0;
  let top = 0;

  if (placement === 'bottom' || placement === 'top') {
    const belowTop = trigger.bottom + gap;
    const aboveTop = trigger.top - gap - tooltip.height;
    if (placement === 'bottom') {
      if (belowTop + tooltip.height + VIEWPORT_EDGE > viewport.height && aboveTop >= VIEWPORT_EDGE) {
        resolvedPlacement = 'top';
        top = aboveTop;
      } else {
        top = belowTop;
      }
    } else if (aboveTop < VIEWPORT_EDGE && belowTop + tooltip.height + VIEWPORT_EDGE <= viewport.height) {
      resolvedPlacement = 'bottom';
      top = belowTop;
    } else {
      top = aboveTop;
    }
    left = alignCoordinate(trigger.left, trigger.right, tooltip.width, align);
  } else {
    const leftSide = trigger.left - gap - tooltip.width;
    const rightSide = trigger.right + gap;
    if (placement === 'left') {
      if (leftSide < VIEWPORT_EDGE && rightSide + tooltip.width + VIEWPORT_EDGE <= viewport.width) {
        resolvedPlacement = 'right';
        left = rightSide;
      } else {
        left = leftSide;
      }
    } else if (rightSide + tooltip.width + VIEWPORT_EDGE > viewport.width && leftSide >= VIEWPORT_EDGE) {
      resolvedPlacement = 'left';
      left = leftSide;
    } else {
      left = rightSide;
    }
    top = alignCoordinate(trigger.top, trigger.bottom, tooltip.height, align);
  }

  return {
    left: Math.max(VIEWPORT_EDGE, Math.min(left, viewport.width - tooltip.width - VIEWPORT_EDGE)),
    top: Math.max(VIEWPORT_EDGE, Math.min(top, viewport.height - tooltip.height - VIEWPORT_EDGE)),
    placement: resolvedPlacement,
  };
}

export function Tooltip({
  content,
  children,
  placement = 'bottom',
  align = 'center',
  gap = DEFAULT_GAP,
  dismissDelayMs = DISMISS_GRACE_MS,
  disabled = false,
  contentClassName,
}: TooltipProps) {
  const tooltipId = useId();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; placement: TooltipPlacement } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const triggerHoveredRef = useRef(false);
  const tooltipHoveredRef = useRef(false);
  const triggerFocusedRef = useRef(false);
  const dismissedRef = useRef(false);

  const hasContent = content !== null && content !== undefined && content !== false && content !== '';
  const enabled = hasContent && !disabled;

  const clearDismissTimer = useCallback(() => {
    if (dismissTimer.current !== undefined) {
      clearTimeout(dismissTimer.current);
      dismissTimer.current = undefined;
    }
  }, []);

  const closeImmediately = useCallback(() => {
    clearDismissTimer();
    tooltipHoveredRef.current = false;
    setOpen(false);
    setPos(null);
    if (closeActiveTooltip === closeImmediately) {
      closeActiveTooltip = null;
    }
  }, [clearDismissTimer]);

  const openTooltip = useCallback(() => {
    if (!enabled) return;
    clearDismissTimer();
    if (closeActiveTooltip && closeActiveTooltip !== closeImmediately) {
      closeActiveTooltip();
    }
    closeActiveTooltip = closeImmediately;
    setOpen(true);
  }, [clearDismissTimer, closeImmediately, enabled]);

  const scheduleDismiss = useCallback(() => {
    clearDismissTimer();
    dismissTimer.current = setTimeout(() => {
      dismissTimer.current = undefined;
      if (!triggerHoveredRef.current && !tooltipHoveredRef.current && !triggerFocusedRef.current) {
        closeImmediately();
      }
    }, dismissDelayMs);
  }, [clearDismissTimer, closeImmediately, dismissDelayMs]);

  useEffect(() => {
    if (!enabled) {
      dismissedRef.current = false;
      closeImmediately();
    }
  }, [enabled, closeImmediately]);

  useEffect(() => () => {
    clearDismissTimer();
    if (closeActiveTooltip === closeImmediately) {
      closeActiveTooltip = null;
    }
  }, [clearDismissTimer, closeImmediately]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      dismissedRef.current = triggerHoveredRef.current || triggerFocusedRef.current;
      closeImmediately();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, closeImmediately]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const tooltip = tooltipRef.current;
    if (!trigger || !tooltip) return;
    if (!trigger.isConnected) {
      closeImmediately();
      return;
    }
    const triggerRect = trigger.getBoundingClientRect();
    const tooltipRect = tooltip.getBoundingClientRect();
    setPos(
      placeTooltip(
        triggerRect,
        { width: tooltipRect.width, height: tooltipRect.height },
        { width: window.innerWidth, height: window.innerHeight },
        placement,
        align,
        gap,
      ),
    );
  }, [align, closeImmediately, gap, placement]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener('scroll', updatePosition, true);
    window.addEventListener('resize', updatePosition);
    const tooltip = tooltipRef.current;
    let observer: ResizeObserver | undefined;
    if (tooltip && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updatePosition);
      observer.observe(tooltip);
    }
    return () => {
      window.removeEventListener('scroll', updatePosition, true);
      window.removeEventListener('resize', updatePosition);
      observer?.disconnect();
    };
  }, [open, updatePosition]);

  const childProps = children.props;
  const childRef = childProps.ref;
  const setTriggerNode = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
    assignRef(childRef, node);
  }, [childRef]);

  const handleTriggerHoverEnter = useCallback(() => {
    triggerHoveredRef.current = true;
    clearDismissTimer();
    if (!dismissedRef.current) {
      openTooltip();
    }
  }, [clearDismissTimer, openTooltip]);

  const handleTriggerHoverLeave = useCallback(() => {
    triggerHoveredRef.current = false;
    if (!triggerFocusedRef.current) {
      dismissedRef.current = false;
      scheduleDismiss();
    }
  }, [scheduleDismiss]);

  const handleTooltipHoverEnter = useCallback(() => {
    tooltipHoveredRef.current = true;
    clearDismissTimer();
  }, [clearDismissTimer]);

  const handleTooltipHoverLeave = useCallback(() => {
    tooltipHoveredRef.current = false;
    if (!triggerHoveredRef.current && !triggerFocusedRef.current) {
      scheduleDismiss();
    }
  }, [scheduleDismiss]);

  const existingDescribedBy = childProps['aria-describedby'];
  const describedBy = open && enabled
    ? [existingDescribedBy, tooltipId].filter(Boolean).join(' ')
    : existingDescribedBy;

  const trigger = cloneElement(children, {
    ref: setTriggerNode,
    'aria-describedby': describedBy,
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      childProps.onPointerEnter?.(event);
      if (event.pointerType !== 'touch') {
        handleTriggerHoverEnter();
      }
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      childProps.onPointerLeave?.(event);
      if (event.pointerType !== 'touch') {
        handleTriggerHoverLeave();
      }
    },
    onMouseEnter: (event: MouseEvent<HTMLElement>) => {
      childProps.onMouseEnter?.(event);
      handleTriggerHoverEnter();
    },
    onMouseLeave: (event: MouseEvent<HTMLElement>) => {
      childProps.onMouseLeave?.(event);
      handleTriggerHoverLeave();
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      childProps.onFocus?.(event);
      triggerFocusedRef.current = true;
      dismissedRef.current = false;
      openTooltip();
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      childProps.onBlur?.(event);
      triggerFocusedRef.current = false;
      if (!triggerHoveredRef.current) {
        dismissedRef.current = false;
        if (!tooltipHoveredRef.current) {
          closeImmediately();
        }
      }
    },
  });

  const portalSurface = open && enabled && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={tooltipRef}
        id={tooltipId}
        role="tooltip"
        data-placement={pos?.placement ?? placement}
        className={contentClassName ? `ink-tooltip ${contentClassName}` : 'ink-tooltip'}
        style={{
          left: pos?.left ?? -9999,
          top: pos?.top ?? -9999,
          visibility: pos ? 'visible' : 'hidden',
        }}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') handleTooltipHoverEnter();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== 'touch') handleTooltipHoverLeave();
        }}
        onMouseEnter={handleTooltipHoverEnter}
        onMouseLeave={handleTooltipHoverLeave}
      >
        {content}
      </div>,
      document.body,
    )
    : null;

  return (
    <>
      {trigger}
      {portalSurface}
    </>
  );
}
