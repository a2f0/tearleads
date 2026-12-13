import type { SQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import { type RefObject, useEffect, useRef } from "react";
import type { EngineHostContextValue } from "../engine/EngineProvider";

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
    // same-origin page closes the predecessor's SQLite and engine handles on
    // the host process (and may have mutated persisted state). `pageshow` with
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

// Release the worker on page unload so its persistent SAHPool VFS frees its
// exclusive OPFS access handles before the next page boots.
//
// This is the crux of the reload fix. On a hard reload/navigation React never
// unmounts, so the lifecycle cleanup that would destroy the runtime does not
// run; the old page's worker keeps its OPFS handles, and the browser may keep
// that discarded worker alive long enough that the *next* page's SAHPool install
// loses the lock-contention race and the database fails to boot. `pagehide` is
// the reliable unload signal (it also covers bfcache eviction, unlike
// `beforeunload`).
//
// We terminate the worker *synchronously* here rather than going through the
// async graceful close: an unload handler has no time to await a worker
// round-trip, and terminating the worker thread releases its OPFS handles
// promptly. This also covers a killed worker whose graceful close is still
// pending: runtimeRef has already been cleared so the user can spawn a fresh
// worker after release, but a hard reload still needs to tear down the old
// runtime immediately. If the termination loses the race with the
// back/forward cache's freeze, the next page's runtime evicts this cached page
// (`evictCachedDatabasePages` in `@tearleads/sqlite-worker`), and the
// worker-side install retry covers the time the eviction takes.
export function useReleaseRuntimeOnPageHide(
  runtimeRef: RefObject<SQLiteRuntime | null>,
  runtimeReleaseRef?: RefObject<{
    readonly runtime: SQLiteRuntime | null;
  } | null>,
  releaseOnPageHide = true,
) {
  usePageHideTerminateAndBfcacheReload(() => {
    const activeRuntime = runtimeRef.current;
    const releasingRuntime = runtimeReleaseRef?.current?.runtime ?? null;
    activeRuntime?.terminateNow();
    if (releasingRuntime && releasingRuntime !== activeRuntime) {
      releasingRuntime.terminateNow();
    }
  }, releaseOnPageHide);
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
