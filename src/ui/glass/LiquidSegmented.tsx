import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { mountSpringLens } from './glassEngine';
import { useRovingTabindex } from './useRovingTabindex';

export interface LiquidSegmentOption<T> {
  value: T;
  label: ReactNode;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  dataProps?: Record<`data-${string}`, string>;
}

export interface LiquidSegmentedProps<T> {
  options: Array<LiquidSegmentOption<T>>;
  value: T;
  onChange: (value: T) => void;
  compact?: boolean;
  stretch?: boolean;
  ariaLabel?: string;
  className?: string;
  /** When set, expose tabs whose panels have IDs of `${tabsetId}-panel-${index}`. */
  tabsetId?: string;
}

export function LiquidSegmented<T>({ options, value, onChange, compact = false, stretch = false, ariaLabel, className, tabsetId }: LiquidSegmentedProps<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const changeRef = useRef(onChange);
  const optionsRef = useRef(options);
  changeRef.current = onChange;
  optionsRef.current = options;
  const roving = useRovingTabindex({
    count: options.length,
    activeIndex: options.findIndex((option) => Object.is(option.value, value)),
    isDisabled: (index) => Boolean(options[index]?.disabled),
    orientation: tabsetId ? 'horizontal' : 'both',
    onActivate: (index) => { const option = options[index]; if (option) onChange(option.value); },
  });

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const lens = mountSpringLens(root, {
      lensSelector: ':scope > .lg-segmented-lens',
      activeSelector: '[aria-checked="true"], [aria-selected="true"]',
      onDragSelect: (element) => {
        const index = Number(element.dataset.optionIndex);
        const option = optionsRef.current[index];
        if (option && !option.disabled) changeRef.current(option.value);
      },
    });
    return () => lens?.destroy();
  }, []);

  return (
    <div ref={rootRef} className={['lg-segmented', className, compact && 'is-compact', stretch && 'is-stretch'].filter(Boolean).join(' ')} role={tabsetId ? 'tablist' : 'radiogroup'} aria-label={ariaLabel}>
      <span className="lg-sel-lens lg-segmented-lens" aria-hidden="true" />
      {options.map((option, index) => (
        <button
          key={String(option.value)}
          type="button"
          role={tabsetId ? 'tab' : 'radio'}
          id={tabsetId ? `${tabsetId}-tab-${index}` : undefined}
          aria-controls={tabsetId ? `${tabsetId}-panel-${index}` : undefined}
          aria-selected={tabsetId ? Object.is(value, option.value) : undefined}
          aria-checked={tabsetId ? undefined : Object.is(value, option.value)}
          aria-label={option.ariaLabel}
          title={option.title}
          disabled={option.disabled}
          data-option-index={index}
          ref={roving.setItemRef(index)}
          tabIndex={roving.getTabIndex(index)}
          {...option.dataProps}
          onClick={() => onChange(option.value)}
          onKeyDown={(event) => roving.onKeyDown(event, index)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
