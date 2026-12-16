import type {
  EngineShellSessionRenewalResult,
  SessionContext,
  SessionSnapshot,
} from "../../client";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { readNonEmptyString, readRecordField } from "../engineRemoteWorkflow";

export function buildRenewedSessionContext(
  previous: SessionSnapshot,
  data: Readonly<Record<string, unknown>>,
): SessionContext | null {
  const token = readNonEmptyString(readRecordField(data, "token"));
  const userId = readNonEmptyString(readRecordField(data, "userId"));
  if (!token || !userId) {
    return null;
  }
  if (previous.userId !== null && userId !== previous.userId) {
    return null;
  }
  const serverDefault = readNonEmptyString(
    readRecordField(data, "organizationId"),
  );
  const rootContainerId = readNonEmptyString(
    readRecordField(data, "rootContainerId"),
  );
  const twoFactorDeviceToken = readNonEmptyString(
    readRecordField(data, "twoFactorDeviceToken"),
  );
  const selected = previous.organizationId;
  const organizationId =
    selected && selected !== previous.defaultOrganizationId
      ? selected
      : (serverDefault ??
        previous.organizationId ??
        previous.defaultOrganizationId);
  return {
    authToken: token,
    containerId: rootContainerId ?? previous.containerId,
    defaultOrganizationId: serverDefault ?? previous.defaultOrganizationId,
    isAuthenticated: true,
    isRoot: readRecordField(data, "isRoot") === true,
    organizationId,
    pendingInitialSignIn: false,
    ...(twoFactorDeviceToken !== null ? { twoFactorDeviceToken } : {}),
    userId,
  };
}

/** How long a request waits for the engine before it fails, still signed in. */
const ENGINE_RENEWAL_WAIT_MS = 30_000;

/**
 * Collects the session the engine renewed on its own, if `previous` holds the
 * token it replaced. That token is the proof the engine asks for.
 */
async function claimRenewedSession(
  client: EngineClient,
  previous: SessionSnapshot,
  workflowId: number,
): Promise<SessionContext | null> {
  if (!previous.authToken) return null;
  const claimed = await client.dispatch({
    claimToken: previous.authToken,
    method: "takeRemoteWorkflowResult",
    workflowId,
  });
  return claimed.kind === "remoteWorkflowResult" && claimed.result.found
    ? buildRenewedSessionContext(previous, claimed.result.data)
    : null;
}

async function readEngineSyncStatus(
  client: EngineClient,
): Promise<EngineWasmSyncStatus | null> {
  const result = await client.dispatch({ method: "syncStatus" });
  return result.kind === "syncStatus" ? result.status : null;
}

/** Watches for a status in which no renewal is under way; null on timeout. */
function watchSettledStatus(client: EngineClient, waitMs: number) {
  const settled = Promise.withResolvers<EngineWasmSyncStatus | null>();
  const unsubscribe = client.onSyncStatus((status) => {
    if (status.sessionStanding !== "renewing") settled.resolve(status);
  });
  const timer = setTimeout(() => settled.resolve(null), waitMs);
  return {
    promise: settled.promise,
    stop: () => {
      clearTimeout(timer);
      unsubscribe();
    },
  };
}

/**
 * Lets the engine finish a renewal of its own before the host signs in, since a
 * second sign-in would revoke the engine's new token. Null when the engine has
 * no session for this host, so the host has to sign in.
 */
export async function settleEngineRenewal(
  client: EngineClient,
  previous: SessionSnapshot,
  waitMs = ENGINE_RENEWAL_WAIT_MS,
): Promise<Exclude<
  EngineShellSessionRenewalResult,
  { readonly status: "refused" }
> | null> {
  // Subscribe first, so a renewal that settles during the read is seen.
  const settled = watchSettledStatus(client, waitMs);
  try {
    let status = await readEngineSyncStatus(client);
    if (status?.sessionStanding === "renewing") {
      status = await settled.promise;
      if (!status) return { status: "pending" };
    }
    const workflowId = status?.renewedSessionWorkflowId ?? null;
    if (workflowId === null) return null;
    const context = await claimRenewedSession(client, previous, workflowId);
    return context ? { context, status: "renewed" } : null;
  } catch {
    // Nothing to collect from an engine that is closed or not syncing.
    return null;
  } finally {
    settled.stop();
  }
}

/**
 * Keeps the host session in step with the engine's: the engine decides when an
 * expired session is renewed, and this only collects the result or runs the
 * host sign-in the engine asks for. Returns the unsubscribe function.
 */
export function bindEngineSessionRenewal(
  client: EngineClient,
  tearleads: Tearleads,
): () => void {
  let active = true;
  let handled: string | null = null;
  const follow = (status: EngineWasmSyncStatus) => {
    const { snapshot } = tearleads.session;
    const token = snapshot.authToken;
    const signInRequired = status.sessionStanding === "sign_in_required";
    const workflowId = status.renewedSessionWorkflowId ?? null;
    if (!active || !token || (workflowId === null && !signInRequired)) return;
    // Status repeats on every sync step; act once per token and outcome.
    const outcome = `${token}:${workflowId ?? "sign-in"}`;
    if (handled === outcome) return;
    handled = outcome;
    if (workflowId === null) {
      void tearleads.session.renewExpired();
      return;
    }
    void claimRenewedSession(client, snapshot, workflowId).then(
      (renewed) => {
        // The host may have stopped following this engine meanwhile.
        if (active && renewed) tearleads.session.adoptRenewal(token, renewed);
      },
      () => {
        // The claim did not get through; the next status tries again.
        if (handled === outcome) handled = null;
      },
    );
  };
  const unsubscribe = client.onSyncStatus(follow);
  // Status is not replayed, so a host that binds late has to ask for it.
  void readEngineSyncStatus(client).then(
    (status) => status && follow(status),
    () => undefined,
  );
  return () => {
    active = false;
    unsubscribe();
  };
}
