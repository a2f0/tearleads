import { useEffect, useRef } from "react";
import type { EngineHostContextValue } from "../engine/engineProviderTypes";

function usePageHideTerminateAndBfcacheReload(
  onPageHide: () => void,
  releaseOnPageHide: boolean,
): void {
  const onPageHideRef = useRef(onPageHide);
  onPageHideRef.current = onPageHide;

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handlePageHide = () => {
      onPageHideRef.current();
    };
    // If the page is restored from the back-forward cache, an OPFS worker we
    // terminated on `pagehide` is gone and on native hosts a subsequent
    // same-origin page closes the predecessor's engine handles on the host
    // process (and may have mutated persisted state). `pageshow` with
    // `event.persisted` is the bfcache restore signal; reload to re-initialize
    // cleanly rather than running against closed handles or stale store state.
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        window.location.reload();
      }
    };
    if (releaseOnPageHide) {
      window.addEventListener("pagehide", handlePageHide);
    }
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      if (releaseOnPageHide) {
        window.removeEventListener("pagehide", handlePageHide);
      }
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [releaseOnPageHide]);
}

/**
 * Releases the active Rust engine synchronously on `pagehide` so its OPFS
 * `SyncAccessHandle` locks drop before the next page or bfcache restore boots,
 * and reloads on persisted `pageshow` restores.
 */
export function useReleaseEngineOnPageHide(
  engineHost: Pick<EngineHostContextValue, "terminateNow"> | null,
  releaseOnPageHide = true,
): void {
  usePageHideTerminateAndBfcacheReload(() => {
    engineHost?.terminateNow();
  }, releaseOnPageHide);
}
