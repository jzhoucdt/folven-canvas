import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { applyInert } from './domCompat';

export function useInert(ref: RefObject<HTMLElement | null>, inert: boolean): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    return applyInert(element, inert);
  }, [ref, inert]);
}

export function useInertRef(inert: boolean): (node: HTMLElement | null) => void {
  const nodeRef = useRef<HTMLElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const inertRef = useRef(inert);
  inertRef.current = inert;

  useLayoutEffect(() => {
    cleanupRef.current?.();
    cleanupRef.current = nodeRef.current ? applyInert(nodeRef.current, inert) : null;
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, [inert]);

  return useCallback((node: HTMLElement | null) => {
    if (node === nodeRef.current) return;
    cleanupRef.current?.();
    cleanupRef.current = null;
    nodeRef.current = node;
    if (node) cleanupRef.current = applyInert(node, inertRef.current);
  }, []);
}
