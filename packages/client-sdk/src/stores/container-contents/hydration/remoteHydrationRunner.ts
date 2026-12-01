import {
  createGenerationGuardedHydrationHost,
  hydrateRemoteContainers,
  StaleRemoteHydrationError,
} from "../../../workflows/container-contents/remoteHydration";
import { isDatabaseUnavailableError } from "../../../workflows/container-contents/syncLane";
import { refreshLocalContainerStates } from "../localRefresh";
import type { RemoteHydrationRequestInput } from "./remoteHydrationRequestTypes";

function finalizeGuardedRemoteHydration(input: {
  readonly appliedRemoteContainerChange: boolean;
  readonly canScheduleSync: () => boolean;
  readonly hydrationPromise: Promise<void>;
  readonly isCurrent: () => boolean;
  readonly onResetRetry: () => Promise<void>;
  readonly onRetainInterrupted: () => void;
  readonly request: RemoteHydrationRequestInput;
  readonly retainInterruptedHydration: boolean;
  readonly rootLaneHydratedBeforeRequest: boolean;
}): Promise<void> | undefined {
  const { request } = input;
  const { scheduleSync, state } = request;
  const shouldRetryAfterReset = !input.isCurrent();
  const deferredRootRecovery =
    state.remoteHydrationPromise === input.hydrationPromise &&
    state.deferredStaleRootRecovery === true;
  if (state.remoteHydrationPromise === input.hydrationPromise) {
    state.deferredStaleRootRecovery = false;
    state.remoteHydrationPromise = null;
    state.remoteHydrationGeneration = null;
    state.remoteHydrationStructuralGeneration = null;
  }
  if (
    input.canScheduleSync() &&
    (deferredRootRecovery ||
      ((request.scheduleSyncOnHydrationChange ?? true) &&
        (input.appliedRemoteContainerChange ||
          (!input.rootLaneHydratedBeforeRequest && state.rootLaneHydrated))) ||
      request.scheduleSyncAfterHydration)
  ) {
    scheduleSync();
  }
  if (shouldRetryAfterReset) return input.onResetRetry();
  if (input.retainInterruptedHydration) input.onRetainInterrupted();
  return undefined;
}

export function runGuardedRemoteHydration(input: {
  readonly followDiscoveredParentLanes: boolean;
  readonly hasPrerequisites: () => boolean;
  readonly isCurrent: () => boolean;
  readonly onResetRetry: () => Promise<void>;
  readonly onRetainInterrupted: () => void;
  readonly parentIds: ReadonlyArray<string | null> | undefined;
  readonly request: RemoteHydrationRequestInput;
}): Promise<void> {
  const { isCurrent, request } = input;
  const { host, scheduleSync, state } = request;
  let appliedRemoteContainerChange = false;
  let retainInterruptedHydration = false;
  const onFullyHydrated = request.recreateOnFullyHydratedAtStart
    ? request.recreateOnFullyHydratedAfterReset?.()
    : request.onFullyHydrated;
  const hydrationHost = createGenerationGuardedHydrationHost({
    host,
    isCurrent,
  });
  const rootLaneHydratedBeforeRequest = state.rootLaneHydrated;
  const canScheduleSync = () =>
    isCurrent() &&
    state.snapshot.ready &&
    state.runtime.auth.isAuthenticated &&
    state.runtime.state.online;
  state.remoteHydrationGeneration = state.lifecycleGeneration;
  state.remoteHydrationStructuralGeneration = state.structuralGeneration;
  const hydrationPromise = refreshLocalContainerStates({
    host: hydrationHost,
    stillCurrent: request.reconnect?.isCurrent,
    state,
  })
    .then(() =>
      isCurrent()
        ? hydrateRemoteContainers({
            followDiscoveredParentLanes: input.followDiscoveredParentLanes,
            host: hydrationHost,
            isCurrent,
            onBatchApplied: () => {
              if (
                (request.scheduleSyncOnHydrationChange ?? true) &&
                canScheduleSync()
              ) {
                scheduleSync();
              }
            },
            onFullyHydrated,
            reconnect: request.reconnect,
            parentIds: input.parentIds,
            resetAllLaneWatermarks: request.resetAllLaneWatermarks,
            resetRootLaneWatermark: request.resetRootLaneWatermark,
            state,
          })
        : 0,
    )
    .then((changedCount) => {
      appliedRemoteContainerChange = changedCount > 0;
      if (isCurrent() && !input.hasPrerequisites()) {
        retainInterruptedHydration = true;
      }
    })
    .catch((error: unknown) => {
      if (isCurrent() && isDatabaseUnavailableError(error)) {
        retainInterruptedHydration = true;
        return;
      }
      if (isCurrent() && !(error instanceof StaleRemoteHydrationError)) {
        throw error;
      }
    })
    .finally(() =>
      finalizeGuardedRemoteHydration({
        appliedRemoteContainerChange,
        canScheduleSync,
        hydrationPromise,
        isCurrent,
        onResetRetry: input.onResetRetry,
        onRetainInterrupted: input.onRetainInterrupted,
        request,
        retainInterruptedHydration,
        rootLaneHydratedBeforeRequest,
      }),
    );
  state.remoteHydrationPromise = hydrationPromise;
  return hydrationPromise;
}
