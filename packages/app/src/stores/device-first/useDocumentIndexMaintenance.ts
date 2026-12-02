import type { DocumentIndexes } from "@tearleads/client-sdk";
import { useEffect } from "react";

/**
 * Keeps the scope's local search and calendar indexes current for as long as
 * the app shell is mounted, so seeded or synced documents are searchable and
 * on the calendar before either mini-app opens. Window focus requests a
 * refresh, since another tab may have written to the shared database.
 */
export function useDocumentIndexMaintenance(
  documentIndexes: DocumentIndexes,
): void {
  useEffect(() => {
    const release = documentIndexes.retain();
    const handleFocus = () => documentIndexes.requestRefresh();
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
      release();
    };
  }, [documentIndexes]);
}
