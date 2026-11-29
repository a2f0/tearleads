import type {
  RemoteHydrationRequestInput,
  RemoteHydrationRequestState,
} from "./remoteHydrationRequestTypes";

export function hasRemoteHydrationPrerequisites(
  state: RemoteHydrationRequestState,
): boolean {
  return (
    (state.runtime.liveHydrationStatus?.() ?? "ready") === "ready" &&
    state.runtime.infra.dbStatus === "ready" &&
    state.runtime.auth.isAuthenticated &&
    state.runtime.state.online
  );
}

/**
 * Retain a hydration for recovery when its prerequisites disappeared mid-run,
 * or when a full-reset crawl (such as organization resume catch-up) did not
 * complete every lane because of a transient listing failure while online.
 */
export function shouldRetainAfterHydration(input: {
  readonly hydratedCompletely: boolean;
  readonly request: RemoteHydrationRequestInput;
}): boolean {
  const { hydratedCompletely, request } = input;
  return (
    !hasRemoteHydrationPrerequisites(request.state) ||
    (!hydratedCompletely &&
      request.resetAllLaneWatermarks === true &&
      request.retainOnReset !== false &&
      !request.reconnect)
  );
}

export function shouldScheduleSyncAfterHydration(input: {
  readonly appliedRemoteContainerChange: boolean;
  readonly request: RemoteHydrationRequestInput;
  readonly rootLaneHydratedBeforeRequest: boolean;
}): boolean {
  const { request } = input;
  const { state } = request;
  return (
    (((request.scheduleSyncOnHydrationChange ?? true) &&
      (input.appliedRemoteContainerChange ||
        (!input.rootLaneHydratedBeforeRequest && state.rootLaneHydrated))) ||
      request.scheduleSyncAfterHydration === true) &&
    state.snapshot.ready &&
    state.runtime.auth.isAuthenticated &&
    state.runtime.state.online
  );
}
