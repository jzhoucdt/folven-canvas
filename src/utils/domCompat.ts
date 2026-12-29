export function scrollToInstant(
  element: Pick<Element, 'scrollLeft' | 'scrollTop'> & { style?: CSSStyleDeclaration },
  left: number,
  top: number,
): void {
  const style = element.style;
  const previous = style?.scrollBehavior;
  if (style && previous !== 'auto') style.scrollBehavior = 'auto';
  element.scrollLeft = left;
  element.scrollTop = top;
  if (style && previous !== 'auto') style.scrollBehavior = previous ?? '';
}

export function traceRoundedRect(
  context: Pick<CanvasRenderingContext2D, 'moveTo' | 'lineTo' | 'arcTo' | 'closePath'> & {
    roundRect?: CanvasRenderingContext2D['roundRect'];
  },
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  if (typeof context.roundRect === 'function') {
    context.roundRect(x, y, width, height, radius);
    return;
  }
  const x0 = width < 0 ? x + width : x;
  const y0 = height < 0 ? y + height : y;
  const w = Math.abs(width);
  const h = Math.abs(height);
  const r = Math.max(0, Math.min(Number.isFinite(radius) ? radius : 0, w / 2, h / 2));
  if (r === 0) {
    context.moveTo(x0, y0);
    context.lineTo(x0 + w, y0);
    context.lineTo(x0 + w, y0 + h);
    context.lineTo(x0, y0 + h);
    context.closePath();
    return;
  }
  context.moveTo(x0 + r, y0);
  context.arcTo(x0 + w, y0, x0 + w, y0 + h, r);
  context.arcTo(x0 + w, y0 + h, x0, y0 + h, r);
  context.arcTo(x0, y0 + h, x0, y0, r);
  context.arcTo(x0, y0, x0 + w, y0, r);
  context.closePath();
}

let cachedRtfCtor: typeof Intl.RelativeTimeFormat | undefined;
const cachedRtfByLocale = new Map<string, Intl.RelativeTimeFormat | null>();

const ZH_UNIT_LABELS: Record<Intl.RelativeTimeFormatUnit, string> = {
  year: '年',
  years: '年',
  quarter: '个季度',
  quarters: '个季度',
  month: '个月',
  months: '个月',
  week: '周',
  weeks: '周',
  day: '天',
  days: '天',
  hour: '小时',
  hours: '小时',
  minute: '分钟',
  minutes: '分钟',
  second: '秒钟',
  seconds: '秒钟',
};

function formatRelativeTimeZhFallback(value: number, unit: Intl.RelativeTimeFormatUnit): string {
  const normalized = unit.endsWith('s') ? unit.slice(0, -1) : unit;
  if (normalized === 'second' && value === 0) return '现在';
  if (normalized === 'day') {
    if (value === 0) return '今天';
    if (value === -1) return '昨天';
    if (value === -2) return '前天';
    if (value === 1) return '明天';
    if (value === 2) return '后天';
  } else if (normalized === 'week') {
    if (value === 0) return '本周';
    if (value === -1) return '上周';
    if (value === 1) return '下周';
  } else if (normalized === 'month') {
    if (value === 0) return '本月';
    if (value === -1) return '上个月';
    if (value === 1) return '下个月';
  } else if (normalized === 'year') {
    if (value === 0) return '今年';
    if (value === -1) return '去年';
    if (value === 1) return '明年';
  }
  const label = ZH_UNIT_LABELS[unit] ?? normalized;
  const abs = Math.abs(value);
  return value < 0 ? `${abs}${label}前` : `${abs}${label}后`;
}

function formatRelativeTimeEnFallback(value: number, unit: Intl.RelativeTimeFormatUnit): string {
  const normalized = unit.endsWith('s') ? unit.slice(0, -1) : unit;
  if (normalized === 'second' && value === 0) return 'now';
  if (normalized === 'day') {
    if (value === 0) return 'today';
    if (value === -1) return 'yesterday';
    if (value === 1) return 'tomorrow';
  } else if (normalized === 'week') {
    if (value === 0) return 'this week';
    if (value === -1) return 'last week';
    if (value === 1) return 'next week';
  } else if (normalized === 'month') {
    if (value === 0) return 'this month';
    if (value === -1) return 'last month';
    if (value === 1) return 'next month';
  } else if (normalized === 'year') {
    if (value === 0) return 'this year';
    if (value === -1) return 'last year';
    if (value === 1) return 'next year';
  }
  const abs = Math.abs(value);
  const label = abs === 1 ? normalized : `${normalized}s`;
  return value < 0 ? `${abs} ${label} ago` : `in ${abs} ${label}`;
}

