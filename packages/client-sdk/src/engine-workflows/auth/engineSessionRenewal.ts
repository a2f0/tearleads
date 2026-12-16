import type { SessionContext, SessionSnapshot } from "../../client";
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

/**
 * Collects the session the engine renewed on its own, if `previous` holds the
 * token it replaced. That token is the proof the engine asks for.
 */
export async function claimEngineRenewedSession(
  client: EngineClient,
  previous: SessionSnapshot,
  status?: EngineWasmSyncStatus,
): Promise<SessionContext | null> {
  if (!previous.authToken) return null;
  try {
    const current = status ?? (await readEngineSyncStatus(client));
    const workflowId = current?.renewedSessionWorkflowId ?? null;
    if (workflowId === null) return null;
    const claimed = await client.dispatch({
      claimToken: previous.authToken,
      method: "takeRemoteWorkflowResult",
      workflowId,
    });
    return claimed.kind === "remoteWorkflowResult" && claimed.result.found
      ? buildRenewedSessionContext(previous, claimed.result.data)
      : null;
  } catch {
    // Nothing to collect from an engine that is closed or not syncing.
    return null;
  }
}

async function readEngineSyncStatus(
  client: EngineClient,
): Promise<EngineWasmSyncStatus | null> {
  const result = await client.dispatch({ method: "syncStatus" });
  return result.kind === "syncStatus" ? result.status : null;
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
    if (!active) return;
    const { snapshot } = tearleads.session;
    const workflowId = status.renewedSessionWorkflowId ?? null;
    const signInRequired = status.sessionSignInRequired === true;
    if (!snapshot.authToken || (workflowId === null && !signInRequired)) {
      return;
    }
    // Status repeats on every sync step; act once per token and outcome.
    const outcome = `${snapshot.authToken}:${workflowId ?? "sign-in"}`;
    if (handled === outcome) return;
    handled = outcome;
    if (signInRequired) {
      void tearleads.session.renewExpired();
      return;
    }
    void claimEngineRenewedSession(client, snapshot, status).then((renewed) =>
      // Meanwhile the host may have stopped following this engine, or a
      // finished sign-in may already have replaced the refused session.
      active && renewed && tearleads.session.authToken === snapshot.authToken
        ? tearleads.session.renewExpired()
        : false,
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
