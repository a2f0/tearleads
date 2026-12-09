import { useCallback, useEffect, useRef, useState } from "react";

export const SEARCH_DEBOUNCE_MS = 130;

/**
 * The query a search box shows (`query`) and the one a search runs
 * (`effectiveQuery`), which trails typing by a short debounce. Clearing the box
 * clears both at once, so an emptied query never waits on the timer.
 */
export function useDebouncedSearchQuery(initialQuery: string) {
  const [query, setQueryState] = useState(initialQuery);
  const [effectiveQuery, setEffectiveQuery] = useState(initialQuery);
  const effectiveQueryRef = useRef(effectiveQuery);
  effectiveQueryRef.current = effectiveQuery;

  useEffect(() => {
    if (query.trim().length === 0) {
      setEffectiveQuery("");
      return;
    }
    if (query === effectiveQueryRef.current) {
      return;
    }
    const timer = setTimeout(() => {
      setEffectiveQuery(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const setQuery = useCallback((value: string) => {
    setQueryState(value);
    if (value.trim().length === 0) {
      setEffectiveQuery("");
    }
  }, []);

  const setImmediateQuery = useCallback((value: string) => {
    setQueryState(value);
    setEffectiveQuery(value);
  }, []);

  return { effectiveQuery, query, setImmediateQuery, setQuery };
}
