export interface SelectionToolbarViewport {
  width: number;
  height: number;
}

export interface SelectionToolbarSize {
  width: number;
  height: number;
}

export interface SelectionToolbarPlacement {
  left: number;
  bottom: number;
  top: number;
  maxWidth: number;
  maxHeight: number;
}

const EDGE_MARGIN = 6;
export const SELECTION_TOOLBAR_TOP_INSET = 100;
export const SELECTION_TOOLBAR_BOTTOM_INSET = 84;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function clampCropActionBarTop(
  rawTop: number,
  viewportHeight: number,
  minTop = SELECTION_TOOLBAR_TOP_INSET,
): number {
  const safeHeight = Math.max(0, viewportHeight);
  const maxBottom = Math.max(0, safeHeight - SELECTION_TOOLBAR_BOTTOM_INSET);
  const effectiveMinTop = Math.min(minTop, maxBottom);
  return clamp(rawTop, effectiveMinTop, maxBottom);
}

export function placeSelectionToolbar(
  anchor: { x: number; aboveBottom: number; belowBottom: number },
  size: SelectionToolbarSize,
  viewport: SelectionToolbarViewport,
  minTop = SELECTION_TOOLBAR_TOP_INSET,
): SelectionToolbarPlacement {
  const safeWidth = Math.max(0, viewport.width);
  const safeHeight = Math.max(0, viewport.height);
  const horizontalEdge = Math.min(EDGE_MARGIN, safeWidth / 2);
  const verticalEdge = Math.min(EDGE_MARGIN, safeHeight / 2);
  const maxWidth = Math.max(0, safeWidth - horizontalEdge * 2);
  const width = Math.min(Math.max(0, size.width), maxWidth);
  const maxHeight = Math.max(0, safeHeight - verticalEdge * 2);
  const height = Math.min(Math.max(0, size.height), maxHeight);
  const left = clamp(anchor.x, horizontalEdge + width / 2, safeWidth - horizontalEdge - width / 2);
  const bottomInset = Math.max(verticalEdge, SELECTION_TOOLBAR_BOTTOM_INSET);
  const maxBottom = Math.max(verticalEdge + height, safeHeight - bottomInset);
  const maxTop = maxBottom - height;
  const effectiveMinTop = Math.min(Math.max(verticalEdge, minTop), maxTop);
  const aboveTop = anchor.aboveBottom - height;
  const belowTop = anchor.belowBottom - height;
  const aboveFits = aboveTop >= effectiveMinTop && anchor.aboveBottom <= maxBottom;
  const belowFits = belowTop >= effectiveMinTop && anchor.belowBottom <= maxBottom;
  const bottom = aboveFits || !belowFits ? anchor.aboveBottom : anchor.belowBottom;
  const top = clamp(bottom - height, effectiveMinTop, maxTop);

  return { left, bottom: top + height, top, maxWidth, maxHeight };
}

export function placeSelectionPanel(
  toolbar: SelectionToolbarPlacement,
  width: number,
  viewport: SelectionToolbarViewport,
): { offset: number; width: number; above: boolean; maxHeight: number } {
  const safeWidth = Math.max(0, viewport.width);
  const horizontalEdge = Math.min(EDGE_MARGIN, safeWidth / 2);
  const verticalEdge = Math.min(EDGE_MARGIN, Math.max(0, viewport.height) / 2);
  const panelWidth = Math.min(Math.max(0, width), Math.max(0, safeWidth - horizontalEdge * 2));
  const center = clamp(toolbar.left, horizontalEdge + panelWidth / 2, safeWidth - horizontalEdge - panelWidth / 2);
  const aboveSpace = Math.max(0, toolbar.top - verticalEdge - 6);
  const belowSpace = Math.max(0, viewport.height - toolbar.bottom - verticalEdge - 6);
  const above = belowSpace < Math.min(198, aboveSpace);

  return {
    offset: center - toolbar.left,
    width: panelWidth,
    above,
    maxHeight: Math.max(0, above ? aboveSpace : belowSpace),
  };
}
