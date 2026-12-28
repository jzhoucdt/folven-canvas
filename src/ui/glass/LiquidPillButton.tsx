import type { ButtonHTMLAttributes } from 'react';
import type { RefractBucketId } from './LiquidSurface';

export type LiquidPillVariant = 'ghost' | 'subtle' | 'prominent' | 'danger';
export type LiquidPillSize = 'sm' | 'md' | 'lg';
export interface LiquidPillButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: LiquidPillVariant;
  size?: LiquidPillSize;
  iconOnly?: boolean;
  active?: boolean;
  bucket?: RefractBucketId;
}

export function LiquidPillButton({
  variant = 'subtle', size = 'md', iconOnly = false, active = false, bucket, className, children, type = 'button', style, ...props
}: LiquidPillButtonProps) {
  const classNames = [
    'lg-control', 'lg-pill-button', variant === 'prominent' && 'lg-btn-prominent',
    `is-${variant}`, `is-${size}`, iconOnly && 'is-icon-only', active && 'is-active', className,
  ].filter(Boolean).join(' ');
  const bucketKey = bucket ? bucket.replace(/^lg-refract-/, '') : undefined;
  return (
    <button {...props} type={type} className={classNames} style={style} aria-pressed={active || undefined}>
      {bucketKey && <span className="lg-refract-backdrop" data-refract-bucket={bucketKey} aria-hidden="true" />}
      {children}
    </button>
  );
}
