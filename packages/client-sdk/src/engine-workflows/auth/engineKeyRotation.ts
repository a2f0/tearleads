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
  type KeyRotationTiming,
  nextKeyRotationCheckAt,
  transitionEngineKeyRotation,
} from "./engineKeyRotationMachine";
import { subscribeToUnfinishedRemovals } from "./engineKeyRotationRetries";

const DEFAULT_TIMING: KeyRotationTiming = {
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

/** The connection that a check can run on, or null while there is none. */
function readConnection(
  status: EngineWasmSyncStatus,
  { session }: Tearleads,
): KeyRotationConnection | null {
  const { userId } = session;
  const organizationId = session.snapshot.defaultOrganizationId;
  if (
    !userId ||
    !organizationId ||
    !session.isAuthenticated ||
    status.lifecycle !== "active" ||
    !status.authenticated ||
    status.realtimeState !== "acknowledged" ||
    (status.sessionStanding ?? "usable") !== "usable"
  ) {
    return null;
  }
  return { organizationId, quiet: isQuiet(status), userId };
}

/**
 * Finishes the key rotation that a removed device calls for. Removing a device
 * gives its user a new key, but the groups of the user's personal organization
 * stay wrapped to the old one, which the removed device still holds, until an
 * install rotates them. This looks for such groups when the install connects,
 * and after a removal here that could not finish. Returns the unsubscribe
 * function.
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
  const released = new AbortController();
  const runCheck = createKeyRotationChecker({
    apiBaseUrl: options.apiBaseUrl,
    client,
    released: released.signal,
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
    // Every wait is within this page, so a changed wall clock must not move it.
    const now = performance.now();
    state = transitionEngineKeyRotation(previous, event, now, timing);
    // A timer may fire a moment early; the check is still due, so wait again.
    if (state === previous && event.type !== "time-passed") return;
    clearTimeout(timer);
    const nextAt = nextKeyRotationCheckAt(state, timing);
    if (nextAt !== null) {
      timer = setTimeout(
        () => dispatch({ type: "time-passed" }),
        Math.max(0, nextAt - now),
      );
    }
    if (
      state.status === "checking" &&
      !isCheckingKeyRotation(previous, state.check)
    )
      start(state.check);
  };
  const onStatus =
    (type: "status-pushed" | "status-read") => (status: EngineWasmSyncStatus) =>
      dispatch({ connection: readConnection(status, tearleads), type });

  const unsubscribes = [
    client.onSyncStatus(onStatus("status-pushed")),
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
    released.abort();
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
