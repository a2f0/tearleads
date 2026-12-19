import { ORGANIZATION_ENGINE_SLICE_ID } from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { readEngineSyncStatus } from "../engineSettledRenewal";
import { createKeyRotationChecker } from "./engineKeyRotationChecks";
import {
  type EngineKeyRotationEvent,
  type EngineKeyRotationState,
  INITIAL_ENGINE_KEY_ROTATION_STATE,
  isCheckingKeyRotation,
  type KeyRotationCheck,
  type KeyRotationConnection,
  type KeyRotationTarget,
  type KeyRotationTiming,
  nextKeyRotationCheck,
  transitionEngineKeyRotation,
} from "./engineKeyRotationMachine";
import { subscribeToUnfinishedRemovals } from "./engineKeyRotationRetries";

const DEFAULT_TIMING: KeyRotationTiming = {
  feedIntervalMs: 10 * 60_000,
  maxQuietWaitMs: 10_000,
  maxRetryMs: 30 * 60_000,
  minIntervalMs: 30_000,
};

function isQuiet(status: EngineWasmSyncStatus): boolean {
  return (
    status.pendingHttpRequestId === null &&
    status.pendingDocumentSyncs.length === 0 &&
    status.pendingAttachmentSyncs.length === 0 &&
    status.rootRefreshInProgress !== true
  );
}

/**
 * The connection that checks can run on, or null while there is none. An
 * acknowledged connection is also the point at which the engine compares its
 * membership list with the server's.
 */
function readConnection(
  status: EngineWasmSyncStatus,
  { session }: Tearleads,
): KeyRotationConnection | null {
  const { userId } = session;
  if (
    !userId ||
    !session.isAuthenticated ||
    status.lifecycle !== "active" ||
    !status.authenticated ||
    status.realtimeState !== "acknowledged" ||
    (status.sessionStanding ?? "usable") !== "usable"
  ) {
    return null;
  }
  const personalId = session.snapshot.defaultOrganizationId;
  const shared = (status.organizationMemberships ?? [])
    .filter(
      (membership) =>
        !membership.isPersonalOrganizationOwner &&
        !membership.syncPaused &&
        membership.organizationId !== personalId,
    )
    .map(
      ({ organizationId }): KeyRotationTarget => ({
        kind: "shared",
        organizationId,
      }),
    );
  return {
    membershipsRevision: status.organizationMembershipsRevision ?? null,
    quiet: isQuiet(status),
    targets: personalId
      ? [{ kind: "personal", organizationId: personalId }, ...shared]
      : shared,
    userId,
  };
}

/**
 * Finishes the key rotations that a removed device calls for. Removing a device
 * gives its user a new key, but the groups the user belongs to stay wrapped to
 * the old one, which the removed device still holds, until an admin's install
 * rotates them. This looks for such groups when the install connects, when the
 * user's organizations or an organization's feed change, and after a removal
 * here that could not finish. Returns the unsubscribe function.
 */
export function bindEngineKeyRotation(
  client: EngineClient,
  tearleads: Tearleads,
  options: {
    readonly apiBaseUrl: string;
    readonly timing?: KeyRotationTiming | undefined;
  },
): () => void {
  const timing = options.timing ?? DEFAULT_TIMING;
  const runCheck = createKeyRotationChecker({
    apiBaseUrl: options.apiBaseUrl,
    client,
    tearleads,
  });
  let state: EngineKeyRotationState = INITIAL_ENGINE_KEY_ROTATION_STATE;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const start = (check: KeyRotationCheck) => {
    void runCheck(check)
      .catch((error: unknown) => {
        // The state keeps it due; an overtaken check has nobody left to tell.
        if (isCheckingKeyRotation(state, check))
          tearleads.logError("Failed to rotate keys after a removal", error);
        return "failed" as const;
      })
      .then((outcome) => dispatch({ check, outcome, type: "check-finished" }));
  };
  const dispatch = (event: EngineKeyRotationEvent) => {
    const previous = state;
    const now = Date.now();
    state = transitionEngineKeyRotation(previous, event, now, timing);
    if (state === previous) return;
    clearTimeout(timer);
    const next = nextKeyRotationCheck(state, timing);
    if (next) {
      timer = setTimeout(
        () => dispatch({ type: "time-passed" }),
        Math.max(0, next.at - now),
      );
    }
    const started = state.status === "checking" ? state.check : null;
    if (
      started &&
      !(previous.status === "checking" && previous.check === started)
    )
      start(started);
  };
  const onStatus =
    (type: "status-pushed" | "status-read") => (status: EngineWasmSyncStatus) =>
      dispatch({ connection: readConnection(status, tearleads), type });

  const unsubscribes = [
    client.onSyncStatus(onStatus("status-pushed")),
    client.subscribe(ORGANIZATION_ENGINE_SLICE_ID, () =>
      dispatch({ type: "feed-changed" }),
    ),
    subscribeToUnfinishedRemovals(client, () =>
      dispatch({ type: "removal-unfinished" }),
    ),
  ];
  // Status is not replayed, so a host that binds late has to ask for it.
  void readEngineSyncStatus(client).then(
    (status) => status && onStatus("status-read")(status),
    () => undefined,
  );
  return () => {
    dispatch({ type: "stopped" });
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
