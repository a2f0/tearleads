import type { EngineClient } from "@tearleads/client-sdk";
import { hasPendingEngineDocumentWrites } from "@tearleads/client-sdk/engine-workflows";
import { useEffect } from "react";
import {
  isReloadDiscardingPageDocumentWrites,
  registerPageDocumentWrites,
} from "./pageDocumentWrites";

/**
 * Ask before leaving the page while any open document still holds local edits
 * that have not reached SQLite.
 *
 * Document writes reach SQLite through a queue that lives only in memory, and
 * `pagehide` must terminate the engine worker synchronously so its OPFS access
 * handles are free for the next page (see useReleaseEngineOnPageHide). Any
 * edit still queued at that point is lost, so `beforeunload` is the only chance
 * to keep it: cancelling the unload gives the queue time to drain.
 *
 * Browsers only show the prompt after the page has had user activation, and
 * native shells (Capacitor WebView, Electrobun) may ignore it entirely; there
 * the guard is a harmless no-op. So a reload the app itself starts asks
 * first: the same check is registered for the page while mounted
 * (`registerPageDocumentWrites`), and once its user chose to lose the edits,
 * that reload asks nothing more (`reloadDiscardingPageDocumentWrites`).
 */
export function useWarnBeforeUnloadWithPendingDocumentWrites(
  engineClient: EngineClient | null,
  hasPendingWrites: (
    client: EngineClient | null,
  ) => boolean = hasPendingEngineDocumentWrites,
): void {
  useEffect(() => {
    if (typeof window === "undefined" || !engineClient) {
      return;
    }

    const pending = () => hasPendingWrites(engineClient);
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      // The app already asked about these edits before its own reload.
      if (isReloadDiscardingPageDocumentWrites() || !pending()) {
        return;
      }
      event.preventDefault();
      // Older browsers only prompt when returnValue is set.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    const unregister = registerPageDocumentWrites(pending);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      unregister();
    };
  }, [engineClient, hasPendingWrites]);
}
