import type {
  EngineShellSessionRenewalResult,
  SessionContext,
  SessionSnapshot,
} from "../../client";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { readNonEmptyString, readRecordField } from "../engineRemoteWorkflow";
import {
  type EngineRenewalFollowerEvent,
  type EngineRenewalFollowerState,
  type EngineRenewalNeed,
  isSettling,
  transitionEngineRenewalFollower,
} from "./engineRenewalFollowerMachine";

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
 * Collects the session the engine renewed on its own in place of
 * `replacedToken`. Holding that token is the proof the engine asks for.
 */
async function claimRenewedSession(
  client: EngineClient,
  tearleads: Tearleads,
  replacedToken: string,
  workflowId: number,
): Promise<SessionContext | null> {
  const claimed = await client.dispatch({
    claimToken: replacedToken,
    method: "takeRemoteWorkflowResult",
    workflowId,
  });
  // Read the session only now, so a choice made meanwhile is kept.
  return claimed.kind === "remoteWorkflowResult" && claimed.result.found
    ? buildRenewedSessionContext(
        tearleads.session.snapshot,
        claimed.result.data,
      )
    : null;
}

async function readEngineSyncStatus(
  client: EngineClient,
): Promise<EngineWasmSyncStatus | null> {
  const result = await client.dispatch({ method: "syncStatus" });
  return result.kind === "syncStatus" ? result.status : null;
}

/**
 * Watches for any status in which no renewal is under way. A logout does not
 * end the wait early, since the caller ignores its result by then.
 */
function watchForSettledRenewal(client: EngineClient, waitMs: number) {
  const settled = Promise.withResolvers<"settled" | "timed-out">();
  const unsubscribe = client.onSyncStatus((status) => {
    if (status.sessionStanding !== "renewing") settled.resolve("settled");
  });
  const timer = setTimeout(() => settled.resolve("timed-out"), waitMs);
  return {
    promise: settled.promise,
    stop: () => {
      clearTimeout(timer);
      unsubscribe();
    },
  };
}

/**
 * The engine's status once no renewal is under way, or "renewing" if that takes
 * longer than `waitMs`.
 */
async function readSettledStatus(
  client: EngineClient,
  waitMs: number,
): Promise<EngineWasmSyncStatus | "renewing" | null> {
  const deadline = Date.now() + waitMs;
  while (true) {
    // Watch first, so a renewal that settles during the read is not missed. The
    // status seen may be older than the read, so only a new read is trusted.
    const watch = watchForSettledRenewal(
      client,
      Math.max(0, deadline - Date.now()),
    );
    try {
      const status = await readEngineSyncStatus(client);
      if (status?.sessionStanding !== "renewing") return status;
      if ((await watch.promise) === "timed-out") return "renewing";
    } finally {
      watch.stop();
    }
  }
}

/**
 * Lets the engine finish a renewal of its own before the host signs in, since a
 * second sign-in would revoke the engine's new token. Null when the engine has
 * no session for this host, so the host has to sign in.
 */
export async function settleEngineRenewal(
  client: EngineClient,
  tearleads: Tearleads,
  waitMs = ENGINE_RENEWAL_WAIT_MS,
): Promise<Exclude<
  EngineShellSessionRenewalResult,
  { readonly status: "refused" }
> | null> {
  const replacedToken = tearleads.session.authToken;
  if (!replacedToken) return null;
  try {
    const status = await readSettledStatus(client, waitMs);
    if (status === "renewing") return { status: "pending" };
    const workflowId = status?.renewedSessionWorkflowId ?? null;
    if (workflowId === null) return null;
    const context = await claimRenewedSession(
      client,
      tearleads,
      replacedToken,
      workflowId,
    );
    return context ? { context, status: "renewed" } : null;
  } catch {
    // Nothing to collect from an engine that is closed or not syncing.
    return null;
  }
}

function engineRenewalNeed(
  status: EngineWasmSyncStatus,
  token: string | null,
): EngineRenewalNeed | null {
  if (!token) return null;
  if (status.sessionStanding === "sign_in_required")
    return { kind: "sign-in", token };
  const workflowId = status.renewedSessionWorkflowId ?? null;
  return workflowId === null ? null : { kind: "collect", token, workflowId };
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
  const { session } = tearleads;
  let state: EngineRenewalFollowerState = {
    status: "reading",
    token: session.authToken,
  };
  const settle = async (need: EngineRenewalNeed): Promise<boolean> => {
    if (need.kind === "sign-in") return session.renewExpired();
    const renewed = await claimRenewedSession(
      client,
      tearleads,
      need.token,
      need.workflowId,
    );
    if (renewed && isSettling(state, need))
      session.adoptRenewal(need.token, renewed);
    return true;
  };
  const dispatch = (event: EngineRenewalFollowerEvent) => {
    const previous = state;
    state = transitionEngineRenewalFollower(previous, event);
    if (state === previous || state.status !== "settling") return;
    const { need } = state;
    void settle(need)
      .catch(() => false)
      .then((settled) =>
        dispatch(
          settled
            ? { need, token: session.authToken, type: "settled" }
            : { need, type: "unsettled" },
        ),
      );
  };
  const unsubscribe = client.onSyncStatus((status) =>
    dispatch({
      need: engineRenewalNeed(status, session.authToken),
      type: "status-pushed",
    }),
  );
  // Status is not replayed, so a host that binds late has to ask for it.
  void readEngineSyncStatus(client).then(
    (status) => {
      const token = session.authToken;
      const need = status && engineRenewalNeed(status, token);
      dispatch({ need, token, type: "status-read" });
    },
    () => undefined,
  );
  return () => {
    dispatch({ type: "stopped" });
    unsubscribe();
  };
}
