import { useCallback, useMemo, useRef, useState } from 'react';

export type FieldErrorMap<Field extends string = string> = Partial<Record<Field, string>>;

export interface SetFieldErrorOptions {
  focus?: boolean;
}

export interface SetFieldErrorsOptions<Field extends string = string> {
  focusFirst?: boolean;
  fieldOrder?: readonly Field[];
}

export interface UseFieldErrorsResult<Field extends string = string> {
  fieldErrors: FieldErrorMap<Field>;
  formError: string;
  firstErrorField: Field | undefined;
  hasFieldErrors: boolean;
  setFieldError: (field: Field, message: string, options?: SetFieldErrorOptions) => void;
  setFieldErrors: (errors: FieldErrorMap<Field>, options?: SetFieldErrorsOptions<Field>) => void;
  clearFieldError: (field: Field) => void;
  clearAllErrors: () => void;
  setFormError: (message: string) => void;
  registerField: (field: Field) => (element: HTMLElement | null) => void;
  focusFirstInvalid: (errors?: FieldErrorMap<Field>, fieldOrder?: readonly Field[]) => boolean;
  isPrimaryError: (field: Field) => boolean;
}

function cleanErrorMap<Field extends string>(errors: FieldErrorMap<Field>): FieldErrorMap<Field> {
  const next: FieldErrorMap<Field> = {};
  for (const [key, value] of Object.entries(errors) as [Field, string | undefined][]) {
    if (typeof value === 'string' && value.trim()) next[key] = value;
  }
  return next;
}

export function useFieldErrors<Field extends string = string>(): UseFieldErrorsResult<Field> {
  const [fieldErrors, setFieldErrorsState] = useState<FieldErrorMap<Field>>({});
  const [formError, setFormError] = useState('');
  const fieldErrorsRef = useRef<FieldErrorMap<Field>>({});
  const fieldNodesRef = useRef<Partial<Record<Field, HTMLElement | null>>>({});
  const refCallbacksRef = useRef<Map<Field, (element: HTMLElement | null) => void>>(new Map());

  const focusFirstInvalid = useCallback((
    errors?: FieldErrorMap<Field>,
    fieldOrder?: readonly Field[],
  ): boolean => {
    const source = errors ?? fieldErrorsRef.current;
    const keys = fieldOrder ?? (Object.keys(source) as Field[]);
    for (const key of keys) {
      const message = source[key];
      if (!message?.trim()) continue;
      const node = fieldNodesRef.current[key];
      if (node && typeof node.focus === 'function') {
        node.focus();
        return true;
      }
    }
    return false;
  }, []);

  const setFieldError = useCallback((field: Field, message: string, options?: SetFieldErrorOptions) => {
    const trimmed = message.trim();
    setFieldErrorsState((prev) => {
      const next: FieldErrorMap<Field> = { ...prev };
      if (trimmed) next[field] = message;
      else delete next[field];
      fieldErrorsRef.current = next;
      return next;
    });
    if (trimmed && options?.focus) {
      const node = fieldNodesRef.current[field];
      if (node && typeof node.focus === 'function') node.focus();
    }
  }, []);

  const setFieldErrors = useCallback((
    errors: FieldErrorMap<Field>,
    options?: SetFieldErrorsOptions<Field>,
  ) => {
    const cleaned = cleanErrorMap(errors);
    fieldErrorsRef.current = cleaned;
    setFieldErrorsState(cleaned);
    if (options?.focusFirst) {
      focusFirstInvalid(cleaned, options.fieldOrder);
    }
  }, [focusFirstInvalid]);

  const clearFieldError = useCallback((field: Field) => {
    setFieldErrorsState((prev) => {
      if (!prev[field]) return prev;
      const next: FieldErrorMap<Field> = { ...prev };
      delete next[field];
      fieldErrorsRef.current = next;
      return next;
    });
  }, []);

  const clearAllErrors = useCallback(() => {
    fieldErrorsRef.current = {};
    setFieldErrorsState({});
    setFormError('');
  }, []);

  const registerField = useCallback((field: Field) => {
    let callback = refCallbacksRef.current.get(field);
    if (!callback) {
      callback = (element: HTMLElement | null) => {
        if (element) fieldNodesRef.current[field] = element;
        else delete fieldNodesRef.current[field];
      };
      refCallbacksRef.current.set(field, callback);
    }
    return callback;
  }, []);

  const firstErrorField = useMemo(() => {
    for (const [key, value] of Object.entries(fieldErrors) as [Field, string | undefined][]) {
      if (value?.trim()) return key;
    }
    return undefined;
  }, [fieldErrors]);

  const hasFieldErrors = firstErrorField !== undefined;

  const isPrimaryError = useCallback(
    (field: Field) => Boolean(fieldErrors[field]?.trim()) && firstErrorField === field,
    [fieldErrors, firstErrorField],
  );

  return {
    fieldErrors,
    formError,
    firstErrorField,
    hasFieldErrors,
    setFieldError,
    setFieldErrors,
    clearFieldError,
    clearAllErrors,
    setFormError,
    registerField,
    focusFirstInvalid,
    isPrimaryError,
  };
}