export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  locale = 'zh-CN',
): string {
  const Ctor = typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
    ? Intl.RelativeTimeFormat
    : undefined;
  if (Ctor) {
    if (cachedRtfCtor !== Ctor) {
      cachedRtfCtor = Ctor;
      cachedRtfByLocale.clear();
    }
    let formatter = cachedRtfByLocale.get(locale);
    if (formatter === undefined) {
      try {
        formatter = new Ctor(locale, { numeric: 'auto' });
      } catch {
        formatter = null;
      }
      cachedRtfByLocale.set(locale, formatter);
    }
    if (formatter) return formatter.format(value, unit);
  }
  return locale.toLowerCase().startsWith('zh')
    ? formatRelativeTimeZhFallback(value, unit)
    : formatRelativeTimeEnFallback(value, unit);
}

export function formatRelativeTimeZh(value: number, unit: Intl.RelativeTimeFormatUnit): string {
  return formatRelativeTime(value, unit, 'zh-CN');
}

export function safeMatchMedia(query: string): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  return window.matchMedia(query);
}

export function matchesMedia(query: string, fallback = false): boolean {
  return safeMatchMedia(query)?.matches ?? fallback;
}

export type MediaQueryChangeListener = (event: MediaQueryListEvent) => void;

type LegacyMediaQueryList = MediaQueryList & {
  addListener?: (listener: MediaQueryChangeListener) => void;
  removeListener?: (listener: MediaQueryChangeListener) => void;
};

export function subscribeMediaQuery(
  mql: MediaQueryList | null | undefined,
  listener: MediaQueryChangeListener,
): () => void {
  if (!mql) return () => {};
  const legacy = mql as LegacyMediaQueryList;
  if (typeof legacy.addEventListener === 'function') {
    legacy.addEventListener('change', listener);
    return () => {
      legacy.removeEventListener?.('change', listener);
    };
  }
  if (typeof legacy.addListener === 'function') {
    legacy.addListener(listener);
    return () => {
      legacy.removeListener?.(listener);
    };
  }
  return () => {};
}

export function observeResize(element: Element, onResize: () => void): () => void {
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => onResize());
    observer.observe(element);
    return () => observer.disconnect();
  }
  if (typeof window !== 'undefined') {
    const listener = () => onResize();
    window.addEventListener('resize', listener);
    return () => window.removeEventListener('resize', listener);
  }
  return () => {};
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button',
  'input',
  'select',
  'textarea',
  'iframe',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]',
  'summary',
].join(', ');

export function supportsNativeInert(): boolean {
  return typeof HTMLElement !== 'undefined' && 'inert' in HTMLElement.prototype;
}

export function applyInert(element: HTMLElement, inert: boolean): () => void {
  if (supportsNativeInert()) {
    element.inert = inert;
    if (!inert) return () => {};
    return () => {
      element.inert = false;
    };
  }

  if (!inert) return () => {};

  const prevPointerEvents = element.style.getPropertyValue('pointer-events');
  const prevPointerEventsPriority = element.style.getPropertyPriority('pointer-events');
  const changedPointerEvents = prevPointerEvents !== 'none';
  if (changedPointerEvents) {
    element.style.setProperty('pointer-events', 'none');
  }

  const prevAriaHidden = element.getAttribute('aria-hidden');
  const changedAriaHidden = prevAriaHidden !== 'true';
  if (changedAriaHidden) {
    element.setAttribute('aria-hidden', 'true');
  }

  const active = element.ownerDocument?.activeElement;
  if (active instanceof HTMLElement && element.contains(active)) {
    active.blur();
  }

  const savedTabIndices = new Map<HTMLElement, string | null>();
  const disableElement = (node: Element) => {
    if (!(node instanceof HTMLElement) || savedTabIndices.has(node)) return;
    savedTabIndices.set(node, node.getAttribute('tabindex'));
    node.tabIndex = -1;
  };
  const disableTree = (root: Element) => {
    if (root !== element && root.matches(FOCUSABLE_SELECTOR)) {
      disableElement(root);
    }
    for (const descendant of root.querySelectorAll(FOCUSABLE_SELECTOR)) {
      disableElement(descendant);
    }
  };

  if (element.hasAttribute('tabindex')) {
    disableElement(element);
  }
  disableTree(element);

  let mutationObserver: MutationObserver | undefined;
  if (typeof MutationObserver !== 'undefined') {
    mutationObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (added instanceof Element) {
            disableTree(added);
          }
        }
      }
    });
    mutationObserver.observe(element, { childList: true, subtree: true });
  }

  return () => {
    mutationObserver?.disconnect();
    if (changedPointerEvents && element.style.getPropertyValue('pointer-events') === 'none') {
      if (prevPointerEvents) {
        element.style.setProperty('pointer-events', prevPointerEvents, prevPointerEventsPriority);
      } else {
        element.style.removeProperty('pointer-events');
      }
    }
    if (changedAriaHidden && element.getAttribute('aria-hidden') === 'true') {
      if (prevAriaHidden === null) {
        element.removeAttribute('aria-hidden');
      } else {
        element.setAttribute('aria-hidden', prevAriaHidden);
      }
    }
    for (const [node, prevTabIndex] of savedTabIndices) {
      if (prevTabIndex === null) {
        node.removeAttribute('tabindex');
      } else {
        node.setAttribute('tabindex', prevTabIndex);
      }
    }
  };
}
