import { useEffect, useRef, useState } from "react";

/**
 * The item last opened from a list here, not by a link, until the reader is
 * back from it: an item opened here takes focus, and its button takes it back.
 */
export function useVisitedKey(openKey: string | null) {
  const [visitedKey, setVisitedKey] = useState<string | null>(null);
  const previousOpenKeyRef = useRef(openKey);
  // Runs after the list's own effects, so the button has taken focus by then.
  useEffect(() => {
    const previousOpenKey = previousOpenKeyRef.current;
    previousOpenKeyRef.current = openKey;
    if (previousOpenKey !== null && previousOpenKey !== openKey) {
      setVisitedKey(null);
    }
  }, [openKey]);
  return [visitedKey, setVisitedKey] as const;
}
