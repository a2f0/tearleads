import { type RefObject, useEffect, useRef } from "react";

/**
 * Focuses the element as it first appears, when asked to then. A later change
 * of mind neither takes focus nor gives it back.
 */
export function useFocusOnMount<Element extends HTMLElement>(
  focusOnMount: boolean,
): RefObject<Element | null> {
  const elementRef = useRef<Element>(null);
  const focusOnMountRef = useRef(focusOnMount);
  useEffect(() => {
    if (focusOnMountRef.current) {
      elementRef.current?.focus();
    }
  }, []);
  return elementRef;
}
