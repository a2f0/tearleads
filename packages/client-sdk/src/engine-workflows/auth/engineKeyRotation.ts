import { ORGANIZATION_ENGINE_SLICE_ID } from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { readEngineSyncStatus } from "../engineSettledRenewal";
import { reportGroupKeyRefusals } from "./engineGroupKeyRefusals";
import {
  createKeyRotationChecker,
  createSharedKeyRotationChecker,
} from "./engineKeyRotationChecks";
import {
  createKeyRotationFollower,
  type KeyRotationFollower,
} from "./engineKeyRotationFollower";
import type {
  EngineKeyRotationEvent,
  KeyRotationConnection,
  KeyRotationTiming,
} from "./engineKeyRotationMachine";
import { subscribeToDeviceRemovals } from "./engineKeyRotationRemovals";

const DEFAULT_TIMING: KeyRotationTiming = {
  afterConnectMs: 0,
  maxQuietWaitMs: 10_000,
  maxRetryMs: 30 * 60_000,
  minIntervalMs: 30_000,
  repeatMs: null,
};

/**
 * For shared organizations. The first sync goes first, because a look at a
 * large organization sends many requests. Asking the engine again costs none:
 * it decides from local state whether a look is due.
 */
const DEFAULT_SHARED_TIMING: KeyRotationTiming = {
  ...DEFAULT_TIMING,
  afterConnectMs: 5_000,
  maxQuietWaitMs: 2 * 60_000,
  repeatMs: 10 * 60_000,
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
 * Follows each organization that the user has not paused, including a personal
 * organization that has other members (the engine skips solo organizations at
 * zero request cost). The signal of a follower aborts when its organization is
 * followed no longer.
 */
function followSharedOrganizations(
  createFollower: (left: AbortSignal) => KeyRotationFollower,
  onLeft: (organizationId: string) => void,
) {
  const followed = new Map<
    string,
    { readonly follower: KeyRotationFollower; readonly left: AbortController }
  >();
  const dispatchToAll = (event: EngineKeyRotationEvent) => {
    for (const { follower } of followed.values()) follower.dispatch(event);
  };
  const follow = (organizationId: string) => {
    const left = new AbortController();
    const own = { follower: createFollower(left.signal), left };
    followed.set(organizationId, own);
    return own;
  };
  const leaveAllBut = (organizationIds: ReadonlySet<string>) => {
    for (const [organizationId, { follower, left }] of followed) {
      if (organizationIds.has(organizationId)) continue;
      follower.dispatch({ type: "stopped" });
      left.abort();
      followed.delete(organizationId);
      onLeft(organizationId);
    }
  };
  return {
    dispatchToAll,
    stop: () => leaveAllBut(new Set()),
    update(
      status: EngineWasmSyncStatus,
      connection: KeyRotationConnection | null,
    ) {
      if (!connection) {
        dispatchToAll({ connection, type: "status-pushed" });
        return;
      }
      const organizationIds = new Set(
        (status.organizationMemberships ?? [])
          .filter((own) => !own.syncPaused)
          .map((own) => own.organizationId),
      );
      leaveAllBut(organizationIds);
      for (const organizationId of organizationIds) {
        const own = followed.get(organizationId) ?? follow(organizationId);
        own.follower.dispatch({
          connection: { ...connection, organizationId },
          type: "status-pushed",
        });
      }
    },
  };
}

/**
 * Finishes the key rotation that a removed device calls for. Removing a device
 * gives its user a new key, but the groups that the user belongs to stay
 * wrapped to the old one, which the removed device still holds, until an
 * administrator's install rotates them. This looks for such groups in the
 * user's personal organization when the install connects, and after a removal
 * here that could not finish. It also asks the engine to look at the shared
 * organizations, which the engine does once a day, or when it has a reason.
 * Returns the unsubscribe function.
 */
export function bindEngineKeyRotation(
  client: EngineClient,
  tearleads: Tearleads,
  options: {
    readonly apiBaseUrl: string;
    readonly sharedTiming?: KeyRotationTiming | undefined;
    readonly timing?: KeyRotationTiming | undefined;
  },
): () => void {
  const released = new AbortController();
  const context = {
    apiBaseUrl: options.apiBaseUrl,
    client,
    released: released.signal,
    tearleads,
  };
  const logError = (message: string, error: unknown) =>
    tearleads.logError(message, error);
  const checkShared = createSharedKeyRotationChecker(context);
  const shared = followSharedOrganizations(
    (left) =>
      createKeyRotationFollower({
        logError,
        runCheck: (check) => checkShared(check, left),
        timing: options.sharedTiming ?? DEFAULT_SHARED_TIMING,
      }),
    (organizationId) => reportGroupKeyRefusals(client, organizationId, []),
  );
  const checkPersonal = createKeyRotationChecker(context);
  const personal = createKeyRotationFollower({
    logError,
    runCheck: async (check) => {
      const outcome = await checkPersonal(check);
      if (outcome === "checked") shared.dispatchToAll({ type: "check-wanted" });
      return outcome;
    },
    timing: options.timing ?? DEFAULT_TIMING,
  });
  let heardPush = false;
  const onStatus = (
    type: "status-pushed" | "status-read",
    status: EngineWasmSyncStatus,
  ) => {
    const connection = readConnection(status, tearleads);
    personal.dispatch({ connection, type });
    // A status that was read is older than what has been pushed since.
    if (type === "status-read" && heardPush) return;
    heardPush = type === "status-pushed";
    shared.update(status, connection);
  };

  const { session } = tearleads;
  const readUserId = () => (session.isAuthenticated ? session.userId : null);
  let followedUserId = readUserId();
  const onSession = () => {
    const userId = readUserId();
    // The next user must not see which groups the last one was told about.
    if (userId !== followedUserId) shared.stop();
    followedUserId = userId;
  };

  const unsubscribes = [
    session.subscribe(onSession),
    client.onSyncStatus((status) => onStatus("status-pushed", status)),
    client.subscribe(ORGANIZATION_ENGINE_SLICE_ID, () =>
      shared.dispatchToAll({ type: "check-wanted" }),
    ),
    subscribeToDeviceRemovals(client, ({ personalOrgRotated }) => {
      if (!personalOrgRotated) personal.dispatch({ type: "check-wanted" });
      shared.dispatchToAll({ type: "check-wanted" });
    }),
  ];
  // Status is not replayed, so a host that binds late has to ask for it.
  void readEngineSyncStatus(client).then(
    (status) => {
      if (status && !released.signal.aborted) onStatus("status-read", status);
    },
    () => undefined,
  );
  return () => {
    released.abort();
    personal.dispatch({ type: "stopped" });
    shared.stop();
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
