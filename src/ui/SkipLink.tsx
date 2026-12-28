import type { MouseEvent } from 'react';

export interface SkipLinkProps {
  targetId?: string;
  label?: string;
  className?: string;
}

export function SkipLink({ targetId = 'main-content', label = '跳到主要内容', className }: SkipLinkProps) {
  const normalizedTargetId = targetId.replace(/^#/, '');

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    const target = document.getElementById(normalizedTargetId);
    if (target instanceof HTMLElement) {
      target.focus();
    }
  }

  return (
    <a
      href={`#${normalizedTargetId}`}
      data-no-drag=""
      onClick={handleClick}
      className={[
        'fv-skip-link sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[120]',
        'focus:inline-flex focus:items-center focus:px-3.5 focus:py-2',
        'rounded-[var(--fv-r-sm)] border border-[var(--fv-border-strong)]',
        'bg-[var(--fv-bg-canvas)] text-sm font-medium text-[var(--fv-ink-primary)]',
        'no-underline shadow-[var(--fv-shadow-md)]',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {label}
    </a>
  );
}
