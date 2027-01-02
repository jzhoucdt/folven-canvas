import { useCallback, useLayoutEffect, type RefCallback, type RefObject } from 'react';
import { applyInert } from './domCompat';

export function useInert(ref: RefObject<HTMLElement | null>, inert: boolean): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    return applyInert(element, inert);
  }, [ref, inert]);
}

export function useInertRef(inert: boolean): RefCallback<HTMLElement> {
  return useCallback((node: HTMLElement | null) => {
    if (node) return applyInert(node, inert);
  }, [inert]);
}
