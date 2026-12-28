import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from 'react';

export interface FormFieldControlProps {
  id: string;
  'aria-invalid'?: true;
  'aria-describedby'?: string;
  'aria-required'?: true;
}

type FormFieldChildProps = {
  id?: string;
  'aria-invalid'?: boolean | 'true' | 'false' | 'grammar' | 'spelling';
  'aria-describedby'?: string;
  'aria-required'?: boolean | 'true' | 'false';
};

export interface FormFieldProps {
  id?: string;
  label?: ReactNode;
  description?: ReactNode;
  error?: string;
  /** Announce inline error as a live alert region. Defaults to true; set to false for secondary invalid fields when multiple fields fail simultaneously. */
  announceError?: boolean;
  required?: boolean;
  describedBy?: string;
  className?: string;
  labelClassName?: string;
  descriptionClassName?: string;
  errorClassName?: string;
  footer?: ReactNode;
  children: ReactElement<FormFieldChildProps> | ((controlProps: FormFieldControlProps) => ReactNode);
}

function mergeDescribedBy(...sources: (string | undefined)[]): string | undefined {
  const tokens: string[] = [];
  for (const source of sources) {
    if (!source) continue;
    for (const token of source.trim().split(/\s+/)) {
      if (token && !tokens.includes(token)) tokens.push(token);
    }
  }
  return tokens.length > 0 ? tokens.join(' ') : undefined;
}

export function FormField({
  id,
  label,
  description,
  error,
  announceError = true,
  required,
  describedBy,
  className,
  labelClassName = 'apple-row-title',
  descriptionClassName = 'apple-row-desc',
  errorClassName = 'ink-form-field-error',
  footer,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const childElement = typeof children === 'function' ? undefined : (isValidElement(children) ? children : undefined);
  const childId = typeof childElement?.props.id === 'string' && childElement.props.id.trim()
    ? childElement.props.id
    : undefined;
  const controlId = id?.trim() || childId || generatedId;
  const hasDescription = description !== undefined && description !== null && description !== '';
  const hasError = Boolean(error?.trim());
  const descriptionId = hasDescription ? `${controlId}-description` : undefined;
  const errorId = hasError ? `${controlId}-error` : undefined;

  const mergedDescribedBy = mergeDescribedBy(
    childElement?.props['aria-describedby'],
    describedBy,
    descriptionId,
    errorId,
  );

  const controlProps: FormFieldControlProps = {
    id: controlId,
    ...(hasError ? { 'aria-invalid': true as const } : {}),
    ...(mergedDescribedBy ? { 'aria-describedby': mergedDescribedBy } : {}),
    ...(required ? { 'aria-required': true as const } : {}),
  };

  let control: ReactNode;
  if (typeof children === 'function') {
    control = children(controlProps);
  } else if (childElement) {
    control = cloneElement(childElement, {
      id: controlId,
      'aria-invalid': hasError ? true : childElement.props['aria-invalid'],
      'aria-describedby': mergedDescribedBy,
      ...(required && childElement.props['aria-required'] === undefined ? { 'aria-required': true } : {}),
    });
  } else {
    control = children;
  }

  return (
    <div className={className}>
      {label !== undefined && label !== null && label !== '' && (
        <label htmlFor={controlId} className={labelClassName}>
          {label}
        </label>
      )}
      {control}
      {hasDescription && (
        <p id={descriptionId} className={descriptionClassName}>
          {description}
        </p>
      )}
      {hasError && (
        <p id={errorId} role={announceError ? 'alert' : undefined} className={errorClassName}>
          {error}
        </p>
      )}
      {footer}
    </div>
  );
}
